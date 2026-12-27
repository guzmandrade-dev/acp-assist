#!/usr/bin/env python3
"""Wire the new Escribidore mark into the repo's logo slots.

Replaces the per-app public/logo.svg files with the master badge, adds the
simplified favicon.svg to each app's public/ dir, and swaps the docs
landing-page logos. Run from design/logo-concepts/ after generate.py.
"""
import pathlib
import re

D = pathlib.Path(__file__).parent
REPO = D.parent.parent

master = (D / "escribidore-logo.svg").read_text()
favicon = (D / "favicon.svg").read_text()

APPS = {
    "acp-assist": "Escribidore logo",
    "lyx": "Escribidore — LyX logo",
    "libreoffice": "Escribidore — LibreOffice logo",
    "onlyoffice": "Escribidore — ONLYOFFICE logo",
}


def with_label(svg: str, label: str) -> str:
    return re.sub(r'aria-label="[^"]*"', f'aria-label="{label}"', svg, count=1)


for app, label in APPS.items():
    pub = REPO / "apps" / app / "public"
    (pub / "logo.svg").write_text(with_label(master, label))
    (pub / "favicon.svg").write_text(with_label(favicon, "Escribidore"))
    print("wrote", pub / "logo.svg", "+ favicon.svg")

# Docs landing page shows the app logos at 40px -> simplified artwork.
for app in ("lyx", "libreoffice", "onlyoffice"):
    name = {"lyx": "LyX", "libreoffice": "LibreOffice",
            "onlyoffice": "ONLYOFFICE"}[app]
    p = REPO / "docs" / f"logo-{app}.svg"
    p.write_text(with_label(favicon, f"Escribidore — {name} logo"))
    print("wrote", p)
