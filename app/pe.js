// PE drawing (module layout plan) for an invoice: fetch the invoice's roof PV drawing,
// trace it with a vision model (Lingsuan, OpenAI Responses API) into module rectangles and
// roof outlines, write projects/PE-<invoice>.json and let `sldgen pe` draw it.
// Every function returns a result object; problems are reported, never thrown to the UI.

const fs = require('fs');
const path = require('path');

const str = (v) => (v == null ? '' : String(v).trim());
const numOr = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

const TRACE_PROMPT = `You trace a solar PV roof layout drawing (an aerial roof photo with solar module rectangles drawn on it, usually with white outlines around roof areas) into JSON for a CAD redraw.

Return ONLY this JSON object, all coordinates in image pixels (origin top-left, y down):
{
  "modules": [[x, y, w, h], ...],
  "footprint": [[x, y], ...],
  "obstructions": [[x, y, w, h], ...],
  "stated_module_count": <number shown in a "PV MODULES n/n" label, or null>,
  "roof_type": "tile" | "metal_deck" | "unknown",
  "notes": [string]
}

- "modules": EVERY solar module rectangle drawn on the roof, one entry each. For a tilted module give its axis-aligned bounding box.
- Draw a simplified flat 2D plan, looking straight down. "footprint" is ONE outside perimeter of the connected roof, including empty wings. Walk clockwise around the eaves, using only major corners, normally 4 to 12 vertices. Keep real steps and recesses. Straighten nearly horizontal/vertical edges. Do not repeat the first point. No crossing edges. If uncertain, return [] and explain in notes.
- Ignore interior roof planes, ridges, valleys, hip lines, pitch, perspective, seams, shadows, annotations, neighbouring buildings and the page border. Never draw 3D faces or diagonals across the roof.
- "obstructions": only clearly visible roof obstacles such as skylights, AC units and water heaters, one bounding rectangle each. Do not include unobstructed roof areas. Preserve the actual positions of all panels and obstacles.
- "roof_type": clay or concrete roof tiles = "tile"; corrugated metal sheet roof = "metal_deck".
- Count modules carefully, row by row. Do not count the dark info bar at the bottom, or existing panels / water heaters.
- Modules in the same row share the same y and h; modules in the same column share the same x and w.`;

// Pass 2: the same model checks its own pass-1 trace against the picture.
const CHECK_PROMPT = `${TRACE_PROMPT}

This is the SECOND PASS. You are given the image and the JSON from the first pass. Check it against the image and return the full corrected JSON in the same format:
- Count the modules in the image again, row by row. Add missed modules, remove extra or duplicated ones.
- Every rectangle must sit on its module. Modules that touch in the image share the exact same edge (x + w of one = x of the next). Keep the real aisles between separate blocks.
- The footprint is one roof perimeter with no crossing edges, and every module lies inside it.
- "notes": say what you corrected, or return [] if nothing needed correcting.`;

// Revision from an engineer's comment. The layout is edited in its own units, so
// nothing has to be converted back to picture pixels.
const REVISE_PROMPT = `You revise a solar PV module layout plan from an engineer's comment.

You get: the current layout as JSON, the comment, the roof PV picture it was traced from, and (when available) the drawing that was generated from the layout. The drawing is the layout turned clockwise by the stated angle: when the engineer says left, right, top or bottom, they mean the DRAWING, so turn that back into layout directions.

Return ONLY this JSON object, in the SAME units and axes as the current layout (1 unit = a panel's short side, x right, y down):
{
  "modules": [[x, y, w, h], ...],
  "footprint": [[x, y], ...],
  "obstructions": [[x, y, w, h], ...],
  "roof_type": "tile" | "metal_deck",
  "turn": 0 | 90 | 180 | 270,
  "notes": [string]
}

- Change ONLY what the comment asks. Copy everything else exactly, including every panel position.
- The comment overrides the pictures.
- Panels in one block share edges. Gaps under 0.3 are closed automatically, so an aisle or walkway must be at least 0.5.
- "footprint" is one roof perimeter, walked clockwise, with no crossing edges.
- "turn": extra clockwise turn of the whole drawing, only if the comment asks for it, otherwise 0.
- "notes": one short line per change made. Start a line with "Not done:" for anything the comment asks that this JSON cannot express (rails, hooks, section details, title block text), or that is unclear.`;

const REVISE_CHECK = `${REVISE_PROMPT}

This is the SECOND PASS. You also get the result of the first pass. Check that every point of the comment was applied correctly and that nothing else changed, then return the full corrected JSON. "notes" must describe all changes from the current layout, not only your corrections.`;

function guessType(buf, url) {
  if (buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  const ext = String(url).split('?')[0].split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext] || 'image/png';
}

async function fetchImage(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 60000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'sld-studio' } });
    if (!r.ok) return { ok: false, error: `Download failed: HTTP ${r.status}` };
    const buf = Buffer.from(await r.arrayBuffer());
    const type = guessType(buf, url);
    return { ok: true, dataUri: `data:${type};base64,${buf.toString('base64')}`, bytes: buf.length, type };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'Download timed out' : `Download failed: ${e.message}` };
  } finally { clearTimeout(t); }
}

function extractJson(text) {
  const t = String(text || '');
  try { return JSON.parse(t); } catch { /* fall through */ }
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* ignore */ } }
  return null;
}

function responseText(d) {
  if (typeof d?.output_text === 'string' && d.output_text) return d.output_text;
  const parts = [];
  for (const o of Array.isArray(d?.output) ? d.output : []) {
    if (o?.type !== 'message') continue;
    for (const c of Array.isArray(o.content) ? o.content : []) if (typeof c?.text === 'string') parts.push(c.text);
  }
  return parts.join('');
}

// One call to the vision model. cfg: { base, model, key, effort }
async function askModel(images, cfg, instructions, ask) {
  if (!cfg.key) return { ok: false, error: 'No PE drawing AI key: add it under Settings → PE drawing AI.' };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 240000);
  const started = Date.now();
  try {
    const r = await fetch(cfg.base.replace(/\/+$/, '') + '/responses', {
      method: 'POST', signal: ctrl.signal,
      headers: {
        Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'sld-studio',
        'x-openai-actor-authorization': 'local-image-extension',
      },
      body: JSON.stringify({
        model: cfg.model, reasoning: { effort: cfg.effort || 'medium' },
        instructions,
        input: [{ role: 'user', content: [
          { type: 'input_text', text: ask },
          ...[images].flat().filter(Boolean).map((image_url) => ({ type: 'input_image', image_url })),
        ] }],
      }),
    });
    const body = await r.text();
    if (!r.ok) return { ok: false, error: `${cfg.model}: HTTP ${r.status} ${body.slice(0, 200)}` };
    let d = null;
    try { d = JSON.parse(body); } catch { return { ok: false, error: `${cfg.model}: reply was not JSON` }; }
    const trace = extractJson(responseText(d));
    if (!trace) return { ok: false, error: `${cfg.model}: the answer had no layout JSON`, raw: responseText(d).slice(0, 500) };
    return { ok: true, trace, model: d.model || cfg.model, seconds: Math.round((Date.now() - started) / 100) / 10, tokens: d.usage?.total_tokens ?? null };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? `${cfg.model}: timed out` : `${cfg.model}: ${e.message}` };
  } finally { clearTimeout(t); }
}

function traceImage(dataUri, cfg) {
  return twoPasses(dataUri, cfg, TRACE_PROMPT, 'Trace this PV layout drawing.', CHECK_PROMPT,
    (first) => `Re-check this first-pass trace against the image:\n${JSON.stringify(first)}`);
}

// Saved project layout -> the JSON shape the AI reads and writes.
function layoutToTrace(layout) {
  const outlines = Array.isArray(layout?.outlines) ? layout.outlines : [];
  return {
    modules: (Array.isArray(layout?.modules) ? layout.modules : []).map((m) => m?.rect).filter(Array.isArray),
    footprint: outlines.find((o) => Array.isArray(o?.points))?.points || [],
    obstructions: outlines.map((o) => o?.rect).filter(Array.isArray),
  };
}

// r: { layout, roofType, rotate, comment, photo, drawing } (photo and drawing: data URIs or null)
function reviseDrawing(r, cfg) {
  const images = [r.photo, r.drawing].filter(Boolean);
  const names = [r.photo && 'the roof PV picture', r.drawing && 'the current generated drawing'].filter(Boolean);
  const ask = `Current layout:\n${JSON.stringify({ ...layoutToTrace(r.layout), roof_type: r.roofType })}\n\n`
    + `The drawing is this layout turned ${r.rotate} degrees clockwise. Pictures attached, in order: ${names.join(', ') || 'none'}.\n\n`
    + `Engineer's comment:\n${r.comment}`;
  return twoPasses(images, cfg, REVISE_PROMPT, ask, REVISE_CHECK,
    (first) => `${ask}\n\nFirst-pass result:\n${JSON.stringify(first)}`);
}

// Two passes: draw, then re-check. A failed or weaker second pass never loses the first one.
async function twoPasses(images, cfg, drawPrompt, drawAsk, checkPrompt, checkAsk) {
  const first = await askModel(images, cfg, drawPrompt, drawAsk);
  if (!first.ok) return first;
  const second = await askModel(images, cfg, checkPrompt, checkAsk(first.trace));
  const list = (t) => (Array.isArray(t?.notes) ? t.notes.map(String) : []);
  if (!second.ok) {
    return { ...first, trace: { ...first.trace, notes: [...list(first.trace), `Second check did not run, showing the first pass: ${second.error}`] } };
  }
  const a = traceToLayout(first.trace), b = traceToLayout(second.trace);
  const trace = { ...first.trace, ...second.trace };
  const notes = list(second.trace).map((n) => `Re-check: ${n}`);
  if (!b.count && a.count) {
    trace.modules = first.trace.modules;
    notes.push('The second check returned no modules: kept the modules from the first pass.');
  }
  if (b.noOutline && !a.noOutline) {
    trace.footprint = first.trace.footprint;
    notes.push('The second check returned a bad roof outline: kept the outline from the first pass.');
  }
  if (b.count && a.count !== b.count) notes.unshift(`Second check changed the panel count from ${a.count} to ${b.count}. Check the layout.`);
  if (!['tile', 'metal_deck'].includes(trace.roof_type)) trace.roof_type = first.trace.roof_type;
  trace.stated_module_count = second.trace.stated_module_count ?? first.trace.stated_module_count;
  trace.notes = notes;
  const tokens = first.tokens == null && second.tokens == null ? null : (first.tokens || 0) + (second.tokens || 0);
  return { ok: true, trace, model: second.model, tokens, seconds: Math.round((first.seconds + second.seconds) * 10) / 10 };
}

// A roof polygon closes automatically in the renderer. Reject a bad perimeter
// instead of connecting unrelated lines or inventing a rectangular roof.
function simpleFootprint(points) {
  if (points.length < 3 || points.length > 24) return false;
  if (new Set(points.map(p => p.join(','))).size !== points.length) return false;
  const cross = ([x, y], [u, v], [a, b]) => (u - x) * (b - y) - (v - y) * (a - x);
  const n = points.length;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n];
    area += a[0] * b[1] - b[0] * a[1];
    for (let j = i + 2; j < n; j++) {
      if (!i && j === n - 1) continue;
      const c = points[j], d = points[(j + 1) % n];
      if ([0, 1].some(k => Math.max(a[k], b[k]) < Math.min(c[k], d[k]) ||
          Math.max(c[k], d[k]) < Math.min(a[k], b[k]))) continue;
      if (cross(a,b,c) * cross(a,b,d) <= 0 && cross(c,d,a) * cross(c,d,b) <= 0) return false;
    }
  }
  return area !== 0;
}

// Pixel trace -> PE layout in module units (1 = module short side). Never throws.
function traceToLayout(trace) {
  const notes = [];
  const rects = (Array.isArray(trace?.modules) ? trace.modules : [])
    .map((m) => (Array.isArray(m) ? m : [m?.x, m?.y, m?.w, m?.h]).map(Number))
    .filter((m) => m.length >= 4 && m.every(Number.isFinite) && m[2] > 0 && m[3] > 0);
  const dropped = (Array.isArray(trace?.modules) ? trace.modules.length : 0) - rects.length;
  if (dropped > 0) notes.push(`${dropped} module entr${dropped === 1 ? 'y' : 'ies'} from the AI could not be read and were left out.`);
  const shorts = rects.map((m) => Math.min(m[2], m[3])).sort((a, b) => a - b);
  const u = shorts.length ? shorts[Math.floor(shorts.length / 2)] : 1;
  const r3 = (v) => Math.round(v / u * 1000) / 1000;
  // The AI's pixel positions jitter by a few pixels: snap left edges that are within a
  // quarter module of each other to their average, and the same for top edges.
  const snap = (vals) => {
    const order = vals.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const out = vals.slice();
    let group = [];
    const flush = () => { const avg = group.reduce((s, [v]) => s + v, 0) / group.length; for (const [, i] of group) out[i] = avg; group = []; };
    for (const [v, i] of order) { if (group.length && v - group[group.length - 1][0] > 0.25 * u) flush(); group.push([v, i]); }
    if (group.length) flush();
    return out;
  };
  const xs = snap(rects.map((m) => m[0])), ys = snap(rects.map((m) => m[1]));
  const modules = rects.map((m, i) => ({ rect: [r3(xs[i]), r3(ys[i]), r3(m[2]), r3(m[3])] }));
  const outlines = [];
  const raw = Array.isArray(trace?.footprint) ? trace.footprint : [];
  const points = raw.filter(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
    .map(([x, y]) => [r3(x), r3(y)]);
  const valid = points.length === raw.length;
  if (points.length && points[0].join() === points.at(-1).join()) points.pop();
  const noOutline = !valid || !simpleFootprint(points);
  if (noOutline) notes.push('Roof outline missing or crossing: drawn without it. Check the PV image and trace again.');
  else outlines.push({ points });
  for (const box of Array.isArray(trace?.obstructions) ? trace.obstructions : []) {
    if (Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0) {
      outlines.push({ rect: box.map(r3) });
    } else {
      notes.push('An unreadable obstruction was skipped. Check the roof plan.');
    }
  }
  return { layout: { outlines, modules }, count: modules.length, noOutline, notes };
}

// Write projects/PE-<invoice>.json (keeping the earlier trace) and return its path.
function writePeProject(dir, a) {
  const inv = str(a.invoiceNumber) || 'NO-INVOICE';
  const file = path.join(dir, `PE-${inv.replace(/[\\/:*?"<>|\s]+/g, '-')}.json`);
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new */ }
  const p = {
    drawing: 'pe',
    project: {
      client_name: str(a.clientName), address: str(a.address),
      drawing_no: `PE-${inv}`, revision: str(a.revision) || str(prev?.project?.revision) || '00',
      date: new Date().toISOString().slice(0, 10),
      drawn_by: str(a.drawn_by ?? prev.project?.drawn_by),
      approved_by: str(a.approved_by ?? prev.project?.approved_by),
      invoice_number: inv,
    },
    pv_module: str(a.module) || prev.pv_module || '',
    roof_type: str(a.roofType) || prev.roof_type || 'tile',
    expected_modules: a.expected ?? prev.expected_modules ?? null,
    layout: { ...(a.layout || prev.layout || {}), rotate: numOr(a.rotate, numOr(prev?.layout?.rotate, 90)) },
    source: a.source || prev.source || null,
    comments: a.comments || prev.comments || [],   // engineer comments, one per revision
  };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(p, null, 2) + '\n', 'utf8');
  return file;
}

module.exports = { fetchImage, reviseDrawing, layoutToTrace, traceImage, traceToLayout, writePeProject, TRACE_PROMPT };
