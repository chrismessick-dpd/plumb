# Plumb: notes for Claude

Read `C:/Dovetail/tools/CLAUDE.md` first (the suite's hard rules). Plumb is the suite's bench-test tool: targets
(instruments and the board under test), each with an interface, commands, and telemetry, and tests written one
step per line. This repo is **public**: the demo is the made-up Smart Thermostat (Acme Climate), and no client
names, fields, commands, or numbers go here, in code, docs, tests, or commit messages.

Use American English and the serial comma. Chris is colorblind: use the suite's hatch tokens, never hue alone.

## Layout (2026-11-24: the lab became the tool)

- `index.html`: the page (was `lab/plumb.html`; `lab/plumb.html` now redirects to `index.html?demo`).
- `assets/app.js`: the whole UI and the simulated bench (was `lab/plumb.js`).
- `assets/styles.css`: Plumb's styles over the suite's `assets/suite.css`.
- `assets/script-worker.js`: Pyodide (Python) for `script` steps, loaded from jsDelivr inside the Worker.
- `assets/store.js`: benches in this browser, the Signoff EE board list, sync with `plumb_data`, and the dry run.
- `assets/vendor/`: `model.js`, `github.js`, `localstore.js`, and `auth.js` from Signoff EE; `assets/suite.css`
  is EE's `styles.css`. All by `python tools/sync_vendor.py` (`--check` to test), Fabcheck's script, so Plumb
  follows Fabcheck (Chris, 2026-11-24: Fabcheck's plumbing to EE is the tested one; Pincheck is still in
  development). People, invitations, and the sidebar foot load from the hub (`../signoff/assets/`).
- `tools/stamp_version.py`: writes `assets/version.js` (`PLUMB.VERSION`); an open page reloads itself when the
  site serves another (`checkForUpdate`). Run it after any change to `index.html` or `assets/`.
- `tests/test.html`: sync tests against `tests/fake-github.js` (copied from Fabcheck), and the conformance check
  against the bridge's parser (`tests/conformance.js`, `corpus.json`, `python.json`). Serve the tools folder
  (preview `signoff-suite-alt`, port 8774); the page title becomes PASS, FAIL, or ERROR. 32 tests. It loads
  `assets/app.js` with `tests/no-ui.js` first (`PLUMB_NO_UI`), so only `PLUMB.lang` (the parser) comes up.
- `bridge/`: **the bench bridge** (2026-11-24, Chris: the bridge runs the tests; nothing installed by hand, no VISA).
  `python bridge/run.py` sets up `bridge/.venv` (websockets, pyserial, pinned in `requirements.txt`) and serves the
  page on `ws://127.0.0.1:47615` (Origin allowlist plus a pairing code in `bridge/.pairing`). `plumb_bridge/lang.py`
  is a line-for-line port of the page's parser; `runner.py` of its runner; `ifaces.py` has SCPI over LAN, serial
  lines, and the JSON + CRC device; `sims.py` a SCPI supply and a JSON + CRC thermostat board; `server.py` the
  WebSocket; `cli.py` `serve`, `run`, `check`, `sim`, `conformance`. Tests: `python -m pytest bridge/tests` (18).
  Everything is in `docs/bridge.md`. **A step-language change goes into both parsers**, then `python -m
  plumb_bridge conformance` (from `bridge/`) and the test page. The page's side (`BR`, `brConnect`, `brMsg` in
  `app.js`): the bench panel's Bridge row connects and pairs; while connected, Run goes to the bridge, and its
  events draw on the same rows (step results by line index), its operator questions in the page's dialog. The
  Bench and Telemetry tabs read the bridge's live values (`liveRead`, the `watch` message) and send commands through
  it (`brCommand`); `attached(name)` is the bridge's reach while connected. A page another page displaced stops (close
  code 4000) instead of taking the bridge back. Chrome asks once to allow local network access for the hosted page.
  **CAN targets** (2026-12-09, Chris: move the page-side prototype's CAN into the bridge, abandon its WebUSB interface):
  `interface usb gsusb …` targets through a gs_usb adapter, opened by `bridge/plumb_bridge/can.py` with pyusb and the
  bundled libusb (`libusb-package`; both pinned in `requirements.txt`). Points `"can ID age|count|byte N|pb F[.G] …"`,
  commands `"can ID pb F=V … echo … then … confirm stop"`, all as the prototype defined them (`docs/bridge.md`, *CAN
  targets*). `confirm` asks the operator in the runner (`send_command`, `confirm_text`); `stop` commands are the Bench
  card's red ■ Stop (`brStop`, server `stop`, sent even mid-run). Hand commands and stops run as their own tasks in the
  server, so an operator's answer is never stuck behind them. `gsusb sim` is a simulated adapter and node. The fork it
  came from, a local fork beside this repo (branch `can/gsusb-target`, never pushed; its path is in the root `CLAUDE.md`), is the reference until this
  runs on the bench; delete it then, with Chris's OK. Tests: bridge 18, server 17.
- `docs/generator-suite.md`: the survey of a real pytest acceptance suite against Plumb, the plan, and Chris's
  decisions. The real mapping (client names) is private: `C:/Dovetail/scratch/plumb-generator/mapping.md`.

## Benches (Plumb projects)

Chris, 2026-11-24: a Plumb project is its own thing, stored on GitHub, associated with **one Signoff EE board**
(optional); stored runs come later. In the UI a project is a **bench**. The sidebar groups benches by client
project; the page head links the board in Signoff EE (`?project=<id>`).

- **File:** `plumb_data/projects/<id>.json`, `{ schema: 1, id, meta: { name, project, board: { id, name } | null,
  deleted, updatedAt, updatedBy }, bench: { defs, script }, summary }`. `bench` is the truth; `summary`
  (`tool: 'plumb'`, counts, board) is derived at write and not kept in the browser.
- **Browser:** localStorage `plumb.v1.projects`, `bases`, `cache`, `lastSync`; UI prefs `plumb.v1.ui.*`. The demo
  uses `plumb.demo.*` and never syncs. Text-sized documents, so no IndexedDB yet.
- **Sync** (`store.sync`): the engine's `GitHubStore.sync` with a whole-document three-way merge by stamp, as Loom's
  systems: each bench's stamp as of the last sync is kept in `bases` (written only when a sync ends). Not edited
  here: GitHub's copy is taken, nothing written. Both moved on: the newer wins and the other is kept as
  "(conflict copy)". Deleting writes a tombstone (`meta.deleted`).
- **Dry run** (`store.sync({ dry: true })`, the sync sheet's Preview): the very sync, with a fetch that reads GitHub
  for real and records the commit instead of sending it (`dryFetch`). A test proves its files equal what the real
  sync then writes.
- **The EE board list** comes from Signoff EE's working copy in this browser (`SignoffLocal.store('signoff.v1.')`,
  `signoff.demo.` in the demo), as Fabcheck's Send lists boards. Open Signoff EE once, signed in, to fill it.
- **Edits** go through `reparse()` → `persist()` → `store.update`, which stamps only a real change.
- **Only Sync now writes.** The page's automatic sync (on load and sign-in, `syncNow(true)`, `pullOnly`) skips
  whenever any bench is edited, so nothing reaches `plumb_data` that Chris didn't press. A bench made and deleted
  before it ever synced is never written. An edit made while a sync runs keeps its old base unless GitHub now has
  the very copy it started from, so the next sync makes a conflict copy rather than overwriting.
- **No bench switch during a run** (`openProject`, Delete bench, and sync refuse): a running test's cleanup reads
  the open bench's targets.

**In `plumb_data`** (2026-11-24, at Chris's OK after a dry run): `projects/bgenerator1.json`, a client's bench
(`64a725f`). Its device target is generated from the firmware source by a private script, and its tests are
written by hand in a private file that script reads (see the root `CLAUDE.md`, never this repo). Change them
there rather than in the page, or the next write replaces the page's edits (the script refuses to overwrite a
copy that changed since it last wrote).

- **`todo "…"`** (a step kind): a step not written yet. The test skips, marked Not written yet, so a stub never
  passes. Telemetry and command names may start with a capital (firmware fields). Pushed: `06e8a67`.
- **`script on bridge`** (2026-11-24, Chris): Python the page can't run (a debug probe, a mounted drive, files on
  disk), kept like a `script`'s body. A test holding one skips before anything runs, marked Runs in the bench
  bridge (`bridgeIn`, `runTest`), so it never half-runs in the page. The Python names bridge calls (`bridge.drive`,
  `bridge.probe`) the bridge doesn't have yet: the bridge's API is still to design.
- **`$name` of a kept value** (2026-11-24): a step's `$name` is a `for` or `repeat` variable, else a value kept
  earlier in the test by `measure`, `->`, or `record`, so a cleanup can restore what it found
  (`GEN.setMaxPWM $max0`). Lint reads `$v0 V` as one parameter. Conditions still take numbers, not `$name`.
  Not pushed (with `script on bridge`).
- **Device facts as points.** No bit conditions yet, so a status word's bits are telemetry points of their own
  (`"bit faultFlags 5"`), and scaled integers get their real unit, with the scale in the query (`"field X ÷10"`):
  lint compares a check's unit with the point's.

## Next (to sequence with Chris)

1. The first real sync, after Chris has seen Preview.
2. **Send to Signoff EE**, after Fabcheck's Send (`pcb_dfm/assets/repo.js`, `signoff.js`): on request, store a run in
   the linked board's repo (`plumb/<board id>/runs/<run id>.json`) and put each test's verdict on the requirements
   it names (`[REQ-004]`) in EE's working copy, for EE's Sync to push, labeled with its run conditions (Chris:
   relaxed-limit and probe-stimulus runs count, labeled).
3. Stored runs in `plumb_data`.
4. The step-language growth in `docs/generator-suite.md` section 3, and pytest import and export (section 1).
5. The bench bridge's next pieces (`docs/bridge.md`, *Not yet*): USBTMC and sigrok, `bridge.*` calls for probes
   and drives, stored runs with their conditions, and the first real hardware.
   The page never drives hardware itself (it simulates or hands the run to the bridge), so an energizing test
   always runs in the bridge.
6. A hub link only when Chris says so.
7. Sign out leaves `plumb.v1.*` benches in the browser. Adding `plumb.v1.` to `SUITE_NS` means changing EE's
   `app.js` and the hub's `sidefoot.js` together (keep them in step); for Chris to sequence.

## Open decisions (from the lab's Research tab)

Where Pyodide comes from (host it, or allow jsDelivr); the bridge's job; whether a failed check stops a test.
