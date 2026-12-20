import os
import sys
import numpy as np
from PIL import Image, ImageOps, ImageFilter, ImageDraw

MODEL_PATH = os.environ.get("U2NETP_MODEL", os.path.join(os.path.dirname(__file__), "models", "u2netp.onnx"))


def load_rgb_image(path: str, max_side: int = 1600) -> Image.Image:
    img = Image.open(path)
    img = ImageOps.exif_transpose(img)
    if img.mode != "RGB":
        if img.mode in ("RGBA", "LA") or ("transparency" in img.info):
            bg = Image.new("RGB", img.size, (255, 255, 255))
            rgba = img.convert("RGBA")
            bg.paste(rgba, mask=rgba.split()[3])
            img = bg
        else:
            img = img.convert("RGB")
    w, h = img.size
    if max(w, h) > max_side:
        scale = max_side / float(max(w, h))
        img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.Resampling.LANCZOS)
    return img


def remove_background(rgb_img: Image.Image) -> Image.Image:
    import onnxruntime as ort

    if not os.path.exists(MODEL_PATH):
        raise FileNotFoundError(f"Model not found: {MODEL_PATH}")

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC

    session = ort.InferenceSession(MODEL_PATH, sess_options=opts, providers=["CPUExecutionProvider"])
    input_name = session.get_inputs()[0].name

    # Preprocess for U2NETP (320x320 RGB ImageNet normalized, NCHW float32)
    resized = rgb_img.resize((320, 320), Image.Resampling.BILINEAR)
    arr = np.asarray(resized, dtype=np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    arr = (arr - mean) / std
    inp = np.transpose(arr, (2, 0, 1))[None, :, :, :].astype(np.float32)

    outputs = session.run(None, {input_name: inp})
    pred = outputs[0][0, 0, :, :]

    pmin, pmax = float(pred.min()), float(pred.max())
    if pmax - pmin < 1e-6:
        mask_norm = np.ones_like(pred, dtype=np.float32)
    else:
        mask_norm = (pred - pmin) / (pmax - pmin)

    mask_u8 = np.clip(mask_norm * 255.0, 0, 255).astype(np.uint8)
    mask_img = Image.fromarray(mask_u8, mode="L").resize(rgb_img.size, Image.Resampling.LANCZOS)

    # Clean soft background haze while preserving smooth anti-aliased edges
    m = np.asarray(mask_img, dtype=np.float32)
    m = np.clip((m - 28.0) * (255.0 / 195.0), 0.0, 255.0).astype(np.uint8)
    clean_mask = Image.fromarray(m, mode="L")
    clean_mask = remove_small_specks(clean_mask)

    rgba = rgb_img.convert("RGBA")
    rgba.putalpha(clean_mask)
    return rgba


def remove_small_specks(mask_img: Image.Image, min_ratio: float = 0.04) -> Image.Image:
    """Remove tiny disconnected background blobs so they don't become stray dots in stickers."""
    grid = 128
    small = mask_img.resize((grid, grid), Image.Resampling.BILINEAR)
    binary = (np.asarray(small, dtype=np.uint8) > 64).tolist()
    visited = [[False] * grid for _ in range(grid)]
    components = []

    for y in range(grid):
        for x in range(grid):
            if binary[y][x] and not visited[y][x]:
                stack = [(y, x)]
                visited[y][x] = True
                comp = []
                while stack:
                    cy, cx = stack.pop()
                    comp.append((cy, cx))
                    for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                        if 0 <= ny < grid and 0 <= nx < grid and binary[ny][nx] and not visited[ny][nx]:
                            visited[ny][nx] = True
                            stack.append((ny, nx))
                components.append(comp)

    if len(components) <= 1:
        return mask_img

    max_area = max(len(c) for c in components)
    threshold = max(20, int(max_area * min_ratio))
    keep = np.zeros((grid, grid), dtype=np.uint8)
    for comp in components:
        if len(comp) >= threshold:
            for cy, cx in comp:
                keep[cy, cx] = 255

    keep_img = Image.fromarray(keep, mode="L").filter(ImageFilter.MaxFilter(5))
    keep_full = keep_img.resize(mask_img.size, Image.Resampling.BILINEAR)
    out = np.minimum(np.asarray(mask_img, dtype=np.uint8), np.asarray(keep_full, dtype=np.uint8))
    return Image.fromarray(out, mode="L")


def trim_transparent(rgba: Image.Image) -> Image.Image:
    bbox = rgba.getbbox()
    if not bbox:
        return rgba
    return rgba.crop(bbox)


def fit_telegram_sticker(rgba: Image.Image) -> Image.Image:
    w, h = rgba.size
    if w >= h:
        nw = 512
        nh = max(1, round(h * 512 / w))
    else:
        nh = 512
        nw = max(1, round(w * 512 / h))
    return rgba.resize((nw, nh), Image.Resampling.LANCZOS)


def add_white_outline(rgba: Image.Image, outline_px: int = 16) -> Image.Image:
    # First normalize scale near 512 so outline thickness is consistent across all input sizes
    w, h = rgba.size
    target_inner = 512 - outline_px * 2 - 8
    scale = target_inner / float(max(w, h))
    rw = max(1, round(w * scale))
    rh = max(1, round(h * scale))
    fg = rgba.resize((rw, rh), Image.Resampling.LANCZOS)

    pad = outline_px + 6
    cw, ch = rw + pad * 2, rh + pad * 2
    padded = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    padded.paste(fg, (pad, pad))

    # Build smooth, round, anti-aliased dilation mask for the white sticker border
    alpha = padded.split()[3]
    solid = alpha.point(lambda p: 255 if p > 85 else 0)

    # Circular-feel dilation: combine small MaxFilter steps + Gaussian blur + smooth ramp
    dilated = solid
    steps = max(1, outline_px // 4)
    for _ in range(steps):
        dilated = dilated.filter(ImageFilter.MaxFilter(5))
    dilated = dilated.filter(ImageFilter.GaussianBlur(radius=max(2.0, outline_px * 0.45)))
    border_alpha = dilated.point(lambda p: min(255, max(0, int((p - 45) * 6.5))))

    white_layer = Image.new("RGBA", (cw, ch), (255, 255, 255, 0))
    white_layer.putalpha(border_alpha)

    out = Image.alpha_composite(white_layer, padded)
    return fit_telegram_sticker(trim_transparent(out))


def make_rounded_sticker(rgb_img: Image.Image) -> Image.Image:
    w, h = rgb_img.size
    pad = 10
    inner = 512 - pad * 2
    if w >= h:
        nw = inner
        nh = max(64, round(h * inner / w))
    else:
        nh = inner
        nw = max(64, round(w * inner / h))
    img = rgb_img.resize((nw, nh), Image.Resampling.LANCZOS).convert("RGBA")

    # Anti-aliased 4x supersampled rounded-rectangle mask + crisp white border
    ss = 4
    ow, oh = nw + pad * 2, nh + pad * 2
    outer_mask = Image.new("L", (ow * ss, oh * ss), 0)
    odraw = ImageDraw.Draw(outer_mask)
    r_out = int(min(ow, oh) * 0.14) * ss
    odraw.rounded_rectangle([0, 0, ow * ss - 1, oh * ss - 1], radius=r_out, fill=255)
    outer_mask = outer_mask.resize((ow, oh), Image.Resampling.LANCZOS)

    inner_mask = Image.new("L", (nw * ss, nh * ss), 0)
    idraw = ImageDraw.Draw(inner_mask)
    r_in = max(8, int(min(nw, nh) * 0.12)) * ss
    idraw.rounded_rectangle([0, 0, nw * ss - 1, nh * ss - 1], radius=r_in, fill=255)
    inner_mask = inner_mask.resize((nw, nh), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (ow, oh), (255, 255, 255, 0))
    canvas.putalpha(outer_mask)

    img.putalpha(inner_mask)
    canvas.paste(img, (pad, pad), img)
    return fit_telegram_sticker(canvas)


def make_circle_sticker(rgb_img: Image.Image) -> Image.Image:
    w, h = rgb_img.size
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    sq = rgb_img.crop((left, top, left + side, top + side))

    pad = 12
    inner = 512 - pad * 2
    sq = sq.resize((inner, inner), Image.Resampling.LANCZOS).convert("RGBA")

    ss = 4
    outer_mask = Image.new("L", (512 * ss, 512 * ss), 0)
    ImageDraw.Draw(outer_mask).ellipse([0, 0, 512 * ss - 1, 512 * ss - 1], fill=255)
    outer_mask = outer_mask.resize((512, 512), Image.Resampling.LANCZOS)

    inner_mask = Image.new("L", (inner * ss, inner * ss), 0)
    ImageDraw.Draw(inner_mask).ellipse([0, 0, inner * ss - 1, inner * ss - 1], fill=255)
    inner_mask = inner_mask.resize((inner, inner), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (512, 512), (255, 255, 255, 0))
    canvas.putalpha(outer_mask)

    sq.putalpha(inner_mask)
    canvas.paste(sq, (pad, pad), sq)
    return canvas


def main():
    if len(sys.argv) < 4:
        print("Usage: bg_worker.py <mode> <input_path> <output_path>", file=sys.stderr)
        sys.exit(1)

    mode, in_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
    rgb = load_rgb_image(in_path)

    if mode == "rmbg_png":
        cutout = remove_background(rgb)
        cutout.save(out_path, format="PNG", optimize=True)
    elif mode == "sticker_bg_outline":
        cutout = trim_transparent(remove_background(rgb))
        sticker = add_white_outline(cutout, outline_px=15)
        sticker.save(out_path, format="WEBP", quality=92, method=4)
    elif mode == "sticker_bg_clean":
        cutout = trim_transparent(remove_background(rgb))
        sticker = fit_telegram_sticker(cutout)
        sticker.save(out_path, format="WEBP", quality=92, method=4)
    elif mode == "sticker_rounded":
        sticker = make_rounded_sticker(rgb)
        sticker.save(out_path, format="WEBP", quality=92, method=4)
    elif mode == "sticker_circle":
        sticker = make_circle_sticker(rgb)
        sticker.save(out_path, format="WEBP", quality=92, method=4)
    else:
        raise ValueError(f"Unknown mode: {mode}")

    print("OK", out_path)


if __name__ == "__main__":
    main()
