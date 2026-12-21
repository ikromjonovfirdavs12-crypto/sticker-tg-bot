import fs from 'node:fs';
import dns from 'node:dns';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const AVATAR_PATH = path.join(__dirname, 'bot_avatar.png');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const WORKER_SCRIPT = path.join(__dirname, 'bg_worker.py');
fs.mkdirSync(TMP_DIR, { recursive: true });

// =========================================================================
// 1. LOAD .env CONFIG
// =========================================================================
function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}
loadEnv(path.join(__dirname, '.env'));

const BOT_TOKEN = (process.env.BOT_TOKEN || '').trim();
const OWNER_CODE = (process.env.OWNER_CODE || '').trim();
const ENABLE_KEEP_ALIVE = (process.env.ENABLE_KEEP_ALIVE || 'false').toLowerCase() === 'true';
const FREE_LIMIT = Number(process.env.FREE_LIMIT || 5);
const VIP_PRICE_STARS = Number(process.env.VIP_PRICE_STARS || 50);

function findFirstExisting(candidates, fallbackCmd) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return fallbackCmd;
}

const PYTHON = findFirstExisting([
  process.env.PYTHON_PATH,
  path.join(process.env.LOCALAPPDATA || '', 'Python\\pythoncore-3.15-64\\python.exe'),
], 'python3');

const FFMPEG = findFirstExisting([
  process.env.FFMPEG_PATH,
  'C:\\Users\\Администратор\\ielts-cartoon\\node_modules\\ffmpeg-static\\ffmpeg.exe',
], 'ffmpeg');

if (!BOT_TOKEN) {
  console.error('[ОШИБКА] Не указан BOT_TOKEN!');
  process.exit(1);
}

const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
let BOT_USERNAME = 'mysticker_bg_bot';

// =========================================================================
// 2. STATS, LIMITS & VIP (TELEGRAM STARS)
// =========================================================================
function loadStats() {
  try {
    if (fs.existsSync(STATS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8'));
      return {
        admin_id: parsed.admin_id || '',
        total_ops: parsed.total_ops || 0,
        total_stars: parsed.total_stars || 0,
        daily: parsed.daily || {},
        users: parsed.users || {},
      };
    }
  } catch {}
  return { admin_id: '', total_ops: 0, total_stars: 0, daily: {}, users: {} };
}

const stats = loadStats();
if (process.env.ADMIN_ID && process.env.ADMIN_ID.trim()) {
  stats.admin_id = process.env.ADMIN_ID.trim();
}

function saveStats() {
  try {
    fs.writeFileSync(STATS_PATH, JSON.stringify(stats, null, 2));
  } catch (e) {
    console.error('[Stats save error]', e.message);
  }
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function isAdmin(userId) {
  return Boolean(stats.admin_id && String(userId) === String(stats.admin_id));
}

function isVip(userId) {
  if (isAdmin(userId)) return true;
  return Boolean(stats.users[String(userId)]?.is_vip);
}

const ALL_BOTS = [
  { u: 'freedownoald_bot', t: '⚡ Скачать видео и MP3 (TikTok/VK/Pinterest)' },
  { u: 'mysticker_bg_bot', t: '😎 Стикеры и удаление фона (ИИ)' },
  { u: 'ask_anonim_msg_bot', t: '🎭 Анонимные вопросы от друзей' },
  { u: 'slowed_circle_bot', t: '🎵 Slowed + Reverb, 8D и кружки' },
  { u: 'voice_tts_pro_bot', t: '🎙 Живая озвучка текста (как человек)' },
  { u: 'guard_chat_mod_bot', t: '🛡 Модератор и защита групп' },
];
const REF_BONUS = 3;

function buildOtherBotsKeyboard() {
  return {
    inline_keyboard: ALL_BOTS
      .filter((b) => b.u.toLowerCase() !== BOT_USERNAME.toLowerCase())
      .map((b) => [{ text: b.t, url: `https://t.me/${b.u}` }]),
  };
}

function getRefLink(userId) {
  return `https://t.me/${BOT_USERNAME}?start=ref_${userId}`;
}

function getRefShareUrl(userId) {
  const txt = '😎 Крутой бот в Telegram — удаляет фон с фото и делает стикеры с белой обводкой за 3 секунды! Попробуй 👇';
  return `https://t.me/share/url?url=${encodeURIComponent(getRefLink(userId))}&text=${encodeURIComponent(txt)}`;
}

async function sendRefCard(chatId, userId) {
  const u = stats.users[String(userId)] || {};
  const refs = u.referrals || 0;
  const bonus = u.bonus || 0;
  await sendText(
    chatId,
    `🎁 Пригласи друга и получи +${REF_BONUS} бесплатных обработок!\n\n` +
    `🔗 Твоя реферальная ссылка:\n${getRefLink(userId)}\n\n` +
    `👥 Приглашено друзей: ${refs} (бонус: +${bonus} попыток)\n` +
    `Как только друг перейдёт по ссылке и нажмёт Start — бонус начислится автоматически!`,
    {
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: '📤 Отправить другу', url: getRefShareUrl(userId) }]],
      },
    }
  );
}

function getUsesLeft(userId) {
  if (isVip(userId)) return Infinity;
  const u = stats.users[String(userId)];
  const used = u?.uses || 0;
  const bonus = u?.bonus || 0;
  return Math.max(0, FREE_LIMIT + bonus - used);
}

function trackUser(from) {
  if (!from || !from.id) return false;
  const id = String(from.id);
  const now = new Date().toISOString();
  const prev = stats.users[id];
  const isNew = !prev;
  stats.users[id] = {
    id,
    username: from.username || prev?.username || '',
    first_name: from.first_name || prev?.first_name || 'User',
    name: [from.first_name, from.last_name].filter(Boolean).join(' ') || prev?.name || 'User',
    first_seen: prev?.first_seen || now,
    last_seen: now,
    uses: prev?.uses || 0,
    bonus: prev?.bonus || 0,
    referrals: prev?.referrals || 0,
    referred_by: prev?.referred_by || null,
    is_vip: Boolean(prev?.is_vip),
    vip_since: prev?.vip_since || null,
    charge_id: prev?.charge_id || null,
  };
  saveStats();
  return isNew;
}

async function applyReferralIfNew(newUserId, referrerId, isNew) {
  const uid = String(newUserId);
  const rid = String(referrerId || '').replace(/\D/g, '');
  if (!isNew || !rid || rid === uid) return;
  if (!stats.users[rid]) {
    const now = new Date().toISOString();
    stats.users[rid] = { id: rid, username: '', first_name: 'User', name: `User ${rid}`, first_seen: now, last_seen: now, uses: 0, bonus: 0, referrals: 0, is_vip: false };
  }
  stats.users[uid].referred_by = rid;
  stats.users[rid].bonus = (stats.users[rid].bonus || 0) + REF_BONUS;
  stats.users[rid].referrals = (stats.users[rid].referrals || 0) + 1;
  saveStats();
  try {
    await sendText(rid, `🎉 По твоей ссылке пришёл новый друг!\nТебе начислено +${REF_BONUS} бесплатных обработок (всего бонусов: +${stats.users[rid].bonus}).`);
  } catch {}
}

function trackOp(userId) {
  stats.total_ops = (stats.total_ops || 0) + 1;
  const day = todayKey();
  stats.daily[day] = (stats.daily[day] || 0) + 1;
  const id = String(userId);
  if (stats.users[id]) {
    stats.users[id].uses = (stats.users[id].uses || 0) + 1;
    stats.users[id].last_seen = new Date().toISOString();
  }
  saveStats();
}

function grantVip(userId, chargeId = 'manual', starsPaid = 0) {
  const id = String(userId);
  const now = new Date().toISOString();
  if (!stats.users[id]) {
    stats.users[id] = { id, username: '', first_name: 'User', name: `User ${id}`, first_seen: now, last_seen: now, uses: 0 };
  }
  stats.users[id].is_vip = true;
  stats.users[id].vip_since = now;
  stats.users[id].charge_id = chargeId;
  if (starsPaid > 0) {
    stats.total_stars = (stats.total_stars || 0) + starsPaid;
  }
  saveStats();
}

function formatStatsText() {
  const allUsers = Object.values(stats.users);
  const nowMs = Date.now();
  const day = todayKey();
  const active24h = allUsers.filter((u) => nowMs - new Date(u.last_seen).getTime() <= 24 * 3600_000).length;
  const active7d = allUsers.filter((u) => nowMs - new Date(u.last_seen).getTime() <= 7 * 24 * 3600_000).length;
  const vipCount = allUsers.filter((u) => u.is_vip).length;
  const recent = [...allUsers]
    .sort((a, b) => new Date(b.last_seen) - new Date(a.last_seen))
    .slice(0, 10)
    .map((u, i) => {
      const badge = isAdmin(u.id) ? ' 🛡ADMIN' : (u.is_vip ? ' 👑VIP' : '');
      return `${i + 1}. ${u.name}${u.username ? ` (@${u.username})` : ''}${badge} — 🎨 ${u.uses}`;
    });

  return [
    `📊 Статистика бота @${BOT_USERNAME}`,
    '',
    `👥 Всего пользователей: ${allUsers.length}`,
    `🟢 Активных за 24 часа: ${active24h}`,
    `📅 Активных за 7 дней: ${active7d}`,
    `👑 VIP пользователей: ${vipCount}`,
    `⭐ Заработано звёзд: ${stats.total_stars || 0} ⭐`,
    `🎨 Всего обработок: ${stats.total_ops || 0} (сегодня: ${stats.daily[day] || 0})`,
    recent.length ? `\n🕒 Последние пользователи:\n${recent.join('\n')}` : '',
  ].filter(Boolean).join('\n');
}

// =========================================================================
// 3. TELEGRAM API HELPERS
// =========================================================================
async function tgCall(method, body = {}, isFormData = false) {
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
    body: isFormData ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
  if (!data.ok) {
    throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  }
  return data.result;
}

async function sendText(chatId, text, extra = {}) {
  return tgCall('sendMessage', { chat_id: chatId, text, ...extra });
}

async function editText(chatId, messageId, text, extra = {}) {
  try {
    return await tgCall('editMessageText', { chat_id: chatId, message_id: messageId, text, ...extra });
  } catch {
    return null;
  }
}

async function sendAction(chatId, action) {
  try {
    await tgCall('sendChatAction', { chat_id: chatId, action });
  } catch {}
}

async function sendPhotoFile(chatId, filePath, caption = '', extra = {}) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1020));
  if (extra.reply_markup) form.append('reply_markup', JSON.stringify(extra.reply_markup));
  const blob = await fs.openAsBlob(filePath, { type: 'image/png' });
  form.append('photo', blob, path.basename(filePath));
  return tgCall('sendPhoto', form, true);
}

async function sendDocumentFile(chatId, filePath, filename, caption = '') {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption.slice(0, 1020));
  const blob = await fs.openAsBlob(filePath, { type: 'image/png' });
  form.append('document', blob, filename);
  return tgCall('sendDocument', form, true);
}

async function sendStickerFile(chatId, filePath, isVideo = false, replyMarkup = null) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  const mime = isVideo ? 'video/webm' : 'image/webp';
  const name = isVideo ? 'sticker.webm' : 'sticker.webp';
  const blob = await fs.openAsBlob(filePath, { type: mime });
  form.append('sticker', blob, name);
  if (replyMarkup) {
    form.append('reply_markup', JSON.stringify(replyMarkup));
  }
  return tgCall('sendSticker', form, true);
}

const MAX_TG_DOWNLOAD_BYTES = 19.5 * 1024 * 1024; // Telegram Bot API getFile hard limit is 20 MB

async function downloadTelegramFile(fileId, destPath) {
  let info;
  try {
    info = await tgCall('getFile', { file_id: fileId });
  } catch (err) {
    if (/file is too big/i.test(err.message)) {
      throw new Error(
        'Видео/файл больше 20 МБ — Telegram не разрешает ботам скачивать файлы тяжелее 20 МБ.\n\n' +
        '💡 Совет: при отправке обрежьте видео в Telegram до 2–3 секунд (видео-стикер всё равно максимум 3 сек) или выберите качество поменьше — тогда стикер сделается за секунду!'
      );
    }
    throw err;
  }
  if (!info.file_path) throw new Error('Telegram не вернул путь к файлу');
  const res = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${info.file_path}`);
  if (!res.ok) throw new Error(`Ошибка скачивания файла: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
  return destPath;
}

const PACK10_PRICE_STARS = 10;
const PACK10_BONUS = 10;
const NY_PROMO_END_MS = new Date('2027-01-08T00:00:00+05:00').getTime();
function isNewYearPromo() { return Date.now() < NY_PROMO_END_MS; }
function getVipPrice() { return isNewYearPromo() ? 25 : VIP_PRICE_STARS; }
function getVipBtnText() {
  return isNewYearPromo()
    ? `🎄 Безлимит к НГ — 25 ⭐ (вместо ${VIP_PRICE_STARS} ⭐)`
    : `⭐ Купить безлимит — ${VIP_PRICE_STARS} ⭐`;
}

async function sendPack10Invoice(chatId) {
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: `⚡ +${PACK10_BONUS} обработок`,
    description: `Добавляет +${PACK10_BONUS} стикеров и удалений фона в @${BOT_USERNAME}!`,
    payload: `pack10_st_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `+${PACK10_BONUS} обработок`, amount: PACK10_PRICE_STARS }],
  });
}

async function sendVipInvoice(chatId) {
  const price = getVipPrice();
  const promoTag = isNewYearPromo() ? '🎄 Новогодняя скидка -50%! ' : '';
  return tgCall('sendInvoice', {
    chat_id: chatId,
    title: isNewYearPromo() ? '🎄 Новогодний Безлимит навсегда' : '♾️ Безлимит навсегда',
    description: `${promoTag}Снимает лимит ${FREE_LIMIT} обработок в @${BOT_USERNAME} — удаляйте фон, делайте стикеры, видео-стикеры и стикерпаки без ограничений!`,
    payload: `vip_sticker_${chatId}_${Date.now()}`,
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Безлимит навсегда', amount: price }],
  });
}

// =========================================================================
// 4. SUBPROCESS & SERIALIZED HEAVY QUEUE (SAFE FOR 512MB RAM)
// =========================================================================
let heavyChain = Promise.resolve();
function enqueueHeavy(fn) {
  const run = heavyChain.then(fn, fn);
  heavyChain = run.catch(() => {});
  return run;
}

function runProcess(bin, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Таймаут обработки (${timeoutMs / 1000}s)`));
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr.trim().split('\n').slice(-4).join('\n') || `Exit code ${code}`));
    });
  });
}

async function convertToVideoSticker(inPath, outPath) {
  // Telegram video sticker spec: VP9 WEBM, <= 3.0s, <= 30fps, 512px max side (even), no audio, <= 256 KB
  const scale = "scale='if(gt(iw,ih),512,-2)':'if(gt(iw,ih),-2,512)':flags=lanczos";
  const attempts = [
    { fps: '30', crf: '32', bv: '420k' },
    { fps: '24', crf: '38', bv: '220k' },
    { fps: '20', crf: '42', bv: '140k' },
  ];

  for (const a of attempts) {
    await runProcess(FFMPEG, [
      '-y', '-i', inPath,
      '-t', '2.95',
      '-an',
      '-vf', `${scale},fps=${a.fps}`,
      '-c:v', 'libvpx-vp9',
      '-pix_fmt', 'yuv420p',
      '-b:v', a.bv,
      '-crf', a.crf,
      '-deadline', 'realtime',
      '-cpu-used', '6',
      '-row-mt', '1',
      outPath,
    ], 120_000);

    const sz = fs.statSync(outPath).size;
    if (sz <= 255 * 1024) return sz;
  }
  const finalSz = fs.statSync(outPath).size;
  if (finalSz > 256 * 1024) {
    throw new Error('Видео слишком тяжёлое для видео-стикера (>256 КБ). Отправьте более короткий ролик (1–3 сек).');
  }
  return finalSz;
}

// =========================================================================
// 5. MEDIA & STICKER PACK HANDLERS
// =========================================================================
const mediaStore = new Map();   // key -> { fileId, kind: 'image'|'video', ts }
const stickerStore = new Map(); // key -> { fileId, format: 'static'|'video', ts }
const activeUsers = new Set();

function storeEntry(map, value) {
  const key = crypto.randomBytes(5).toString('hex');
  map.set(key, { ...value, ts: Date.now() });
  for (const [k, v] of map) {
    if (Date.now() - v.ts > 3600_000) map.delete(k);
  }
  return key;
}

function getUserPackName(userId) {
  return `u${userId}_by_${BOT_USERNAME.toLowerCase()}`;
}

function getUserPackTitle(from) {
  const base = (from?.first_name || 'Мои стикеры').replace(/[\r\n]/g, ' ').trim().slice(0, 26);
  return `${base} • @${BOT_USERNAME}`.slice(0, 64);
}

async function addStickerToUserPack(chatId, from, stickerFileId, format) {
  const userId = from.id;
  const packName = getUserPackName(userId);
  const packUrl = `https://t.me/addstickers/${packName}`;
  const inputSticker = {
    sticker: stickerFileId,
    format,
    emoji_list: ['😎'],
  };

  let packExists = false;
  try {
    await tgCall('getStickerSet', { name: packName });
    packExists = true;
  } catch {
    packExists = false;
  }

  if (packExists) {
    await tgCall('addStickerToSet', {
      user_id: userId,
      name: packName,
      sticker: inputSticker,
    });
    await sendText(chatId, '✅ Стикер добавлен в твой личный стикерпак!', {
      reply_markup: {
        inline_keyboard: [[{ text: '📦 Открыть мой стикерпак', url: packUrl }]],
      },
    });
  } else {
    await tgCall('createNewStickerSet', {
      user_id: userId,
      name: packName,
      title: getUserPackTitle(from),
      stickers: [inputSticker],
    });
    await sendText(
      chatId,
      '🎉 Создан твой личный стикерпак и добавлен первый стикер!\nНажми кнопку ниже, чтобы добавить его себе в Telegram:',
      {
        reply_markup: {
          inline_keyboard: [[{ text: '📦 Добавить мой стикерпак', url: packUrl }]],
        },
      }
    );
  }
}

async function handleImageJob(chatId, userId, messageId, fileId, mode) {
  if (getUsesLeft(userId) <= 0) {
    await editText(
      chatId,
      messageId,
      `🔒 Бесплатный лимит (${FREE_LIMIT} обработок) исчерпан!\n\nОткрой ♾️ Безлимит навсегда за ${VIP_PRICE_STARS} ⭐ — или пригласи друга и получи +${REF_BONUS} попытки бесплатно!`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} обработок — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
            [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
          ],
        },
      }
    );
    return;
  }

  if (activeUsers.has(chatId)) {
    await sendText(chatId, '⏳ Подождите, предыдущая картинка ещё обрабатывается.');
    return;
  }
  activeUsers.add(chatId);

  const jobId = crypto.randomBytes(4).toString('hex');
  const inPath = path.join(TMP_DIR, `in_${jobId}.img`);
  const isPng = mode === 'rmbg_png';
  const outPath = path.join(TMP_DIR, `out_${jobId}.${isPng ? 'png' : 'webp'}`);

  const modeLabels = {
    rmbg_png: '✂️ Удаляю фон (ИИ)...',
    sticker_bg_outline: '😎 Вырезаю фон и добавляю белую обводку...',
    sticker_bg_clean: '✨ Вырезаю фон и делаю стикер...',
    sticker_rounded: '⬜ Делаю стикер с рамкой...',
    sticker_circle: '⭕ Делаю круглый стикер...',
  };

  try {
    await editText(chatId, messageId, modeLabels[mode] || '⏳ Обрабатываю...');
    await sendAction(chatId, isPng ? 'upload_document' : 'choose_sticker');
    await downloadTelegramFile(fileId, inPath);

    await enqueueHeavy(() => runProcess(PYTHON, [WORKER_SCRIPT, mode, inPath, outPath], 90_000));

    if (!fs.existsSync(outPath)) {
      throw new Error('Не удалось создать итоговый файл');
    }

    if (isPng) {
      await sendDocumentFile(chatId, outPath, `no_bg_${jobId}.png`, '✂️ Фон удалён! Прозрачный PNG-файл.');
    } else {
      const sent = await sendStickerFile(chatId, outPath, false);
      const stFileId = sent?.sticker?.file_id;
      if (stFileId) {
        const skey = storeEntry(stickerStore, { fileId: stFileId, format: 'static' });
        await sendText(chatId, '😎 Стикер готов! Хочешь сохранить его в свой личный стикерпак?', {
          reply_markup: {
            inline_keyboard: [[{ text: '➕ Добавить в мой стикерпак', callback_data: `pack:${skey}` }]],
          },
        });
      }
    }

    trackOp(userId);
    const left = getUsesLeft(userId);
    const note = left === Infinity ? '♾️ Безлимит' : `Осталось бесплатно: ${left}/${FREE_LIMIT}`;
    await editText(chatId, messageId, `✅ Готово!\n${note}`);
  } catch (err) {
    console.error('[Image job error]', err.message);
    await editText(chatId, messageId, `❌ Ошибка обработки:\n${err.message.slice(0, 300)}`);
  } finally {
    activeUsers.delete(chatId);
    for (const f of [inPath, outPath]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

async function handleVideoStickerJob(chatId, userId, messageId, fileId) {
  if (getUsesLeft(userId) <= 0) {
    await editText(
      chatId,
      messageId,
      `🔒 Бесплатный лимит (${FREE_LIMIT} обработок) исчерпан!\n\nОткрой ♾️ Безлимит навсегда за ${VIP_PRICE_STARS} ⭐ — или пригласи друга и получи +${REF_BONUS} попытки бесплатно!`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} обработок — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
            [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
          ],
        },
      }
    );
    return;
  }

  if (activeUsers.has(chatId)) {
    await sendText(chatId, '⏳ Подождите, предыдущее видео ещё обрабатывается.');
    return;
  }
  activeUsers.add(chatId);

  const jobId = crypto.randomBytes(4).toString('hex');
  const inPath = path.join(TMP_DIR, `vid_${jobId}.mp4`);
  const outPath = path.join(TMP_DIR, `vst_${jobId}.webm`);

  try {
    await editText(chatId, messageId, '🎬 Делаю видео-стикер (до 3 сек, VP9 WEBM)...');
    await sendAction(chatId, 'choose_sticker');
    await downloadTelegramFile(fileId, inPath);

    await enqueueHeavy(() => convertToVideoSticker(inPath, outPath));

    const sent = await sendStickerFile(chatId, outPath, true);
    const stFileId = sent?.sticker?.file_id;
    if (stFileId) {
      const skey = storeEntry(stickerStore, { fileId: stFileId, format: 'video' });
      await sendText(chatId, '🎬 Видео-стикер готов! Добавить в твой стикерпак?', {
        reply_markup: {
          inline_keyboard: [[{ text: '➕ Добавить в мой стикерпак', callback_data: `pack:${skey}` }]],
        },
      });
    }

    trackOp(userId);
    const left = getUsesLeft(userId);
    const note = left === Infinity ? '♾️ Безлимит' : `Осталось бесплатно: ${left}/${FREE_LIMIT}`;
    await editText(chatId, messageId, `✅ Видео-стикер готов!\n${note}`);
  } catch (err) {
    console.error('[Video sticker error]', err.message);
    await editText(chatId, messageId, `❌ Ошибка видео-стикера:\n${err.message.slice(0, 300)}`);
  } finally {
    activeUsers.delete(chatId);
    for (const f of [inPath, outPath]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

// =========================================================================
// 6. UPDATE DISPATCHER
// =========================================================================
async function handleUpdate(upd) {
  if (upd.pre_checkout_query) {
    try {
      await tgCall('answerPreCheckoutQuery', {
        pre_checkout_query_id: upd.pre_checkout_query.id,
        ok: true,
      });
    } catch (e) {
      console.error('[PreCheckout error]', e.message);
    }
    return;
  }

  if (upd.message?.successful_payment) {
    const msg = upd.message;
    const sp = msg.successful_payment;
    trackUser(msg.from);
    if ((sp.invoice_payload || '').startsWith('pack10_')) {
      const id = String(msg.from.id);
      if (stats.users[id]) {
        stats.users[id].bonus = (stats.users[id].bonus || 0) + PACK10_BONUS;
      }
      stats.total_stars = (stats.total_stars || 0) + (sp.total_amount || PACK10_PRICE_STARS);
      saveStats();
      await sendText(
        msg.chat.id,
        `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n⚡ Вам начислено +${PACK10_BONUS} обработок (доступно: ${getUsesLeft(msg.from.id)}). Присылайте фото или видео!`
      );
      return;
    }
    grantVip(msg.from.id, sp.telegram_payment_charge_id, sp.total_amount || VIP_PRICE_STARS);
    console.log(`[VIP PAID] User ${msg.from.id} paid ${sp.total_amount} ${sp.currency}`);
    await sendText(
      msg.chat.id,
      `🎉 Оплата ${sp.total_amount} ⭐ прошла успешно!\n\n👑 Вам открыт ♾️ БЕЗЛИМИТ навсегда. Присылайте любые фото, GIF и видео!`
    );
    return;
  }

  if (upd.message) {
    const msg = upd.message;
    const chatId = msg.chat.id;
    const userId = msg.from?.id || chatId;
    const isNewUser = trackUser(msg.from);

    // 1. Photo or image document
    let imgFileId = null;
    if (msg.photo && msg.photo.length > 0) {
      imgFileId = msg.photo[msg.photo.length - 1].file_id;
    } else if (msg.document && /^image\/(png|jpeg|jpg|webp)$/i.test(msg.document.mime_type || '')) {
      imgFileId = msg.document.file_id;
    }

    if (imgFileId) {
      if (getUsesLeft(userId) <= 0) {
        await sendText(
          chatId,
          `🔒 Вы уже использовали все бесплатные обработки!\n\nОткройте ♾️ Безлимит навсегда за ${VIP_PRICE_STARS} ⭐ или пригласите друга за +${REF_BONUS} бесплатных попыток:`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: `⚡ +${PACK10_BONUS} обработок — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
                [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
              ],
            },
          }
        );
        return;
      }

      const key = storeEntry(mediaStore, { fileId: imgFileId, kind: 'image' });
      await sendText(chatId, '🎨 Что сделать с этим фото?', {
        reply_markup: {
          inline_keyboard: [
            [{ text: '😎 Стикер без фона + белая обводка', callback_data: `img:${key}:sticker_bg_outline` }],
            [{ text: '✂️ Просто удалить фон (PNG)', callback_data: `img:${key}:rmbg_png` }],
            [{ text: '✨ Стикер без фона (без обводки)', callback_data: `img:${key}:sticker_bg_clean` }],
            [
              { text: '⬜ Стикер с рамкой', callback_data: `img:${key}:sticker_rounded` },
              { text: '⭕ Круглый стикер', callback_data: `img:${key}:sticker_circle` },
            ],
          ],
        },
      });
      return;
    }

    // 2. Video / GIF / Video Note
    let vidObj = null;
    if (msg.video) vidObj = msg.video;
    else if (msg.animation) vidObj = msg.animation;
    else if (msg.video_note) vidObj = msg.video_note;

    if (vidObj) {
      if (vidObj.file_size && vidObj.file_size > MAX_TG_DOWNLOAD_BYTES) {
        const mb = (vidObj.file_size / (1024 * 1024)).toFixed(1);
        await sendText(
          chatId,
          `⚠️ Это видео весит ${mb} МБ, а Telegram разрешает ботам принимать файлы только до 20 МБ.\n\n` +
          `💡 Как сделать видео-стикер за 5 секунд:\n` +
          `Нажми 📎 → выбери это видео → обрежь его в редакторе Telegram до 2–3 секунд (видео-стикер всё равно длится максимум 3 секунды) и отправь снова!`
        );
        return;
      }

      if (getUsesLeft(userId) <= 0) {
        await sendText(
          chatId,
          `🔒 Бесплатный лимит обработок исчерпан!\n\nОткройте ♾️ Безлимит за ${VIP_PRICE_STARS} ⭐ или пригласите друга за +${REF_BONUS} попыток:`,
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: `⚡ +${PACK10_BONUS} обработок — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
                [{ text: `🎁 Пригласить друга (+${REF_BONUS} бесплатно)`, callback_data: 'ref_menu' }],
              ],
            },
          }
        );
        return;
      }

      const key = storeEntry(mediaStore, { fileId: vidObj.file_id, kind: 'video' });
      await sendText(chatId, '🎬 Превратить это видео/GIF в видео-стикер Telegram (до 3 сек)?', {
        reply_markup: {
          inline_keyboard: [[{ text: '🎬 Сделать видео-стикер', callback_data: `vid:${key}` }]],
        },
      });
      return;
    }

    // 3. Text commands
    const text = (msg.text || '').trim();
    if (!text) return;

    if (text === '/myid') {
      await sendText(chatId, `🆔 Ваш Telegram ID: ${userId}`);
      return;
    }

    if (text.startsWith('/owner')) {
      const code = text.split(/\s+/)[1] || '';
      if (OWNER_CODE && code === OWNER_CODE) {
        stats.admin_id = String(userId);
        saveStats();
        await sendText(
          chatId,
          `🛡 Вы назначены владельцем @${BOT_USERNAME}!\n\n• Для вас всё ♾️ БЕСПЛАТНО навсегда.\n• Доступны команды /stats и /grant <user_id>.`
        );
      } else {
        await sendText(chatId, '❌ Неверный код владельца.');
      }
      return;
    }

    if (text.startsWith('/grant')) {
      if (!isAdmin(userId)) {
        await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
        return;
      }
      const targetId = text.split(/\s+/)[1];
      if (!targetId) {
        await sendText(chatId, 'Использование: /grant <telegram_user_id>');
        return;
      }
      grantVip(targetId, 'admin_gift', 0);
      await sendText(chatId, `👑 Пользователю ${targetId} выдан бесплатный ♾️ безлимит!`);
      return;
    }

    if (text === '/stats') {
      if (stats.admin_id && !isAdmin(userId)) {
        await sendText(chatId, '⛔ Команда доступна только владельцу бота.');
        return;
      }
      await sendText(chatId, formatStatsText());
      return;
    }

    if (text === '/mypack') {
      const packName = getUserPackName(userId);
      try {
        await tgCall('getStickerSet', { name: packName });
        await sendText(chatId, '📦 Вот твой личный стикерпак:', {
          reply_markup: {
            inline_keyboard: [[{ text: '📦 Открыть мой стикерпак', url: `https://t.me/addstickers/${packName}` }]],
          },
        });
      } catch {
        await sendText(chatId, '📦 У тебя ещё нет стикерпака! Просто пришли мне любое фото или видео, сделай стикер и нажми «➕ Добавить в мой стикерпак».');
      }
      return;
    }

    if (text === '/vip' || text === '/buy') {
      if (isVip(userId)) {
        await sendText(chatId, isAdmin(userId) ? '🛡 Вы владелец бота — у вас ♾️ бесплатный безлимит!' : '👑 У вас уже активен ♾️ БЕЗЛИМИТ навсегда!');
        return;
      }
      await sendText(chatId, '⭐ Выберите подходящий пакет:', {
        reply_markup: {
          inline_keyboard: [
            [{ text: `⚡ +${PACK10_BONUS} обработок — ${PACK10_PRICE_STARS} ⭐`, callback_data: 'buy_pack10' }],
            [{ text: getVipBtnText(), callback_data: 'buy_vip' }],
          ],
        },
      });
      return;
    }

    if (text === '/paysupport') {
      await sendText(chatId, '⭐ По вопросам оплаты Telegram Stars обращайтесь к владельцу бота.');
      return;
    }

    if (text === '/avatar') {
      if (fs.existsSync(AVATAR_PATH)) {
        await sendPhotoFile(chatId, AVATAR_PATH, '🖼 Аватарка бота — перешлите её в @BotFather после команды /setuserpic');
      } else {
        await sendText(chatId, 'Файл bot_avatar.png не найден.');
      }
      return;
    }

    if (text === '/ref' || text === '/invite') {
      await sendRefCard(chatId, userId);
      return;
    }

    if (text === '/bots') {
      await sendText(chatId, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
        reply_markup: buildOtherBotsKeyboard(),
      });
      return;
    }

    if (text === '/start' || text.startsWith('/start ') || text === '/help') {
      const param = text.split(/\s+/)[1] || '';
      if (param.startsWith('ref_')) {
        await applyReferralIfNew(userId, param.slice(4), isNewUser);
      }
      const left = getUsesLeft(userId);
      const statusLine = isAdmin(userId)
        ? '🛡 Статус: Владелец (♾️ бесплатно)'
        : left === Infinity
          ? '👑 Статус: VIP (♾️ безлимит)'
          : `🎁 Бесплатных обработок: ${left} (пригласи друга = +${REF_BONUS}, ${isNewYearPromo() ? '🎄 VIP к НГ = 25 ⭐ вместо 50 ⭐' : `VIP = ${VIP_PRICE_STARS} ⭐`})`;

      const welcome = [
        '👋 Привет! Я удаляю фон с фото (ИИ) и делаю крутые стикеры для Telegram!',
        '',
        '✨ Что я умею:',
        '• ✂️ Вырезать фон с фото → прозрачный PNG',
        '• 😎 Сделать стикер без фона + белая обводка',
        '• 🎬 Превратить видео/GIF в видео-стикер',
        '• 📦 Собрать твой личный стикерпак (/mypack)',
        '',
        statusLine,
        '',
        '👇 Просто отправь мне любое фото, GIF или короткое видео!',
      ].join('\n');

      const kb = {
        inline_keyboard: [
          [{ text: `🎁 +${REF_BONUS} попытки за друга`, callback_data: 'ref_menu' }],
          [{ text: '🤖 Другие наши боты', callback_data: 'other_bots' }],
        ],
      };

      if (fs.existsSync(AVATAR_PATH)) {
        await sendPhotoFile(chatId, AVATAR_PATH, welcome, { reply_markup: kb });
      } else {
        await sendText(chatId, welcome, { reply_markup: kb });
      }
      return;
    }

    await sendText(chatId, '📸 Просто отправь мне фото, картинку, GIF или короткое видео — и я сделаю стикер или удалю фон!');
    return;
  }

  if (upd.callback_query) {
    const cq = upd.callback_query;
    trackUser(cq.from);
    const data = cq.data || '';
    try {
      await tgCall('answerCallbackQuery', { callback_query_id: cq.id });
    } catch {}

    if (data === 'ref_menu') {
      await sendRefCard(cq.message.chat.id, cq.from.id);
      return;
    }

    if (data === 'other_bots') {
      await sendText(cq.message.chat.id, '🤖 Другие наши полезные боты — попробуй бесплатно:', {
        reply_markup: buildOtherBotsKeyboard(),
      });
      return;
    }

    if (data === 'buy_pack10') {
      if (isVip(cq.from.id)) {
        await sendText(cq.message.chat.id, '👑 У вас уже открыт ♾️ БЕЗЛИМИТ!');
      } else {
        await sendPack10Invoice(cq.message.chat.id);
      }
      return;
    }

    if (data === 'buy_vip') {
      if (isVip(cq.from.id)) {
        await sendText(cq.message.chat.id, '👑 У вас уже открыт ♾️ БЕЗЛИМИТ!');
      } else {
        await sendVipInvoice(cq.message.chat.id);
      }
      return;
    }

    if (data.startsWith('img:')) {
      const [, key, mode] = data.split(':');
      const item = mediaStore.get(key);
      if (!item) {
        await editText(cq.message.chat.id, cq.message.message_id, '⌛ Кнопка устарела. Отправь фото ещё раз.');
        return;
      }
      handleImageJob(cq.message.chat.id, cq.from.id, cq.message.message_id, item.fileId, mode);
      return;
    }

    if (data.startsWith('vid:')) {
      const [, key] = data.split(':');
      const item = mediaStore.get(key);
      if (!item) {
        await editText(cq.message.chat.id, cq.message.message_id, '⌛ Кнопка устарела. Отправь видео ещё раз.');
        return;
      }
      handleVideoStickerJob(cq.message.chat.id, cq.from.id, cq.message.message_id, item.fileId);
      return;
    }

    if (data.startsWith('pack:')) {
      const [, skey] = data.split(':');
      const st = stickerStore.get(skey);
      if (!st) {
        await sendText(cq.message.chat.id, '⌛ Кнопка устарела. Сделай стикер ещё раз.');
        return;
      }
      try {
        await addStickerToUserPack(cq.message.chat.id, cq.from, st.fileId, st.format);
      } catch (err) {
        console.error('[StickerPack error]', err.message);
        await sendText(cq.message.chat.id, `❌ Не удалось добавить в стикерпак:\n${err.message.slice(0, 250)}`);
      }
    }
  }
}

// =========================================================================
// 7. SERVER & STARTUP (CLOUD WEBHOOK + LOCAL POLLING FALLBACK)
// =========================================================================
const WEBHOOK_SECRET = crypto.createHash('sha256').update(`wh:${BOT_TOKEN}`).digest('hex').slice(0, 32);
const PUBLIC_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || '').replace(/\/+$/, '');

async function main() {
  // Bind HTTP port IMMEDIATELY (~20ms) before any Telegram API calls so cold wake-ups never return 502!
  if (PUBLIC_URL || process.env.PORT) {
    const port = Number(process.env.PORT || 10000);
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/tg-webhook') {
        const hdr = req.headers['x-telegram-bot-api-secret-token'];
        if (hdr !== WEBHOOK_SECRET) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('OK');
          try {
            const upd = JSON.parse(body);
            handleUpdate(upd).catch((e) => console.error('[Update error]', e.message));
          } catch (e) {
            console.error('[Webhook JSON error]', e.message);
          }
        });
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`OK - @${BOT_USERNAME} is running`);
    });

    await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
    console.log(`🌐 HTTP/Webhook server listening on port ${port} (instant bind)`);

    // Background Telegram init (never blocks incoming webhook requests!)
    (async () => {
      try {
        const me = await tgCall('getMe');
        BOT_USERNAME = me.username || BOT_USERNAME;
        console.log(`✅ Бот запущен: @${BOT_USERNAME} (${me.first_name}) | лимит: ${FREE_LIMIT} -> ${VIP_PRICE_STARS} ⭐`);

        if (PUBLIC_URL) {
          const webhookUrl = `${PUBLIC_URL}/tg-webhook`;
          await tgCall('setWebhook', {
            url: webhookUrl,
            secret_token: WEBHOOK_SECRET,
            allowed_updates: ['message', 'callback_query', 'pre_checkout_query'],
          });
          console.log(`🔗 Telegram Webhook активен: ${webhookUrl}`);
        }
      } catch (e) {
        console.error('[Init warn]', e.message);
      }
    })();

    if (PUBLIC_URL && ENABLE_KEEP_ALIVE) {
      const pingUrl = `${PUBLIC_URL}/health`;
      setInterval(async () => {
        try {
          const r = await fetch(pingUrl);
          console.log(`[Keep-Alive] ${new Date().toISOString().slice(11, 19)} -> HTTP ${r.status}`);
        } catch (e) {
          console.error('[Keep-Alive error]', e.message);
        }
      }, 10 * 60 * 1000);
      console.log(`💓 Авто-пинг запущен (каждые 10 мин -> ${pingUrl})`);
    } else if (PUBLIC_URL) {
      console.log('💤 Эконом-режим Webhook Auto-Wake (мгновенный старт порта, 0 часов в простое)');
    }
    return;
  }

  // Local polling mode
  const me = await tgCall('getMe');
  BOT_USERNAME = me.username || BOT_USERNAME;
  console.log(`✅ Бот запущен локально: @${BOT_USERNAME}`);
  await tgCall('deleteWebhook', { drop_pending_updates: false });
  let offset = 0;
  while (true) {
    try {
      const updates = await tgCall('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query', 'pre_checkout_query'],
      });
      for (const upd of updates) {
        offset = upd.update_id + 1;
        handleUpdate(upd).catch((e) => console.error('[Update error]', e.message));
      }
    } catch (err) {
      console.error('[Polling error]', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

main().catch((err) => {
  console.error('[Fatal]', err.message);
  process.exit(1);
});
