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

INK = (22, 22, 22)            # #161616 (grey-1100)
INK_BOTTOM = (36, 36, 36)     # #242424 (grey-1000)
BLUE_DARK = (50, 80, 223)     # #3250df (blue-800)
BLUE_LIGHT = (59, 92, 246)    # #3b5cf6 (blue-600)
WHITE = (242, 242, 242)       # #f2f2f2 (grey-200)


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


# Stacked database/table bars. Equal width, generous radius, leading row dot.
BAR_HW = 222.0
BAR_HH = 49.0
BAR_RADIUS = 49.0
BAR_GAP = 33.0
BAR_DOT_RADIUS = 13.5
BAR_DOT_OFFSET = 50.0

BARS = [
    {
        "cy": CENTER - BAR_HH * 2.0 - BAR_GAP,
        "top": WHITE,
        "bottom": (219, 219, 219),
        "dot": INK,
        "dot_alpha": 1.0,
    },
    {
        "cy": CENTER,
        "top": BLUE_LIGHT,
        "bottom": BLUE_DARK,
        "dot": WHITE,
        "dot_alpha": 1.0,
    },
    {
        "cy": CENTER + BAR_HH * 2.0 + BAR_GAP,
        "top": (58, 58, 58),
        "bottom": (46, 46, 46),
        "dot": WHITE,
        "dot_alpha": 0.94,
    },
]

SHADOW_OFFSET_Y = 12.0
SHADOW_ALPHA = 0.42
SHADOW_SIGMA = 17.0


def render_master():
    """Render the 1024x1024 master as straight RGBA bytes."""
    pixels = bytearray(SIZE * SIZE * 4)
    # Soft OpenCode blue glow behind the mark keeps the lower dark bar readable.
    glow_cx = CENTER
    glow_cy = 470.0
    glow_radius = 430.0

    for y in range(SIZE):
        py = y + 0.5
        row_offset = y * SIZE * 4
        bg_t = clamp01((py - 100.0) / 824.0)
        # Ease the vertical gradient so the top stays deep and calm.
        bg_t = bg_t * bg_t * (3.0 - 2.0 * bg_t)
        base = mix(INK, INK_BOTTOM, bg_t)
        topness = clamp01((CENTER - py) / BODY_RADIUS * 0.5 + 0.5)

        for x in range(SIZE):
            px = x + 0.5
            sd = squircle_distance(px, py)
            if sd <= -0.75:
                continue
            coverage = clamp01(sd + 0.5)
            if coverage <= 0.0:
                continue

            # Background gradient plus a faint blue aura at the top center.
            r, g, b = base
            gd = math.hypot(px - glow_cx, py - glow_cy) / glow_radius
            if gd < 1.0:
                falloff = (1.0 - gd) ** 2
                r += 6.0 * falloff
                g += 12.0 * falloff
                b += 38.0 * falloff

            # Soft shadows under each bar.
            for bar in BARS:
                sdist = rrect_sdf(px, py - SHADOW_OFFSET_Y, CENTER, bar["cy"],
                                  BAR_HW, BAR_HH, BAR_RADIUS)
                if sdist <= 0.0:
                    sa = SHADOW_ALPHA
                else:
                    q = sdist / SHADOW_SIGMA
                    if q > 3.2:
                        continue
                    sa = SHADOW_ALPHA * math.exp(-q * q)
                keep = 1.0 - sa
                r *= keep
                g *= keep
                b *= keep

            # Bars, highlights, and row dots.
            for bar in BARS:
                cy = bar["cy"]
                bdist = rrect_sdf(px, py, CENTER, cy, BAR_HW, BAR_HH, BAR_RADIUS)
                if bdist < 1.5:
                    cov = clamp01(0.5 - bdist)
                    if cov > 0.0:
                        local = clamp01((py - (cy - BAR_HH)) / (2.0 * BAR_HH))
                        col = mix(bar["top"], bar["bottom"], local)
                        # Thin inner highlight along the top edge.
                        depth = -bdist
                        if depth < 4.0:
                            sheen = (1.0 - depth / 4.0) ** 2
                            col = mix(col, (255, 255, 255), 0.16 * sheen)
                        r += (col[0] - r) * cov
                        g += (col[1] - g) * cov
                        b += (col[2] - b) * cov

                # Leading dot, like a row marker in a table.
                dot_x = CENTER - BAR_HW + BAR_DOT_OFFSET
                ddist = circle_sdf(px, py, dot_x, cy, BAR_DOT_RADIUS)
                if ddist < 1.5:
                    dcov = clamp01(0.5 - ddist) * bar["dot_alpha"]
                    if dcov > 0.0:
                        dc = bar["dot"]
                        r += (dc[0] - r) * dcov
                        g += (dc[1] - g) * dcov
                        b += (dc[2] - b) * dcov

            # Subtle glass rim: brighter along the top edge, fading at the bottom.
            if sd >= 0.0 and sd < 2.6:
                rim = (1.0 - sd / 2.6) ** 2
                rim_alpha = rim * (0.05 + 0.17 * topness)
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
