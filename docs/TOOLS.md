# Tools reference - `sldgen`

Install once from the repo root with `pip install -e .`. Or run any command as
`python -m sldgen …` from the repo root, with no install.

Every command except `schema` accepts `--json` for machine-readable output. That's the
mode AI agents should use.

| Command | Purpose |
|---|---|
| [`sldgen doctor`](#doctor) | Check that this machine can run the pipeline |
| [`sldgen library`](#library) | List the modules and inverters available |
| [`sldgen init`](#init) | Create a project file from the template |
| [`sldgen check`](#check) | Run calculations and compliance checks (no files written) |
| [`sldgen build`](#build) | Check, then write the PDF, PNG, SVG and design report |
| [`sldgen pe`](#pe) | Draw the PE module layout plan (roof tile or metal deck) |
| [`sldgen schema`](#schema) | Print the project file JSON Schema |
| [`sldgen mcp`](#mcp) | Run the MCP server for chat assistants (Claude Desktop etc.) |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK / design passed |
| 1 | Design check failed (errors in `issues`), or a forced draft was built |
| 2 | Project file incomplete or unreadable, or bad arguments |
| 3 | Environment problem: no browser for PDF export, or `doctor` found problems |

---

## doctor
```bash
sldgen doctor [--json]
```
Checks the Python version (≥ 3.10), finds Edge/Chrome for PDF export, counts library
entries (listing unverified ones), and runs `check` on every file in `examples/`.

## library
```bash
sldgen library [pv_module|inverter] [--json]
```
Lists library keys with their headline specs and verified status. `--json` returns the
full entries. The library files are `library/modules.json` and `library/inverters.json`;
set the `SLD_LIBRARY` environment variable to use a library folder elsewhere (e.g. a
shared team drive).

## init
```bash
sldgen init <project.json> [--phase 1|3] [--module KEY] [--inverter KEY]
                           [--strings 9,8] [--drawing-no NO] [--overwrite] [--json]
```
Copies `templates/project.json` to the given path, sets today's date, and sets the
drawing number (default: the file name).
- `--strings 9,8` gives one string per MPPT, in MPPT order (9 modules on MPPT 1, 8 on MPPT 2).
  For parallel strings on one MPPT, edit `array.strings` afterwards, e.g.
  `{"mppt": 1, "modules": 10, "count": 2}`.
- The output lists what is still missing before `check` can run.

## check
```bash
sldgen check <project.json> [--json]
```
Runs every calculation in spec §3 and every rule in `sldgen/rules.py`. It writes no files.

JSON output:
```json
{
  "result": "passed | failed | incomplete",
  "summary": {
    "p_dc_kwp": 11.05, "p_ac_kw": 10.0, "dc_ac_ratio": 1.105,
    "strings": [{"mppt": 1, "series": 9, "parallel": 1, "voc_max_v": 463.2, "isc_a": 15.98}],
    "dc_cable_mm2": 6, "vd_dc_pct": 0.673, "dc_isolator": "4P 1000 V DC 25 A", "dc_spd_ucpv_v": 600,
    "string_fuse_a": null, "i_ac_a": 16.7, "ac_mcb": "25 A TP C 10 kA",
    "ac_rcd": "25 A 4P 100 mA Type A", "ac_isolator": "25 A 4P",
    "ac_cable": "4C 4 mm² PVC/PVC Cu + 1C 6 mm² E", "vd_ac_pct": 0.61, "vd_total_pct": 1.283,
    "unverified_equipment": []
  },
  "issues": [{"level": "error | warning | info", "code": "dc.voc_max", "msg": "…"}]
}
```
`incomplete` has a `problems` list in place of `summary`/`issues`.

### Issue codes
| Code | Level | Meaning |
|---|---|---|
| `inverter.phase` | error | Inverter phase ≠ supply phase |
| `mppt.index` / `mppt.mismatch` / `mppt.inputs` | error | Bad MPPT number, unequal parallel strings, too many strings per MPPT |
| `dc.voc_max` | error | Cold-temperature string Voc ≥ inverter max DC voltage |
| `dc.isc` | error | MPPT short-circuit current > inverter limit |
| `dc.vmp_min` / `dc.vmp_max` | warning | Hot/cold Vmp outside the MPPT window (yield loss) |
| `dc.imp` | warning | Operating current above inverter input limit (clipping) |
| `dc.fuse` | error | Required string fuse > module max series fuse |
| `dc.cable` / `dc.vd` / `dc.iz` | error | No DC cable meets voltage drop / ampacity |
| `dc.isolator` / `dc.spd` | error | No standard rating large enough |
| `ac.cable` / `ac.vd` / `ac.iz` | error | No AC cable meets voltage drop / ampacity |
| `vd.total` | error | DC + AC voltage drop > 2 % |
| `cap.ac` | error | Inverter kWac above the Solar ATAP cap (5 kW 1-ph / 15 kW 3-ph) |
| `cap.dc` | warning | Array kWp above the cap - confirm the quota basis |
| `ratio.high` / `ratio.low` | warning | DC/AC ratio outside 0.80-1.35 |
| `pcc.rating` | error | Solar way larger than the MDB main switch |
| `override.*` | error / info | Override below the minimum (error) or applied (info) |
| `module.temp_coeff` | warning | Temperature coefficient missing, default assumed |
| `data.unverified` | warning | Equipment not verified against a datasheet |
| `mppt.unused` | info | Spare MPPT inputs |

## build
```bash
sldgen build <project.json> [--out DIR] [--force] [--no-png] [--json]
```
Runs `check`. If it passes, writes to `output/<drawing_no>/` (or `--out`):

| File | Content |
|---|---|
| `<drawing_no>_Rev<rev>.pdf` | A3 landscape drawing, the deliverable |
| `<drawing_no>_Rev<rev>_preview.png` | 2× raster preview for visual review |
| `<drawing_no>_Rev<rev>.svg` | Vector source |
| `<drawing_no>_Rev<rev>_design-report.md` | Status, issues, checks, string data, equipment schedule |

`--force` builds even when the check fails. The sheet is watermarked **DESIGN CHECK
FAILED - NOT FOR SUBMISSION** and the exit code is 1. JSON output is the same as `check`
plus `"files": {"pdf": …, "png": …, "svg": …, "report": …}`.

PDF export uses headless Microsoft Edge or Google Chrome, found automatically. Set
`SLD_BROWSER` to the path of a Chromium-based browser to choose one.

## pe
```bash
sldgen pe projects/<name>-PE.json [--out DIR] [--no-png] [--json]
```
Draws the A3 **MODULE LAYOUT PLAN (RETROFITTED)** sheet that goes to the PE. It uses
its own small file (start from `templates/pe.json`; examples in `examples/pe/`), not the
SLD project file.

| Field | Meaning |
|---|---|
| `project.client_name`, `project.address` | Client block. `address` is a list of lines, or one string that is split at commas |
| `project.drawing_no`, `revision`, `date`, `drawn_by`, `approved_by` | Title block table (may be blank) |
| `pv_module` | Library key. Brand and Wp come from the library; kWp = modules x Wp |
| `roof_type` | `tile` (tile hook details) or `metal_deck` (Klip-lok hook details) |
| `expected_modules` | Optional, e.g. from the invoice package. A different count is labelled on the sheet |
| `layout.outlines` | Roof edges and obstructions: `{"rect": [x, y, w, h]}` or `{"points": [[x, y], ...]}` (2 points = a line, e.g. a ridge) |
| `layout.arrays` | Module blocks: `{"at": [x, y], "rows", "cols", "orientation": "portrait"/"landscape", "skip": [[row, col]], "gap", "hook_side": "start"/"end"}` |
| `layout.modules` | Single modules, e.g. traced from a PV drawing: `{"rect": [x, y, w, h]}` (orientation from the shape) or `{"at": [x, y], "orientation": ...}`. Rails join across neighbouring modules automatically |
| `layout.rotate` | 0, 90 (clockwise), 180 or 270. Enter the layout as on the invoice PV drawing, then rotate it the way the PE sheet shows it |

Layout units: **1 = the module's short side**. A portrait module is 1 wide and about 2.01
tall (the library's `length_mm` / `width_mm` set this when given). Measure the module
width in pixels on the PV drawing and divide every position by it. y grows downwards.
Rails (2 per module, across the long side) and hooks are placed automatically.

It always writes the sheet. Anything wrong with the file (unknown roof type, module not in
the library, unreadable array, count different from `expected_modules`) is listed in
`problems` and printed in red on the sheet under "CHECK BEFORE ISSUE". `result` is
`built` or `built_with_problems`. Exit 3 only if the PDF export fails (the SVG is still
written).

## schema
```bash
sldgen schema
```
Prints `schema/project.schema.json`. Point editors or validators at that file to get
autocomplete and validation for project files.

## mcp
```bash
sldgen mcp          # or: sldgen-mcp, or: python -m sldgen mcp
```
Runs an [MCP](https://modelcontextprotocol.io) server on stdio (JSON-RPC 2.0, one message
per line; logs go to stderr). Chat assistants that can't run a shell use it to call the
pipeline as tools. It has no dependencies beyond the standard library.

| Tool | Arguments | Returns |
|---|---|---|
| `list_library` | `kind?`: `pv_module` or `inverter` | Same JSON as `sldgen library --json` |
| `get_template` | none | `templates/project.json` |
| `get_schema` | none | `schema/project.schema.json` |
| `check_project` | `project`: the project as a JSON object | Same JSON as `sldgen check --json` |
| `build_project` | `project`, `force?` | Same JSON as `sldgen build --json`; files go to `output/<drawing_no>/` in the install folder |

The project is passed inline because chat assistants can't write files. Each result is
returned as JSON text and as `structuredContent`. On connect, the server sends the
assistant short instructions with the `AGENTS.md` golden rules.

### Claude Desktop

Install first with the one-line installer (`install.ps1` / `install.sh`, see the README).
It puts the repo in `~/sld-generator` and runs `pip install -e`. Then open Claude
Desktop → **Settings → Developer → Edit Config** and add the server to
`claude_desktop_config.json`. Use the absolute path of your install folder, because
`~` is not expanded:

Windows (`%APPDATA%\Claude\claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "sldgen": {
      "command": "python",
      "args": ["-m", "sldgen", "mcp"],
      "env": { "PYTHONPATH": "C:\Users\<you>\sld-generator" }
    }
  }
}
```

macOS (`~/Library/Application Support/Claude/claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "sldgen": {
      "command": "python3",
      "args": ["-m", "sldgen", "mcp"],
      "env": { "PYTHONPATH": "/Users/<you>/sld-generator" }
    }
  }
}
```

`PYTHONPATH` makes the server load from the install folder even when Claude Desktop finds
a different Python on `PATH`. If `python` isn't found, put the full path to the Python
executable in `command`, or on Windows use `"command": "py", "args": ["-3", "-m",
"sldgen", "mcp"]`. Restart Claude Desktop. The `sldgen` tools then appear under the tools
icon. Drawings are written to `output/` inside the install folder. Other MCP hosts take
the same command, arguments and environment.

To try the server by hand, pipe one JSON-RPC message per line into it:
```bash
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python -m sldgen mcp
```
