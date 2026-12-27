#!/usr/bin/env python3
"""Render the sidebar deck icon (extension/icon.png).

The deck IconURL (Sidebar.xcu) points at icon.png and LibreOffice
renders a PNG at native size in the deck bar, so this is a 32x32 RGBA.
The icon must stay high-contrast on the LIGHT deck bar (AGENTS.md rule 41:
an earlier light-card version rendered as a near-invisible white square).
The new design mirrors public/favicon.svg — the Escribidore ape badge:
dark ink rounded square with the cream monkey peeking over the page,
which is inherently high-contrast on the light deck bar. Drawn at 4x
supersampling, downscaled with LANCZOS. Stroked rings are drawn as
outer+inner ellipses because PIL strokes inward while SVG/GDI+ center
them on the path.

Usage: python scripts/generate-sidebar-icon.py [--out extension/icon.png] [--size 32]
"""

import argparse
import os

from PIL import Image, ImageDraw

S = 4                            # supersample factor
INK = (46, 58, 70, 255)          # badge + details (#2e3a46)
CREAM = (250, 247, 240, 255)     # glyph (#faf7f0)

# favicon.svg geometry lives on a 64x64 grid; factor maps it to the canvas.
GRID = 64


def render(size: int) -> Image.Image:
    n = size * S
    f = n / GRID
    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    def box(x0, y0, x1, y1):
        return [x0 * f, y0 * f, x1 * f, y1 * f]

    def ellipse(cx, cy, rx, ry, **kw):
        d.ellipse(box(cx - rx, cy - ry, cx + rx, cy + ry), **kw)

    def rrect(x0, y0, x1, y1, r, **kw):
        d.rounded_rectangle(box(x0, y0, x1, y1), radius=r * f, **kw)

    # Badge (full-bleed rounded square).
    rrect(0, 0, GRID, GRID, 14, fill=INK)

    # Ears + head.
    ellipse(12.5, 30, 6, 6, fill=CREAM)
    ellipse(51.5, 30, 6, 6, fill=CREAM)
    ellipse(32, 26, 17, 15, fill=CREAM)

    # Glasses: rings as outer+inner ellipses (centered stroke), plus bridge.
    for cx in (24, 40):
        ellipse(cx, 24, 6.4 + 2.3, 6.4 + 2.3, fill=INK)
        ellipse(cx, 24, 6.4 - 2.3, 6.4 - 2.3, fill=CREAM)
    d.rectangle(box(30.4, 24 - 2.3, 33.6, 24 + 2.3), fill=INK)

    # Page over the mouth: dog-ear + one text line.
    rrect(16, 33, 48, 45, 2, fill=CREAM, outline=INK, width=max(1, round(2.4 * f)))
    d.polygon([(44 * f, 33 * f), (48 * f, 33 * f), (48 * f, 37 * f)], fill=INK)
    rrect(21, 37, 37, 39.6, 1.3, fill=INK)

    # Roller with end caps.
    rrect(8, 43, 56, 49, 3, fill=CREAM)
    rrect(7, 41, 11, 51, 2, fill=CREAM)
    rrect(53, 41, 57, 51, 2, fill=CREAM)

    # Keyboard + three keys.
    rrect(12, 51, 52, 60, 3, fill=CREAM)
    for cx in (22, 32, 42):
        ellipse(cx, 55.5, 2, 2, fill=INK)

    return img.resize((size, size), Image.LANCZOS)


def main() -> int:
    here = os.path.dirname(os.path.abspath(__file__))
    repo = os.path.dirname(here)
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default=os.path.join(repo, "extension", "icon.png"),
                    help="output PNG path (default: <repo>/extension/icon.png)")
    ap.add_argument("--size", type=int, default=32,
                    help="icon edge in px (default: 32, the deck-bar native size)")
    args = ap.parse_args()

    img = render(args.size)
    img.save(args.out)
    print(f"wrote {args.out} ({img.size[0]}x{img.size[1]}, {os.path.getsize(args.out)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
