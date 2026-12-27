#!/usr/bin/env python3
"""Generate the Escribidore logo variants from one master artwork.

Concept: ape with glasses peeking over the page he is writing on, behind a
typewriter (roller with fallen-T end caps, carriage lever, trapezoid keyboard).

Two ink colors drive everything:
  A = badge background + details drawn on top of the glyph
  B = glyph (head, ears, page, roller, keyboard, lever)
The whole glyph sits in a translate(0,-12) group for vertical balance.
Run: python3 generate.py   (from this directory)
"""
import pathlib

D = pathlib.Path(__file__).parent

# Master artwork, with @A@ / @B@ placeholders.
ART = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-label="Escribidore">
  <!-- Badge -->
  <rect x="0" y="0" width="256" height="256" rx="56" fill="@A@"/>
  <g transform="translate(0,-12)">
    <!-- Ears -->
    <circle cx="62" cy="126" r="18" fill="@B@"/>
    <circle cx="194" cy="126" r="18" fill="@B@"/>
    <circle cx="62" cy="126" r="7.5" fill="@A@"/>
    <circle cx="194" cy="126" r="7.5" fill="@A@"/>

    <!-- Head -->
    <path d="M128 66 C 158 66 184 88 184 118 C 184 146 160 166 128 166 C 96 166 72 146 72 118 C 72 88 98 66 128 66 Z" fill="@B@"/>

    <!-- Glasses: rings + bridge -->
    <g stroke="@A@" stroke-width="8.5" fill="none">
      <circle cx="100" cy="106" r="19"/>
      <circle cx="156" cy="106" r="19"/>
      <path d="M119 106 L137 106"/>
    </g>
    <!-- Eyes, looking down at the page -->
    <circle cx="102" cy="112" r="5" fill="@A@"/>
    <circle cx="154" cy="112" r="5" fill="@A@"/>

    <!-- Nostrils -->
    <circle cx="121" cy="138" r="3.5" fill="@A@"/>
    <circle cx="135" cy="138" r="3.5" fill="@A@"/>

    <!-- Page in front of the mouth: dog-ear + two text lines -->
    <rect x="72" y="146" width="112" height="40" rx="6" fill="@B@" stroke="@A@" stroke-width="5"/>
    <path d="M170 146 L184 146 L184 160 Z" fill="@A@"/>
    <rect x="86" y="158" width="60" height="6" rx="3" fill="@A@"/>
    <rect x="86" y="170" width="42" height="6" rx="3" fill="@A@"/>

    <!-- Roller bar with fallen-T end caps -->
    <rect x="40" y="178" width="176" height="14" rx="7" fill="@B@"/>
    <rect x="39" y="172" width="10" height="26" rx="5" fill="@B@"/>
    <rect x="207" y="172" width="10" height="26" rx="5" fill="@B@"/>

    <!-- Carriage return lever (fallen T) -->
    <path d="M46 186 L30 166" stroke="@B@" stroke-width="7" stroke-linecap="round"/>
    <circle cx="27" cy="161" r="6.5" fill="@B@"/>

    <!-- Keyboard: trapezoid, corners rounded via round-join stroke -->
    <path d="M77 201 L179 201 L195 227 L61 227 Z" fill="@B@" stroke="@B@" stroke-width="10" stroke-linejoin="round"/>
    <g fill="@A@">
      <circle cx="88" cy="207" r="5"/>
      <circle cx="110" cy="207" r="5"/>
      <circle cx="132" cy="207" r="5"/>
      <circle cx="154" cy="207" r="5"/>
      <circle cx="176" cy="207" r="5"/>
      <circle cx="99" cy="219" r="5"/>
      <circle cx="121" cy="219" r="5"/>
      <circle cx="143" cy="219" r="5"/>
      <circle cx="165" cy="219" r="5"/>
    </g>
    <rect x="110" y="226" width="36" height="5" rx="2.5" fill="@A@"/>
  </g>
</svg>
"""


def art(a: str, b: str) -> str:
    return ART.replace("@A@", a).replace("@B@", b)


COLORWAYS = {
    "ink":    ("#2e3a46", "#faf7f0"),  # default: slate ink + paper cream
    "sepia":  ("#4b3a2f", "#faf7f0"),  # warm writer's sepia
    "forest": ("#2f4a3c", "#faf7f0"),  # deep green
    "spark":  ("#d94f2b", "#fdf6ec"),  # existing accent red
    "paper":  ("#f4ead8", "#2e3a46"),  # inverse: cream badge, ink glyph
}

# 1) Static colorways -------------------------------------------------------
(D / "colorways").mkdir(exist_ok=True)
for name, (a, b) in COLORWAYS.items():
    (D / "colorways" / f"escribidore-logo-{name}.svg").write_text(art(a, b))
(D / "escribidore-logo.svg").write_text(art(*COLORWAYS["ink"]))

# 2) Auto variant: inverts badge/glyph under prefers-color-scheme: dark -----
#    .fa/.sa = badge ink (fill/stroke), .fb/.sb = glyph cream.
AUTO = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-label="Escribidore">
  <style>
    .fa { fill: #2e3a46; } .sa { stroke: #2e3a46; }
    .fb { fill: #faf7f0; } .sb { stroke: #faf7f0; }
    @media (prefers-color-scheme: dark) {
      .fa { fill: #f4ead8; } .sa { stroke: #f4ead8; }
      .fb { fill: #2e3a46; } .sb { stroke: #2e3a46; }
    }
  </style>
  <rect class="fa" x="0" y="0" width="256" height="256" rx="56"/>
  <g transform="translate(0,-12)">
    <circle class="fb" cx="62" cy="126" r="18"/>
    <circle class="fb" cx="194" cy="126" r="18"/>
    <circle class="fa" cx="62" cy="126" r="7.5"/>
    <circle class="fa" cx="194" cy="126" r="7.5"/>
    <path class="fb" d="M128 66 C 158 66 184 88 184 118 C 184 146 160 166 128 166 C 96 166 72 146 72 118 C 72 88 98 66 128 66 Z"/>
    <g class="sa" stroke-width="8.5" fill="none">
      <circle cx="100" cy="106" r="19"/>
      <circle cx="156" cy="106" r="19"/>
      <path d="M119 106 L137 106"/>
    </g>
    <circle class="fa" cx="102" cy="112" r="5"/>
    <circle class="fa" cx="154" cy="112" r="5"/>
    <circle class="fa" cx="121" cy="138" r="3.5"/>
    <circle class="fa" cx="135" cy="138" r="3.5"/>
    <rect class="fb sa" x="72" y="146" width="112" height="40" rx="6" stroke-width="5"/>
    <path class="fa" d="M170 146 L184 146 L184 160 Z"/>
    <rect class="fa" x="86" y="158" width="60" height="6" rx="3"/>
    <rect class="fa" x="86" y="170" width="42" height="6" rx="3"/>
    <rect class="fb" x="40" y="178" width="176" height="14" rx="7"/>
    <rect class="fb" x="39" y="172" width="10" height="26" rx="5"/>
    <rect class="fb" x="207" y="172" width="10" height="26" rx="5"/>
    <path class="sb" d="M46 186 L30 166" stroke-width="7" fill="none" stroke-linecap="round"/>
    <circle class="fb" cx="27" cy="161" r="6.5"/>
    <path class="fb sb" d="M77 201 L179 201 L195 227 L61 227 Z" stroke-width="10" stroke-linejoin="round"/>
    <g class="fa">
      <circle cx="88" cy="207" r="5"/>
      <circle cx="110" cy="207" r="5"/>
      <circle cx="132" cy="207" r="5"/>
      <circle cx="154" cy="207" r="5"/>
      <circle cx="176" cy="207" r="5"/>
      <circle cx="99" cy="219" r="5"/>
      <circle cx="121" cy="219" r="5"/>
      <circle cx="143" cy="219" r="5"/>
      <circle cx="165" cy="219" r="5"/>
    </g>
    <rect class="fa" x="110" y="226" width="36" height="5" rx="2.5"/>
  </g>
</svg>
"""
(D / "escribidore-logo-auto.svg").write_text(AUTO)

# 3) Monochrome knockout mark: one currentColor rect through a mask, -------
#    so it works on any background when inlined in HTML.
MARK = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-label="Escribidore">
  <defs>
    <mask id="escribidore-cut" maskUnits="userSpaceOnUse" x="0" y="0" width="256" height="256">
      <rect x="0" y="0" width="256" height="256" fill="black"/>
      <g transform="translate(0,-12)">
        <!-- keep: glyph shapes in white -->
        <g fill="white">
          <circle cx="62" cy="126" r="18"/>
          <circle cx="194" cy="126" r="18"/>
          <path d="M128 66 C 158 66 184 88 184 118 C 184 146 160 166 128 166 C 96 166 72 146 72 118 C 72 88 98 66 128 66 Z"/>
          <rect x="72" y="146" width="112" height="40" rx="6"/>
          <rect x="40" y="178" width="176" height="14" rx="7"/>
          <rect x="39" y="172" width="10" height="26" rx="5"/>
          <rect x="207" y="172" width="10" height="26" rx="5"/>
          <circle cx="27" cy="161" r="6.5"/>
          <path d="M77 201 L179 201 L195 227 L61 227 Z" stroke="white" stroke-width="10" stroke-linejoin="round"/>
        </g>
        <path d="M46 186 L30 166" stroke="white" stroke-width="7" stroke-linecap="round"/>
        <!-- cut: details in black -->
        <g fill="black">
          <circle cx="62" cy="126" r="7.5"/>
          <circle cx="194" cy="126" r="7.5"/>
          <circle cx="102" cy="112" r="5"/>
          <circle cx="154" cy="112" r="5"/>
          <circle cx="121" cy="138" r="3.5"/>
          <circle cx="135" cy="138" r="3.5"/>
          <path d="M170 146 L184 146 L184 160 Z"/>
          <rect x="86" y="158" width="60" height="6" rx="3"/>
          <rect x="86" y="170" width="42" height="6" rx="3"/>
          <circle cx="88" cy="207" r="5"/>
          <circle cx="110" cy="207" r="5"/>
          <circle cx="132" cy="207" r="5"/>
          <circle cx="154" cy="207" r="5"/>
          <circle cx="176" cy="207" r="5"/>
          <circle cx="99" cy="219" r="5"/>
          <circle cx="121" cy="219" r="5"/>
          <circle cx="143" cy="219" r="5"/>
          <circle cx="165" cy="219" r="5"/>
          <rect x="110" y="226" width="36" height="5" rx="2.5"/>
        </g>
        <g stroke="black" fill="none">
          <circle cx="100" cy="106" r="19" stroke-width="8.5"/>
          <circle cx="156" cy="106" r="19" stroke-width="8.5"/>
          <path d="M119 106 L137 106" stroke-width="8.5"/>
          <!-- page outline, only where visible (bottom hides behind roller) -->
          <path d="M72 178 V152 Q72 146 78 146 H178 Q184 146 184 152 V178" stroke-width="5"/>
        </g>
      </g>
    </mask>
  </defs>
  <rect x="0" y="0" width="256" height="256" fill="currentColor" mask="url(#escribidore-cut)"/>
</svg>
"""
(D / "escribidore-mark.svg").write_text(MARK)

# 4) Simplified favicon, drawn on a 64px grid for 16px legibility ----------
FAVICON = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Escribidore">
  <rect x="0" y="0" width="64" height="64" rx="14" fill="#2e3a46"/>
  <!-- Ears -->
  <circle cx="12.5" cy="30" r="6" fill="#faf7f0"/>
  <circle cx="51.5" cy="30" r="6" fill="#faf7f0"/>
  <!-- Head -->
  <ellipse cx="32" cy="26" rx="17" ry="15" fill="#faf7f0"/>
  <!-- Glasses -->
  <g stroke="#2e3a46" stroke-width="4.6" fill="none">
    <circle cx="24" cy="24" r="6.4"/>
    <circle cx="40" cy="24" r="6.4"/>
    <path d="M30.4 24 L33.6 24"/>
  </g>
  <!-- Page over the mouth, wider than the face, dog-ear + one text line -->
  <rect x="16" y="33" width="32" height="12" rx="2" fill="#faf7f0" stroke="#2e3a46" stroke-width="2.4"/>
  <path d="M44 33 L48 33 L48 37 Z" fill="#2e3a46"/>
  <rect x="21" y="37" width="16" height="2.6" rx="1.3" fill="#2e3a46"/>
  <!-- Roller with end caps -->
  <rect x="8" y="43" width="48" height="6" rx="3" fill="#faf7f0"/>
  <rect x="7" y="41" width="4" height="10" rx="2" fill="#faf7f0"/>
  <rect x="53" y="41" width="4" height="10" rx="2" fill="#faf7f0"/>
  <!-- Keyboard -->
  <rect x="12" y="51" width="40" height="9" rx="3" fill="#faf7f0"/>
  <g fill="#2e3a46">
    <circle cx="22" cy="55.5" r="2"/>
    <circle cx="32" cy="55.5" r="2"/>
    <circle cx="42" cy="55.5" r="2"/>
  </g>
</svg>
"""
(D / "favicon.svg").write_text(FAVICON)

print("generated:",
      "escribidore-logo.svg,",
      "escribidore-logo-auto.svg,",
      "escribidore-mark.svg,",
      "favicon.svg,",
      f"{len(COLORWAYS)} colorways")
