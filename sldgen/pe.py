"""PE drawing: A3 "MODULE LAYOUT PLAN (RETROFITTED)" sheet for the mounting structure.

One sheet per job. Left half: the PV module layout (roof outlines, modules, rails, hooks).
Right half: hook detail, section A-A, section B-B and the legend, which depend only on the
roof type ("tile" or "metal_deck"). Right column: notes and the Eternalgy title block.

Nothing here ever refuses to draw. Anything wrong with the input is collected in
`problems`, printed in red on the sheet and returned to the caller; the sheet is still made.

Layout units: 1 unit = the module's short side. A portrait module is 1 wide and
`aspect` tall, a landscape module is `aspect` wide and 1 tall. y grows downwards.
"""

import base64
import math
from pathlib import Path
from xml.sax.saxutils import escape

from .project import ROOT, load_library
from .render import CHAR_W, FONT, RED, f, wrap

W, H = 420, 297
DEFAULT_ASPECT = 2.01  # CAD symbol proportions only, when the library gives no dimensions
HOOK_INSET = 0.264     # graphical offsets along the long edge in the two CAD samples
FAR_INSET = 0.185
LOGO = ROOT / "app" / "assets" / "eternalgy-logo-white.png"

ROOF_ALIASES = {"tile": "tile", "roof_tile": "tile", "tiles": "tile", "clay": "tile", "concrete_tile": "tile",
                "metal_deck": "metal_deck", "metal": "metal_deck", "metaldeck": "metal_deck", "deck": "metal_deck",
                "klip-lok": "metal_deck", "kliplok": "metal_deck", "metal deck": "metal_deck"}

CONFIRM = ["We hereby confirmed that the design of the solar mounting structure for the project is design in",
           "accordance with the following :",
           "1.) Malaysian Uniform Building By - Laws 1984, where relevant;",
           "2.) Wind velocity of 33 m/s, in compliance with 25 years cycle;",
           "3.) That the material shall be free from corrosion."]

CSS = f"""
.l{{stroke:#000;stroke-width:.25;fill:none;stroke-linejoin:round;stroke-linecap:round}}
.t{{stroke:#000;stroke-width:.15;fill:none;stroke-linejoin:round;stroke-linecap:round}}
.k{{stroke:#000;stroke-width:.5;fill:none}}
.w{{stroke:#000;stroke-width:.25;fill:#fff}}
.g{{stroke:#000;stroke-width:.2;fill:#d9d9d9}}
text{{font-family:{FONT};fill:#000}}
"""


def num(v, default=0.0):
    try:
        x = float(v)
        return x if math.isfinite(x) else default
    except (TypeError, ValueError):
        return default


class Svg:
    def __init__(self):
        self.parts = []

    def add(self, s):
        self.parts.append(s)

    def line(self, x1, y1, x2, y2, cls="l"):
        self.add(f'<line x1="{x1:.2f}" y1="{y1:.2f}" x2="{x2:.2f}" y2="{y2:.2f}" class="{cls}"/>')

    def poly(self, pts, cls="l", closed=True):
        tag = "polygon" if closed else "polyline"
        self.add(f'<{tag} points="{" ".join(f"{x:.2f},{y:.2f}" for x, y in pts)}" class="{cls}"/>')

    def rect(self, x, y, w, h, cls="l"):
        self.add(f'<rect x="{x:.2f}" y="{y:.2f}" width="{w:.2f}" height="{h:.2f}" class="{cls}"/>')

    def circle(self, cx, cy, r, cls="l"):
        self.add(f'<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r:.2f}" class="{cls}"/>')

    def path(self, d, cls="l"):
        self.add(f'<path d="{d}" class="{cls}"/>')

    def text(self, x, y, s, size=1.8, anchor="start", bold=False, fill=None, max_w=None, under=False, rotate=None):
        s = str(s)
        if max_w and len(s) * size * CHAR_W > max_w:
            size = max_w / (len(s) * CHAR_W)
        a = f'x="{x:.2f}" y="{y:.2f}" font-size="{size:.2f}"'
        if anchor != "start":
            a += f' text-anchor="{anchor}"'
        if bold:
            a += ' font-weight="bold"'
        if fill:
            a += f' fill="{fill}"'
        if under:
            a += ' text-decoration="underline"'
        if rotate is not None:
            a += f' transform="rotate({rotate:.2f} {x:.2f} {y:.2f})"'
        self.add(f"<text {a}>{escape(s)}</text>")

    def svg(self):
        return (f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
                f'width="{W}mm" height="{H}mm" viewBox="0 0 {W} {H}">\n<defs><style>{CSS}</style></defs>\n'
                f'<rect width="{W}" height="{H}" fill="#fff"/>\n' + "\n".join(self.parts) + "\n</svg>\n")


# --- input ---------------------------------------------------------------------------

def prepare_pe(raw):
    """Normalise a PE project dict. Never raises: problems are returned for labelling."""
    problems = []
    raw = raw if isinstance(raw, dict) else {}
    pr = raw.get("project") if isinstance(raw.get("project"), dict) else {}

    rt_in = str(raw.get("roof_type") or "").strip().lower()
    roof_type = ROOF_ALIASES.get(rt_in)
    if not roof_type:
        roof_type = "tile"
        problems.append(f"roof_type '{rt_in or '(blank)'}' unknown: drawn as roof tile. Use 'tile' or 'metal_deck'.")

    module = {}
    spec = raw.get("pv_module")
    if isinstance(spec, str) and spec.strip():
        try:
            module = dict(load_library("pv_module").get(spec.strip().lower()) or {})
        except Exception as e:  # unreadable library: keep going
            problems.append(f"Module library could not be read: {e}")
        if not module:
            problems.append(f"pv_module '{spec}' not in library/modules.json: give brand and wattage_wp inline.")
    elif isinstance(spec, dict):
        ref = spec.get("ref")
        if ref:
            try:
                module = dict(load_library("pv_module").get(str(ref).lower()) or {})
            except Exception:
                module = {}
        module.update({k: v for k, v in spec.items() if k != "ref"})
    else:
        problems.append("pv_module is missing: module brand and wattage left blank.")

    length, width = num(module.get("length_mm")), num(module.get("width_mm"))
    aspect = length / width if length > 0 and width > 0 else DEFAULT_ASPECT
    if not 1.2 <= aspect <= 3.0:
        problems.append(f"Module size {length} x {width} mm looks wrong: drawn at {DEFAULT_ASPECT}:1.")
        aspect = DEFAULT_ASPECT

    return {"project": pr, "roof_type": roof_type, "module": module, "aspect": aspect,
            "module_label": str(raw.get("module_label") or module.get("brand") or "").upper(),
            "expected_modules": raw.get("expected_modules"),
            "layout": raw.get("layout") if isinstance(raw.get("layout"), dict) else {},
            "problems": problems}


# --- layout geometry -------------------------------------------------------------------

def build_layout(pe):
    """Return outlines, modules and rails in layout units."""
    lay, aspect, problems = pe["layout"], pe["aspect"], pe["problems"]
    outlines, modules, rails = [], [], []

    for i, o in enumerate(lay.get("outlines") or [], 1):
        try:
            if isinstance(o, dict) and o.get("rect") is not None:
                x, y, w, h = (num(v) for v in o["rect"])
                outlines.append([(x, y), (x + w, y), (x + w, y + h), (x, y + h)])
            elif isinstance(o, dict) and o.get("points"):
                pts = [(num(p[0]), num(p[1])) for p in o["points"]]
                if len(pts) >= 2:
                    outlines.append(pts)
                else:
                    problems.append(f"outline {i} has fewer than 2 points: skipped.")
            else:
                problems.append(f"outline {i} needs 'rect' [x, y, w, h] or 'points': skipped.")
        except Exception as e:
            problems.append(f"outline {i} could not be read ({e}): skipped.")

    entries = [("array", i, a) for i, a in enumerate(lay.get("arrays") or [], 1)]
    # single modules, e.g. traced from a PV drawing: {"rect": [x, y, w, h]} (orientation from
    # the shape, drawn at standard size around the same centre) or {"at": [x, y], "orientation"}
    for i, m in enumerate(lay.get("modules") or [], 1):
        if isinstance(m, dict) and m.get("rect") is not None:
            try:
                x, y, w, h = (num(v) for v in m["rect"])
                orient = "portrait" if h >= w else "landscape"
                mw, mh = (1.0, aspect) if orient == "portrait" else (aspect, 1.0)
                m = {"at": [x + w / 2 - mw / 2, y + h / 2 - mh / 2], "orientation": orient, "hook_side": m.get("hook_side")}
            except Exception as e:
                problems.append(f"module {i} could not be read ({e}): skipped.")
                continue
        entries.append(("module", i, m))

    for kind, i, a in entries:
        try:
            if not isinstance(a, dict):
                raise ValueError("not an object")
            at = a.get("at") or [0, 0]
            x0, y0 = num(at[0]), num(at[1])
            rows, cols = max(0, int(num(a.get("rows"), 1))), max(0, int(num(a.get("cols"), 1)))
            orient = str(a.get("orientation") or "portrait").lower()
            if orient not in ("portrait", "landscape"):
                problems.append(f"{kind} {i}: orientation '{orient}' unknown, drawn portrait.")
                orient = "portrait"
            gap = num(a.get("gap"), 0.0)
            skip = {(int(num(s[0])), int(num(s[1]))) for s in (a.get("skip") or []) if isinstance(s, (list, tuple)) and len(s) >= 2}
            hook_end = {"start": False, "end": True}.get(str(a.get("hook_side")).lower())
            mw, mh = (1.0, aspect) if orient == "portrait" else (aspect, 1.0)
            for r in range(1, rows + 1):
                for c in range(1, cols + 1):
                    if (r, c) not in skip:
                        modules.append({"x": x0 + (c - 1) * (mw + gap), "y": y0 + (r - 1) * (mh + gap),
                                        "w": mw, "h": mh, "orient": orient, "hook_end": hook_end,
                                        "single": kind == "module"})
        except Exception as e:
            problems.append(f"{kind} {i} could not be read ({e}): skipped.")

    close_gaps([m for m in modules if m["single"]])
    rot = int(num(lay.get("rotate"), 0)) % 360
    orient_hooks(modules, pe["roof_type"], rot if rot in (90, 180, 270) else 0)
    rails = make_rails(modules)
    if not modules:
        problems.append("Layout has no modules: give layout.arrays or layout.modules.")
    return outlines, modules, rails


def close_gaps(modules, limit=0.3):
    """Join neighbouring panels edge to edge. Traced positions leave slivers (or small overlaps)
    between panels of one block; anything wider than `limit` is a real aisle and is kept."""
    # rows first (x), then columns (y); (position, size, cross position, cross size, shared part needed)
    for p, size, q, cross, share in (("x", "w", "y", "h", 0.5), ("y", "h", "x", "w", 0.25)):
        done = []
        for m in sorted(modules, key=lambda m: m[p]):
            edges = [n[p] + n[size] for n in done
                     if min(m[q] + m[cross], n[q] + n[cross]) - max(m[q], n[q]) > share * min(m[cross], n[cross])]
            near = [e for e in edges if abs(m[p] - e) < limit]
            if near:
                m[p] = max(near)
            done.append(m)


def orient_hooks(modules, roof_type, rot):
    """Select CAD symbol direction on the final sheet, preserving explicit overrides."""
    rows = []
    for m in modules:
        portrait = (m["orient"] == "portrait") != (rot in (90, 270))
        # Increasing local long axis may point up or left after rotation.
        reverse = rot in ((90, 180) if m["orient"] == "portrait" else (180, 270))
        end = m["hook_end"]
        if portrait and roof_type == "tile":
            top = (m["y"], m["x"], -m["y"] - m["h"], -m["x"] - m["w"])[rot // 90]
            rows.append((top, top + max(m["w"], m["h"]), m))
        m["hook_end"] = (not portrait and roof_type == "metal_deck") if end is None else end
        m["reverse"] = reverse
        m["auto_hook"] = end is None

    # In the tile reference the two banks face the aisle between them.
    bottom, widest, split = None, 0.2, None
    for top, end, _ in sorted(rows, key=lambda row: row[0]):
        if bottom is not None and top - bottom > widest:
            widest, split = top - bottom, (top + bottom) / 2
        bottom = max(end, bottom) if bottom is not None else end
    if split is not None:
        for _, end, m in rows:
            if m["auto_hook"]:
                m["hook_end"] = end < split


def make_rails(modules, over=0.2, gap_max=0.2):
    """Rails follow the CAD hook symbols. Modules of the same orientation
    that sit in one line with small gaps share continuous rails; a wider gap breaks the run."""
    rails = []
    for orient in ("portrait", "landscape"):
        port = orient == "portrait"
        ms = [m for m in modules if m["orient"] == orient]
        # a "line" = same row (portrait) or same column (landscape)
        key = (lambda m: m["y"]) if port else (lambda m: m["x"])
        along = (lambda m: m["x"]) if port else (lambda m: m["y"])
        size = (lambda m: m["w"]) if port else (lambda m: m["h"])
        lines = []
        for m in sorted(ms, key=key):
            if lines and abs(key(m) - key(lines[-1][0])) < 0.3:
                lines[-1].append(m)
            else:
                lines.append([m])
        for line in lines:
            line.sort(key=along)
            run = [line[0]]
            for m in line[1:] + [None]:
                if m is not None and along(m) - (along(run[-1]) + size(run[-1])) <= gap_max:
                    run.append(m)
                    continue
                a = along(run[0]) - over
                b = along(run[-1]) + size(run[-1]) + over
                base = sum(key(x) for x in run) / len(run)
                span = run[0]["h"] if port else run[0]["w"]
                sides = {m["hook_end"] != m["reverse"] for m in run}
                far = HOOK_INSET if len(sides) > 1 else FAR_INSET
                for fr in (HOOK_INSET if False in sides else far, 1 - (HOOK_INSET if True in sides else far)):
                    c = base + fr * span
                    rails.append(((a, c), (b, c)) if port else ((c, a), (c, b)))
                run = [m] if m is not None else []
    return rails


def draw_layout(s, pe, box):
    outlines, modules, rails = build_layout(pe)
    rot = int(num(pe["layout"].get("rotate"), 0)) % 360
    if rot not in (0, 90, 180, 270):
        pe["problems"].append(f"layout.rotate {rot} must be 0, 90, 180 or 270: drawn without rotation.")
        rot = 0

    def R(p):
        x, y = p
        return {0: (x, y), 90: (-y, x), 180: (-x, -y), 270: (y, -x)}[rot]   # 90 = clockwise on screen

    pts = [R(p) for o in outlines for p in o] + [R(p) for m in modules for p in
                                                 ((m["x"], m["y"]), (m["x"] + m["w"], m["y"] + m["h"]))]
    pts += [R(p) for r in rails for p in r]
    bx, by, bw, bh = box
    if not pts:
        s.text(bx + bw / 2, by + bh / 2, "LAYOUT NOT GIVEN", 5, "middle", True, RED)
        return len(modules)
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    w, h = max(max(xs) - min(xs), 1e-6), max(max(ys) - min(ys), 1e-6)
    # The metal-deck CAD viewport is slightly right and above centre.
    fill, cx, cy = (0.906, 0.5, 0.504) if pe["roof_type"] == "tile" else (0.787, 0.514, 0.485)
    k = min(bw * fill / w, bh * fill / h)
    ox = bx + bw * cx - (min(xs) + max(xs)) / 2 * k
    oy = by + bh * cy - (min(ys) + max(ys)) / 2 * k

    def T(p):
        x, y = R(p)
        return ox + x * k, oy + y * k

    for o in outlines:
        s.poly([T(p) for p in o], "l", closed=len(o) > 2)
    for m in modules:
        x, y, w_, h_ = m["x"], m["y"], m["w"], m["h"]
        s.poly([T(p) for p in ((x, y), (x + w_, y), (x + w_, y + h_), (x, y + h_))], "w")
    for a, b in rails:
        s.line(*T(a), *T(b), "l")
    r = 0.135 * k
    for m in modules:
        x, y = T((m["x"], m["y"]))
        u, v = T((m["x"] + m["w"], m["y"] + m["h"]))
        x0, x1 = sorted((x, u))
        y0, y1 = sorted((y, v))
        end = m["hook_end"]
        if y1 - y0 >= x1 - x0:
            ey, hy = (y1, y1 - HOOK_INSET * (y1 - y0)) if end else (y0, y0 + HOOK_INSET * (y1 - y0))
            hx = (x0 + x1) / 2
            s.poly([(x0, ey), (hx, hy), (x1, ey)], "l", closed=False)
        else:
            ex, hx = (x1, x1 - HOOK_INSET * (x1 - x0)) if end else (x0, x0 + HOOK_INSET * (x1 - x0))
            hy = (y0 + y1) / 2
            s.poly([(ex, y0), (hx, hy), (ex, y1)], "l", closed=False)
        s.circle(hx, hy, r, "l")
    return len(modules)


# --- fixed details ---------------------------------------------------------------------

def mounting_details(roof_type):
    """Original A3 CAD linework only, excluding the project layout and title block."""
    assets = {"tile": "pe_tile.svg", "metal_deck": "pe_metal_deck.svg"}
    return Path(__file__).with_name(assets[roof_type]).read_text(encoding="utf-8")


# --- title column ----------------------------------------------------------------------

def logo_data_uri():
    try:
        return "data:image/png;base64," + base64.b64encode(LOGO.read_bytes()).decode("ascii")
    except OSError:
        return None


def address_lines(addr, width):
    if isinstance(addr, list):
        return [str(a) for a in addr if str(a).strip()]
    addr = str(addr or "").strip()
    if not addr:
        return []
    if "\n" in addr:
        return [a.strip() for a in addr.splitlines() if a.strip()]
    out = []
    for part in [p.strip() for p in addr.split(",") if p.strip()]:
        piece = part + ","
        if out and len(out[-1] + " " + piece) * 1.7 * CHAR_W <= width:
            out[-1] += " " + piece
        else:
            out.extend(wrap(piece, width, 1.7))
    if out:
        out[-1] = out[-1].rstrip(",") + "."
    return out


def title_column(s, pe, n_modules, x, w):
    pr = pe["project"]
    xr = x + w
    tx = x + 1.5

    def label(y, t):
        s.text(tx, y, t, 1.0, bold=True)

    s.text(tx, 17, "THIS DRAWING IS COPYRIGHT PROTECTED", 1.25, bold=True)
    s.add(f'<g>')
    for i, t in enumerate(["CONTRACTORS MUST CHECK ALL DIMENSIONS ON", "SITE . ONLY FIGURED",
                           "DIMENSIONS ARE TO BE WORKED. DISCREPANCIES", "MUST BE REPORTED IMMEDIATELY TO",
                           "ARCHITECT/ENGINEER BEFORE PROCEEDING."]):
        s.text(tx, 22 + i * 2.2, t, 1.55, bold=True)
    s.add("</g>")
    s.line(x, 35, xr, 35, "l")
    for i, t in enumerate(["COPYING & DUPLICATING OF THESE DESIGN", "DRAWINGS ARE STRICTLY PROHIBITED WITHOUT THE",
                           "WRITTEN CONSENT FROM ETERNALGY SDN. BHD."]):
        s.text(tx, 41 + i * 2.2, t, 1.55, bold=True)
    s.line(x, 51, xr, 51, "l")

    # designer
    y0 = 108
    s.line(x, y0, xr, y0, "l")
    label(y0 + 2.2, "DESIGNER :")
    s.rect(x + 2, y0 + 4, w - 4, 10, "")
    s.add(f'<rect x="{x + 2:.2f}" y="{y0 + 4:.2f}" width="{w - 4:.2f}" height="10" fill="#1d1d1b"/>')
    uri = logo_data_uri()
    if uri:
        lw = w - 10
        s.add(f'<image x="{x + 5:.2f}" y="{y0 + 9 - lw * 85 / 640 / 2:.2f}" width="{lw:.2f}" '
              f'height="{lw * 85 / 640:.2f}" href="{uri}" xlink:href="{uri}"/>')
    else:
        s.text(x + w / 2, y0 + 10.5, "ETERNALGY", 3.2, "middle", True, "#fff")
    s.text(tx + 2, y0 + 18, "ETERNALGY SDN. BHD.", 1.9, bold=True)
    for i, t in enumerate(["21-01, Jln Mutiara Emas 10 /", "19, Tmn Mount Austin, 81100", "Johor Bahru."]):
        s.text(tx + 4, y0 + 21 + i * 1.6, t, 1.2, bold=True)

    # client
    y1 = 146
    s.line(x, y1, xr, y1, "l")
    label(y1 + 2.2, "CLIENT :")
    s.text(tx + 4, y1 + 8, pr.get("client_name", ""), 2.65, bold=True, max_w=w - 8)
    addr = address_lines(pr.get("address", ""), (w - 6) * 1.7 / 2.35)
    if len(addr) > 7:   # keep every word: squeeze the overflow onto the last line
        addr = addr[:6] + [" ".join(addr[6:])]
    for i, t in enumerate(addr):
        s.text(tx + 1, y1 + 15 + i * 3, t, 2.35, max_w=w - 4)

    # project title
    y2 = 182
    s.line(x, y2, xr, y2, "l")
    label(y2 + 2.2, "PROJECT TITLE :")
    kwp = n_modules * num(pe["module"].get("wattage_wp")) / 1000
    proj = pr.get("project_title") or (f"{f(round(kwp, 3), 3)}kWp Solar System" if kwp > 0 else "Solar System")
    s.text(x + w / 2, y2 + 19, proj, 3.4, "middle", max_w=w - 4)

    # drawing title
    y3 = 219
    s.line(x, y3, xr, y3, "l")
    label(y3 + 2.2, "DRAWING TITLE :")
    title = str(pr.get("title") or "MODULE LAYOUT PLAN (RETROFITTED)")
    for i, t in enumerate(wrap(title, w - 8, 3.4)[:3]):
        s.text(tx + 1, y3 + 11 + i * 4.3, t, 3.4, max_w=w - 8)

    # module used
    y4 = 243
    s.line(x, y4, xr, y4, "l")
    label(y4 + 2.2, "PV MODULE USED :")
    watt = f(num(pe["module"].get("wattage_wp"))) if num(pe["module"].get("wattage_wp")) else "?"
    s.text(x + w / 2, y4 + 11, f"{pe['module_label'] or 'PV'} / {n_modules}NOS /", 2.6, "middle", max_w=w - 4)
    s.text(x + w / 2, y4 + 14.5, f"{watt}Wp MODULE", 2.6, "middle")

    # data table
    y5 = 265
    s.line(x, y5, xr, y5, "l")
    rows = [("Drawn By", pr.get("drawn_by", "")), ("Approved By", pr.get("approved_by", "")),
            ("Date", pr.get("date", "")), ("Scale", pr.get("scale") or "NTS"),
            ("Revision", pr.get("revision", ""))]
    mid = x + 26
    for i, (k, v) in enumerate(rows):
        yy = y5 + 2.1 + i * 2.6
        s.text(tx, yy, f"{k} : {v}", 1.2, max_w=mid - tx - 3)
        s.line(x, y5 + (i + 1) * 2.6, mid, y5 + (i + 1) * 2.6, "t")
    s.line(mid, y5, mid, y5 + 13, "t")
    s.text(mid + 1, y5 + 7.3, f"Drawing No : {pr.get('drawing_no', '')}", 1.05, max_w=xr - mid - 2)
    s.line(x, y5 + 13, xr, y5 + 13, "t")
    s.line(mid, y5 + 2.6 * 2, xr, y5 + 2.6 * 2, "t")
    s.line(mid, y5 + 2.6 * 3, xr, y5 + 2.6 * 3, "t")
    rev = str(pr.get("revision", "")).strip()
    for i in range(8):
        bx = x + i * 3
        s.rect(bx, y5 + 13, 3, 5.85, "t")
        if i < len(rev):
            s.text(bx + 1.5, y5 + 16.7, rev[i], 1.6, "middle", True)


# --- sheet -----------------------------------------------------------------------------

def render_pe(pe):
    """Draw the sheet. Returns (svg, info). Never raises for bad input."""
    s = Svg()
    rt = pe["roof_type"]
    # A3 frame and layout window measured in mm on each CAD sheet.
    if rt == "tile":
        left, top, tx, right, bottom = 20.36, 13, 348.32, 400.60, 283.85
        box = (28.79, 32.47, 163.23, 196.60)
    else:
        left, top, tx, right, bottom = 19.90, 10.96, 350.48, 403.18, 283.97
        box = (29.29, 27.56, 164.55, 198.16)
    s.rect(left, top, right - left, bottom - top, "l")
    s.line(tx, top, tx, bottom, "l")
    s.rect(*box, "l")
    try:
        n = draw_layout(s, pe, box)
    except Exception as e:
        n = 0
        pe["problems"].append(f"Layout could not be drawn ({e}).")
    s.text(box[0] + box[2] / 2, box[1] + box[3] + 6.5, "PV MODULE LAYOUT", 4.5, "middle", True, under=True)
    for i, t in enumerate(CONFIRM):
        s.text(34, 256 + i * 3.3, t, 2.6, bold=True)

    exp = pe.get("expected_modules")
    if exp not in (None, "") and int(num(exp, -1)) != n:
        pe["problems"].append(f"Layout shows {n} modules but expected_modules is {exp}.")

    try:
        s.add(mounting_details(rt))
    except OSError as e:
        pe["problems"].append(f"Mounting details could not be loaded ({e}).")

    try:
        title_column(s, pe, n, tx, right - tx)
    except Exception as e:
        pe["problems"].append(f"Title block could not be completed ({e}).")

    if pe["problems"]:
        s.text(28, 246, "CHECK BEFORE ISSUE:", 1.6, bold=True, fill=RED)
        shown = pe["problems"][:3] if len(pe["problems"]) > 4 else pe["problems"]
        for i, t in enumerate(shown):
            s.text(28, 248.4 + i * 1.9, f"- {t}", 1.4, fill=RED, max_w=170)
        if len(pe["problems"]) > 4:
            s.text(28, 248.4 + 3 * 1.9, f"- and {len(pe['problems']) - 3} more (see the build output)",
                   1.4, fill=RED)

    kwp = n * num(pe["module"].get("wattage_wp")) / 1000
    return s.svg(), {"modules": n, "kwp": round(kwp, 3), "roof_type": rt, "problems": list(pe["problems"])}
