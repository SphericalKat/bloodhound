#!/usr/bin/env python3
"""Generate the Bloodhound macOS app icon (AppIcon.icns).

Pure Python standard library: no third-party packages are needed.
The master artwork is drawn at 1024x1024, downsampled into every
iconset size, and compiled with macOS `iconutil`.

Usage:
    python3 scripts/gen-icon.py [OUTPUT.icns] [--png PREVIEW.png]
"""

import argparse
import math
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

SIZE = 1024
CENTER = SIZE / 2.0
BODY_RADIUS = 412.0  # 824pt squircle centered on a 1024pt canvas
SQUIRCLE_EXP = 5.0

# OpenCode Rune palette.
BASE = (8, 8, 8)              # #080808 deep base
CARD_TOP = (24, 24, 24)       # #181818 top of the raised card
CARD_BOTTOM = (20, 20, 20)    # #141414 bottom; midpoint is #161616
CARD_RIM = (45, 45, 45)       # #2d2d2d hairline rim
ROW_LIGHT = (250, 250, 250)   # #fafafa
ROW_MUTED = (219, 219, 219)   # #dbdbdb
ACCENT = (59, 92, 246)        # #3b5cf6 OpenCode blue

# Raised inner card.
CARD_HALF = 328.0
CARD_RADIUS = 146.0
CARD_RIM_WIDTH = 3.0
CARD_SHADOW_OFFSET_Y = 12.0
CARD_SHADOW_ALPHA = 0.55
CARD_SHADOW_SIGMA = 18.0

# Stacked database/table rows.
ROW_HALF_W = 232.0
ROW_HALF_H = 42.0
ROW_RADIUS = 28.0
ROW_GAP = 38.0
ROW_PITCH = ROW_HALF_H * 2.0 + ROW_GAP
ROW_CENTERS = (CENTER - ROW_PITCH, CENTER, CENTER + ROW_PITCH)
ROW_COLORS = (ROW_LIGHT, ROW_LIGHT, ROW_MUTED)

# Subtle OpenCode blue indicator dot in the card header.
DOT_RADIUS = 22.0
DOT_CX = CENTER + ROW_HALF_W - DOT_RADIUS
DOT_CY = CENTER - CARD_HALF + 84.0
DOT_GLOW_ALPHA = 0.10
DOT_GLOW_SIGMA = 30.0

# Outer squircle rim: just enough lift to read on dark wallpapers.
OUTER_RIM_WIDTH = 3.0
OUTER_RIM_ALPHA_TOP = 0.085
OUTER_RIM_ALPHA_BOTTOM = 0.025


def clamp01(value):
    if value < 0.0:
        return 0.0
    if value > 1.0:
        return 1.0
    return value


def mix(a, b, t):
    return (a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t)


def rrect_sdf(px, py, cx, cy, hw, hh, radius):
    """Signed distance to a rounded rectangle. Negative inside."""
    qx = abs(px - cx) - (hw - radius)
    qy = abs(py - cy) - (hh - radius)
    ax = qx if qx > 0.0 else 0.0
    ay = qy if qy > 0.0 else 0.0
    outside = math.hypot(ax, ay)
    inside = qx if qx > qy else qy
    if inside > 0.0:
        inside = 0.0
    return outside + inside - radius


def circle_sdf(px, py, cx, cy, radius):
    return math.hypot(px - cx, py - cy) - radius


def squircle_distance(px, py):
    """Approximate signed distance to the macOS-style squircle.

    Positive inside, negative outside, in pixels.
    """
    dx = abs(px - CENTER) / BODY_RADIUS
    dy = abs(py - CENTER) / BODY_RADIUS
    if dx < 1e-9 and dy < 1e-9:
        return BODY_RADIUS
    u5 = dx ** SQUIRCLE_EXP
    v5 = dy ** SQUIRCLE_EXP
    rho = (u5 + v5) ** (1.0 / SQUIRCLE_EXP)
    if rho < 1e-9:
        return BODY_RADIUS
    # |grad rho| in pixel units, used to turn the implicit value into a
    # distance so anti-aliasing and the rim band stay even everywhere.
    u8 = dx ** (2.0 * SQUIRCLE_EXP)
    v8 = dy ** (2.0 * SQUIRCLE_EXP)
    grad = (rho ** (1.0 - SQUIRCLE_EXP)) * math.sqrt(u8 + v8) / BODY_RADIUS
    if grad < 1e-12:
        return BODY_RADIUS
    return (1.0 - rho) / grad


def render_master():
    """Render the 1024x1024 master as straight RGBA bytes."""
    pixels = bytearray(SIZE * SIZE * 4)
    glow_limit = DOT_GLOW_SIGMA * 3.0

    for y in range(SIZE):
        py = y + 0.5
        row_offset = y * SIZE * 4
        for x in range(SIZE):
            px = x + 0.5
            sd = squircle_distance(px, py)
            if sd <= -0.75:
                continue
            coverage = clamp01(sd + 0.5)
            if coverage <= 0.0:
                continue

            r, g, b = BASE
            topness = clamp01((CENTER - py) / BODY_RADIUS * 0.5 + 0.5)

            # Soft drop shadow lifts the inner card off the deep base.
            sdist = rrect_sdf(px, py - CARD_SHADOW_OFFSET_Y, CENTER, CENTER,
                              CARD_HALF, CARD_HALF, CARD_RADIUS)
            if sdist <= 0.0:
                sa = CARD_SHADOW_ALPHA
            else:
                q = sdist / CARD_SHADOW_SIGMA
                sa = CARD_SHADOW_ALPHA * math.exp(-q * q) if q <= 3.0 else 0.0
            if sa > 0.0:
                keep = 1.0 - sa
                r *= keep
                g *= keep
                b *= keep

            # Raised inner card with a hairline rim along its edge.
            bdist = rrect_sdf(px, py, CENTER, CENTER,
                              CARD_HALF, CARD_HALF, CARD_RADIUS)
            if bdist < 0.75:
                cov = clamp01(0.5 - bdist)
                local = clamp01((py - (CENTER - CARD_HALF)) / (2.0 * CARD_HALF))
                col = mix(CARD_TOP, CARD_BOTTOM, local)
                r += (col[0] - r) * cov
                g += (col[1] - g) * cov
                b += (col[2] - b) * cov

                rim_sd = abs(bdist + CARD_RIM_WIDTH * 0.5) - CARD_RIM_WIDTH * 0.5
                rim_cov = clamp01(0.5 - rim_sd) * cov
                if rim_cov > 0.0:
                    r += (CARD_RIM[0] - r) * rim_cov
                    g += (CARD_RIM[1] - g) * rim_cov
                    b += (CARD_RIM[2] - b) * rim_cov

            # Crisp stacked database/table rows.
            for cy, col in zip(ROW_CENTERS, ROW_COLORS):
                rdist = rrect_sdf(px, py, CENTER, cy,
                                  ROW_HALF_W, ROW_HALF_H, ROW_RADIUS)
                if rdist < 0.75:
                    rcov = clamp01(0.5 - rdist)
                    if rcov > 0.0:
                        r += (col[0] - r) * rcov
                        g += (col[1] - g) * rcov
                        b += (col[2] - b) * rcov

            # Subtle OpenCode blue indicator dot with a faint halo.
            ddist = circle_sdf(px, py, DOT_CX, DOT_CY, DOT_RADIUS)
            if ddist < glow_limit:
                q = (ddist if ddist > 0.0 else 0.0) / DOT_GLOW_SIGMA
                ga = DOT_GLOW_ALPHA * math.exp(-q * q)
                r += (ACCENT[0] - r) * ga
                g += (ACCENT[1] - g) * ga
                b += (ACCENT[2] - b) * ga
            if ddist < 0.75:
                dcov = clamp01(0.5 - ddist)
                if dcov > 0.0:
                    r += (ACCENT[0] - r) * dcov
                    g += (ACCENT[1] - g) * dcov
                    b += (ACCENT[2] - b) * dcov

            # Outer squircle rim: brighter at the top, fading at the bottom.
            if 0.0 <= sd < OUTER_RIM_WIDTH:
                rim = (1.0 - sd / OUTER_RIM_WIDTH) ** 2
                rim_alpha = rim * (OUTER_RIM_ALPHA_BOTTOM +
                                   (OUTER_RIM_ALPHA_TOP - OUTER_RIM_ALPHA_BOTTOM) * topness)
                r += (255.0 - r) * rim_alpha
                g += (255.0 - g) * rim_alpha
                b += (255.0 - b) * rim_alpha

            idx = row_offset + x * 4
            pixels[idx] = int(clamp01(r / 255.0) * 255.0 + 0.5)
            pixels[idx + 1] = int(clamp01(g / 255.0) * 255.0 + 0.5)
            pixels[idx + 2] = int(clamp01(b / 255.0) * 255.0 + 0.5)
            pixels[idx + 3] = int(coverage * 255.0 + 0.5)
    return pixels


def downsample(master, target):
    """Area-average the 1024 master down to target x target RGBA bytes."""
    if target == SIZE:
        return bytes(master)
    k = SIZE // target
    inv_area = 1.0 / (k * k)
    out = bytearray(target * target * 4)
    row_stride = SIZE * 4
    for ty in range(target):
        sy0 = ty * k
        for tx in range(target):
            sx0 = tx * k
            asum = 0.0
            rsum = 0.0
            gsum = 0.0
            bsum = 0.0
            for sy in range(sy0, sy0 + k):
                base = sy * row_stride + sx0 * 4
                for sx in range(k):
                    i = base + sx * 4
                    a = master[i + 3]
                    if a:
                        asum += a
                        rsum += master[i] * a
                        gsum += master[i + 1] * a
                        bsum += master[i + 2] * a
            if asum > 0.0:
                o = (ty * target + tx) * 4
                out[o] = int(clamp01(rsum / asum / 255.0) * 255.0 + 0.5)
                out[o + 1] = int(clamp01(gsum / asum / 255.0) * 255.0 + 0.5)
                out[o + 2] = int(clamp01(bsum / asum / 255.0) * 255.0 + 0.5)
                out[o + 3] = int(clamp01(asum * inv_area / 255.0) * 255.0 + 0.5)
    return bytes(out)


def write_png(path, width, height, rgba):
    """Write 8-bit RGBA pixels as a PNG file."""
    def chunk(tag, data):
        body = tag + data
        return (struct.pack(">I", len(data)) + body +
                struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF))

    stride = width * 4
    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type: None
        raw.extend(rgba[y * stride:(y + 1) * stride])

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (b"\x89PNG\r\n\x1a\n" +
           chunk(b"IHDR", header) +
           chunk(b"IDAT", zlib.compress(bytes(raw), 9)) +
           chunk(b"IEND", b""))
    with open(path, "wb") as handle:
        handle.write(png)


ICONSET_ENTRIES = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]


def main():
    parser = argparse.ArgumentParser(description="Generate AppIcon.icns for Bloodhound")
    parser.add_argument("output", nargs="?", default="dist/AppIcon.icns",
                        help="output .icns path (default: dist/AppIcon.icns)")
    parser.add_argument("--png", dest="preview",
                        help="also write the 1024x1024 master PNG to this path")
    args = parser.parse_args()

    if sys.platform != "darwin" or shutil.which("iconutil") is None:
        sys.exit("gen-icon.py needs macOS with the iconutil tool")

    output = os.path.abspath(args.output)
    os.makedirs(os.path.dirname(output), exist_ok=True)

    master = render_master()
    cache = {}
    for _, px in ICONSET_ENTRIES:
        if px not in cache:
            cache[px] = downsample(master, px)

    if args.preview:
        preview = os.path.abspath(args.preview)
        os.makedirs(os.path.dirname(preview), exist_ok=True)
        write_png(preview, SIZE, SIZE, master)

    with tempfile.TemporaryDirectory(prefix="bloodhound-icon-") as tmp:
        iconset = os.path.join(tmp, "AppIcon.iconset")
        os.makedirs(iconset)
        for name, px in ICONSET_ENTRIES:
            write_png(os.path.join(iconset, name), px, px, cache[px])
        subprocess.run(["iconutil", "-c", "icns", iconset, "-o", output], check=True)

    print("ok: wrote %s" % output)


if __name__ == "__main__":
    main()
