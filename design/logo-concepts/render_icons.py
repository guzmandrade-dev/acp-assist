#!/usr/bin/env python3
"""Render the committed Electron build icons from the SVG masters.

Small ICO entries come from the simplified favicon artwork (legible at
16-64px), large entries and the standalone PNGs from the master badge.
ICO format matches the existing committed files: PNG-compressed entries,
planes=1, bpp=32, dimension byte 0 for 256px.

Run from design/logo-concepts/ after generate.py.
"""
import pathlib
import struct
import subprocess

D = pathlib.Path(__file__).parent
REPO = D.parent.parent
MASTER = D / "escribidore-logo.svg"
FAVICON = D / "favicon.svg"
TMP = D / "iterations" / "icon-render"
TMP.mkdir(parents=True, exist_ok=True)


def render(src: pathlib.Path, size: int, out: pathlib.Path) -> bytes:
    subprocess.run(["rsvg-convert", "-w", str(size), "-h", str(size),
                    str(src), "-o", str(out)], check=True)
    return out.read_bytes()


def write_ico(path: pathlib.Path, entries: list[tuple[int, bytes]]) -> None:
    """entries: [(size, png_bytes), ...] — size 256 encoded as dim byte 0."""
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    directory = b""
    payloads = b""
    for size, png in entries:
        dim = 0 if size >= 256 else size
        directory += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32,
                                 len(png), offset)
        payloads += png
        offset += len(png)
    path.write_bytes(header + directory + payloads)


def build_app(app: str, ico_sizes: list[int]) -> None:
    build = REPO / "apps" / app / "build"
    build.mkdir(exist_ok=True)
    png512 = render(MASTER, 512, TMP / f"{app}-512.png")
    (build / "icon-512.png").write_bytes(png512)
    png256 = render(MASTER, 256, TMP / f"{app}-256.png")
    (build / "icon-256.png").write_bytes(png256)
    entries = []
    for s in ico_sizes:
        if s >= 128:
            png = render(MASTER, s, TMP / f"{app}-{s}.png")
        else:
            png = render(FAVICON, s, TMP / f"{app}-fav-{s}.png")
        entries.append((s, png))
    write_ico(build / "icon.ico", entries)
    print(f"{app}: icon-512.png, icon-256.png, icon.ico {ico_sizes}")


build_app("acp-assist", [16, 32, 48, 64, 256])
build_app("onlyoffice", [16, 24, 32, 48, 64, 128])
# LyX + LibreOffice: committed-icons pipeline (option 2, 2026-12-27) — the
# former generate-icon.ps1 scripts used these ICO entry sizes; keep them.
build_app("lyx", [16, 32, 48, 64, 256])
build_app("libreoffice", [16, 32, 48, 64, 256])

# ONLYOFFICE bridge plugin toolbar icons (config.json references these).
oo = REPO / "apps" / "onlyoffice" / "bridge-plugin" / "resources"
render(FAVICON, 40, oo / "icon.png")
render(FAVICON, 80, oo / "icon@2x.png")
print("onlyoffice bridge-plugin: icon.png (40), icon@2x.png (80)")
