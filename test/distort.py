#!/usr/bin/env python3
"""Generate realistic distorted test images for Round Code robustness testing."""

import io
import json
import os
import sys
import cv2
import numpy as np
from PIL import Image


def load_rgb(path):
    return np.array(Image.open(path).convert("RGB"))


def save_rgb(arr, path):
    arr_u8 = np.clip(np.rint(arr), 0, 255).astype(np.uint8)
    Image.fromarray(arr_u8, mode="RGB").save(path, format="PNG")


def rotate_img(img, angle_deg):
    h, w = img.shape[:2]
    center = (w / 2.0, h / 2.0)
    M = cv2.getRotationMatrix2D(center, angle_deg, 1.0)
    return cv2.warpAffine(
        img,
        M,
        (w, h),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )


def scale_img(img, factor):
    h, w = img.shape[:2]
    nw, nh = int(round(w * factor)), int(round(h * factor))
    interp = cv2.INTER_AREA if factor < 1.0 else cv2.INTER_CUBIC
    return cv2.resize(img, (nw, nh), interpolation=interp)


def off_center_gray_canvas(img):
    # Place scaled (65%) code off-center on a larger 1400x1100 neutral gray canvas
    scaled = scale_img(img, 0.65)
    sh, sw = scaled.shape[:2]
    cw, ch = 1400, 1100
    canvas = np.full((ch, cw, 3), 128, dtype=np.uint8)
    ox, oy = 520, 280
    canvas[oy : oy + sh, ox : ox + sw] = scaled
    return canvas


def gaussian_blur(img, sigma):
    ksize = int(2 * round(3 * sigma) + 1)
    return cv2.GaussianBlur(img, (ksize, ksize), sigmaX=sigma, sigmaY=sigma)


def jpeg_roundtrip(img, quality):
    buf = io.BytesIO()
    Image.fromarray(img, mode="RGB").save(buf, format="JPEG", quality=quality)
    buf.seek(0)
    return np.array(Image.open(buf).convert("RGB"))


def brightness_scale(img, factor):
    return np.clip(img.astype(np.float32) * factor, 0, 255).astype(np.uint8)


def additive_noise(img, sigma, seed=42):
    rng = np.random.default_rng(seed)
    noise = rng.normal(0.0, sigma, size=img.shape)
    return np.clip(img.astype(np.float32) + noise, 0, 255).astype(np.uint8)


def mild_perspective(img):
    h, w = img.shape[:2]
    src = np.float32([[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]])
    # Mild perspective tilt (~5-7% corner shift)
    dst = np.float32(
        [
            [w * 0.05, h * 0.04],
            [w * 0.93, h * 0.08],
            [w * 0.96, h * 0.93],
            [w * 0.03, h * 0.96],
        ]
    )
    H = cv2.getPerspectiveTransform(src, dst)
    return cv2.warpPerspective(
        img,
        H,
        (w, h),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )


def occlude_patch(img):
    # Paint an opaque gray circular blotch over ~5% of the data annulus to exercise RS ECC
    out = img.copy()
    h, w = out.shape[:2]
    cv2.circle(out, (int(w * 0.68), int(h * 0.36)), int(w * 0.085), (160, 160, 160), -1)
    return out


def combo_photo(img):
    # Realistic combined camera capture: rotate 29 deg + mild perspective + scale 70%
    # on off-center gray canvas + blur sigma 1.0 + brightness 0.85 + noise sigma 6 + JPEG q75
    im = rotate_img(img, 29.0)
    im = mild_perspective(im)
    scaled = scale_img(im, 0.70)
    sh, sw = scaled.shape[:2]
    canvas = np.full((1100, 1300, 3), 120, dtype=np.uint8)
    canvas[220 : 220 + sh, 410 : 410 + sw] = scaled
    im = gaussian_blur(canvas, 1.0)
    im = brightness_scale(im, 0.85)
    im = additive_noise(im, 6.0, seed=777)
    im = jpeg_roundtrip(im, 75)
    return im


def heavy_blur(img):
    return gaussian_blur(img, 2.2)


TRANSFORMS = [
    ("rot_17deg", lambda im: rotate_img(im, 17.0)),
    ("rot_133deg", lambda im: rotate_img(im, 133.0)),
    ("scale_60pct", lambda im: scale_img(im, 0.60)),
    ("scale_150pct", lambda im: scale_img(im, 1.50)),
    ("gray_offcenter", off_center_gray_canvas),
    ("blur_sigma1.0", lambda im: gaussian_blur(im, 1.0)),
    ("blur_sigma1.5", lambda im: gaussian_blur(im, 1.5)),
    ("jpeg_q70", lambda im: jpeg_roundtrip(im, 70)),
    ("bright_0.8x", lambda im: brightness_scale(im, 0.8)),
    ("noise_sigma8", lambda im: additive_noise(im, 8.0, seed=12345)),
    ("perspective", mild_perspective),
    ("occlude_blotch", occlude_patch),
    ("combo_photo", combo_photo),
    ("blur_sigma2.2", heavy_blur),
]


def main():
    if len(sys.argv) < 3:
        print("Usage: distort.py <out_dir> <tag:input_png> [...]", file=sys.stderr)
        sys.exit(1)

    out_dir = sys.argv[1]
    os.makedirs(out_dir, exist_ok=True)
    manifest = []

    for spec in sys.argv[2:]:
        tag, in_path = spec.split(":", 1)
        img = load_rgb(in_path)
        for tname, fn in TRANSFORMS:
            out_name = f"{tag}_{tname}.png"
            out_path = os.path.join(out_dir, out_name)
            distorted = fn(img)
            save_rgb(distorted, out_path)
            manifest.append({"tag": tag, "transform": tname, "path": out_path})

    print(json.dumps(manifest))


if __name__ == "__main__":
    main()
