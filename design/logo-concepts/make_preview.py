#!/usr/bin/env python3
"""Build preview.html from the generated SVGs. Run after generate.py."""
import pathlib

D = pathlib.Path(__file__).parent

mark = (D / "escribidore-mark.svg").read_text()
auto = (D / "escribidore-logo-auto.svg").read_text()

# Forced-dark copy of the auto variant, for side-by-side demonstration.
(D / "preview-auto-dark.svg").write_text(
    auto.replace("@media (prefers-color-scheme: dark)", "@media all"))


def inline_mark(mask_id: str, color: str, size: int) -> str:
    svg = mark.replace('id="escribidore-cut"', f'id="{mask_id}"')
    svg = svg.replace('url(#escribidore-cut)', f'url(#{mask_id})')
    # Resize ONLY the root <svg> tag — the mask element carries the same
    # width/height attributes and must keep its 256x256 userSpace region.
    root = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" '
            'width="256" height="256" role="img" aria-label="Escribidore">')
    sized = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" '
             f'width="{size}" height="{size}" style="color:{color}" '
             f'role="img" aria-label="Escribidore">')
    assert root in svg, "root svg tag not found — mark artwork changed?"
    return svg.replace(root, sized)


COLORWAYS = [
    ("ink", "Ink (default)", "#2e3a46", "#faf7f0"),
    ("sepia", "Sepia", "#4b3a2f", "#faf7f0"),
    ("forest", "Forest", "#2f4a3c", "#faf7f0"),
    ("spark", "Spark", "#d94f2b", "#fdf6ec"),
    ("paper", "Paper (inverse)", "#f4ead8", "#2e3a46"),
]

colorway_cards = "\n".join(
    f'''      <figure class="cw">
        <img src="colorways/escribidore-logo-{key}.svg" width="120" height="120" alt="{label}">
        <figcaption>{label}<br><code>{a} / {b}</code></figcaption>
      </figure>''' for key, label, a, b in COLORWAYS)


def ladder(src: str, sizes=(128, 64, 32, 16)) -> str:
    return "".join(
        f'<img src="{src}" width="{s}" height="{s}" alt="{src} at {s}px">'
        for s in sizes)


HTML = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Escribidore — logo concepts</title>
<link rel="icon" type="image/svg+xml" href="favicon.svg">
<style>
  :root {{ --ink:#2e3a46; --cream:#faf7f0; --page:#f3f1ec; --card:#ffffff;
          --dark:#17181c; --darkcard:#23252b; --line:#ddd8ce; --muted:#6b6f76; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; padding:32px 24px 64px; background:var(--page); color:var(--ink);
         font:15px/1.5 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; }}
  main {{ max-width:960px; margin:0 auto; }}
  h1 {{ font-size:26px; margin:0 0 4px; }}
  h2 {{ font-size:18px; margin:36px 0 4px; }}
  p.sub {{ margin:0 0 16px; color:var(--muted); }}
  .row {{ display:flex; gap:16px; flex-wrap:wrap; align-items:stretch; }}
  .card {{ background:var(--card); border:1px solid var(--line); border-radius:14px;
          padding:24px; display:flex; flex-direction:column; align-items:center;
          justify-content:center; gap:12px; flex:1; min-width:220px; }}
  .card.dark {{ background:var(--dark); border-color:var(--dark); color:var(--cream); }}
  .card .cap {{ font-size:12.5px; color:var(--muted); text-align:center; }}
  .card.dark .cap {{ color:#9aa0a8; }}
  code {{ font-size:12px; background:rgba(127,127,127,.12); padding:1px 5px; border-radius:5px; }}
  .ladder {{ display:flex; align-items:flex-end; gap:20px; padding:18px 22px; }}
  .ladder img {{ display:block; }}
  figure.cw {{ margin:0; text-align:center; }}
  figure.cw figcaption {{ font-size:12.5px; color:var(--muted); margin-top:8px; line-height:1.7; }}
  .tabbar {{ display:flex; gap:6px; padding:10px 12px 0; border-radius:12px 12px 0 0; align-items:flex-end; }}
  .tabbar.light {{ background:#dcd8d0; }}
  .tabbar.dark {{ background:#101114; }}
  .tab {{ display:flex; align-items:center; gap:8px; padding:8px 14px; font-size:13px;
         border-radius:10px 10px 0 0; }}
  .tabbar.light .tab {{ background:#fbfaf7; color:#3c4046; }}
  .tabbar.dark .tab {{ background:#2b2d33; color:#e8e6e1; }}
  .tab img {{ display:block; }}
  .tab .x {{ opacity:.45; margin-left:6px; }}
  .pagebody {{ height:34px; border-radius:0 0 12px 12px; }}
  .pagebody.light {{ background:#fbfaf7; }}
  .pagebody.dark {{ background:#2b2d33; }}
  .panelbar {{ display:flex; align-items:center; gap:10px; background:var(--darkcard);
              color:var(--cream); padding:12px 18px; border-radius:12px; font-size:15px; }}
  .panelbar .app {{ color:#9aa0a8; }}
  ul.files {{ columns:2; font-size:13px; color:var(--muted); }}
  ul.files code {{ color:var(--ink); }}
</style>
</head>
<body>
<main>
  <h1>Escribidore — logo concepts</h1>
  <p class="sub">Ape with glasses peeking over the page he is writing on, behind a typewriter (roller with fallen-T end caps, carriage lever, trapezoid keyboard). Badge carries its own background, so it works on light and dark; a simplified cut handles favicon sizes. Nothing is wired into the app yet.</p>

  <h2>1 · Master badge</h2>
  <p class="sub"><code>escribidore-logo.svg</code> — ink #2e3a46 on paper cream #faf7f0.</p>
  <div class="row">
    <div class="card"><img src="escribidore-logo.svg" width="220" height="220" alt="Master badge on light"><span class="cap">on light</span></div>
    <div class="card dark"><img src="escribidore-logo.svg" width="220" height="220" alt="Master badge on dark"><span class="cap">on dark</span></div>
  </div>

  <h2>2 · Auto theme variant</h2>
  <p class="sub"><code>escribidore-logo-auto.svg</code> — inverts badge/glyph under <code>prefers-color-scheme: dark</code>. Right card is a forced-dark copy for demonstration.</p>
  <div class="row">
    <div class="card"><img src="escribidore-logo-auto.svg" width="200" height="200" alt="Auto variant, light state"><span class="cap">light state</span></div>
    <div class="card dark"><img src="preview-auto-dark.svg" width="200" height="200" alt="Auto variant, dark state"><span class="cap">dark state (cream badge, ink glyph)</span></div>
  </div>

  <h2>3 · Size ladder — master badge</h2>
  <p class="sub">Actual sizes. The master holds to ~72px (the panel's empty-state size); below that, use the simplified favicon.</p>
  <div class="row">
    <div class="card"><div class="ladder">{ladder("escribidore-logo.svg")}</div><span class="cap">128 · 64 · 32 · 16 on light</span></div>
    <div class="card dark"><div class="ladder">{ladder("escribidore-logo.svg")}</div><span class="cap">128 · 64 · 32 · 16 on dark</span></div>
  </div>

  <h2>4 · Simplified favicon</h2>
  <p class="sub"><code>favicon.svg</code> — redrawn on a 64px grid: bigger head, thicker glasses, three chunky keys.</p>
  <div class="row">
    <div class="card"><div class="ladder">{ladder("favicon.svg", (64, 32, 16))}</div><span class="cap">64 · 32 · 16 on light</span></div>
    <div class="card dark"><div class="ladder">{ladder("favicon.svg", (64, 32, 16))}</div><span class="cap">64 · 32 · 16 on dark</span></div>
  </div>
  <div class="row" style="margin-top:16px">
    <div class="card" style="align-items:stretch">
      <div class="tabbar light"><div class="tab"><img src="favicon.svg" width="16" height="16" alt="">Escribidore — LyX<span class="x">✕</span></div></div>
      <div class="pagebody light"></div>
      <span class="cap">browser tab, light</span>
    </div>
    <div class="card dark" style="align-items:stretch">
      <div class="tabbar dark"><div class="tab"><img src="favicon.svg" width="16" height="16" alt="">Escribidore — LyX<span class="x">✕</span></div></div>
      <div class="pagebody dark"></div>
      <span class="cap">browser tab, dark</span>
    </div>
  </div>

  <h2>5 · Colorways</h2>
  <p class="sub">Same artwork, two inks swapped. Generated by <code>generate.py</code>.</p>
  <div class="row">
{colorway_cards}
  </div>

  <h2>6 · Monochrome mark (currentColor)</h2>
  <p class="sub"><code>escribidore-mark.svg</code> — no badge; details are true cutouts via an SVG mask, so it inherits <code>currentColor</code> and works on any background. Must be <em>inlined</em> in HTML to inherit color.</p>
  <div class="row">
    <div class="card">{inline_mark("cut-light", "#2e3a46", 110)}<span class="cap">ink on light</span></div>
    <div class="card dark">{inline_mark("cut-dark", "#faf7f0", 110)}<span class="cap">cream on dark</span></div>
  </div>
  <div class="row" style="margin-top:16px">
    <div class="card dark" style="align-items:stretch">
      <div class="panelbar">{inline_mark("cut-bar", "#faf7f0", 26)}<strong>Escribidore</strong><span class="app">— LyX</span></div>
      <span class="cap">in-app panel header mock</span>
    </div>
  </div>

  <h2>Files</h2>
  <ul class="files">
    <li><code>escribidore-logo.svg</code> — master badge (ink)</li>
    <li><code>escribidore-logo-auto.svg</code> — theme-inverting badge</li>
    <li><code>escribidore-mark.svg</code> — monochrome currentColor mark</li>
    <li><code>favicon.svg</code> — simplified small-size badge</li>
    <li><code>colorways/*.svg</code> — five two-ink variants</li>
    <li><code>exports/</code> — PNG renders (512/256/32/16)</li>
    <li><code>generate.py</code> — regenerates all of the above</li>
    <li><code>make_preview.py</code> — regenerates this page</li>
  </ul>
</main>
</body>
</html>
"""

(D / "preview.html").write_text(HTML)
print("wrote preview.html")
