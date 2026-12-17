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
  is EE's `styles.css`; `assets/vendor/fab-{util,gerber,classify,ipc356,assembly}.js` are Fabcheck's parsers (for
  the Panel's board picture). All by `python tools/sync_vendor.py` (`--check` to test), Fabcheck's script, so Plumb
  follows Fabcheck (Chris, 2026-11-24: Fabcheck's plumbing to EE is the tested one; Pincheck is still in
  development). People, invitations, and the sidebar foot load from the hub (`../signoff/assets/`).
- `tools/stamp_version.py`: writes `assets/version.js` (`PLUMB.VERSION`); an open page reloads itself when the
  site serves another (`checkForUpdate`). Run it after any change to `index.html` or `assets/`.
- `tests/test.html`: sync tests against `tests/fake-github.js` (copied from Fabcheck), and the conformance check
  against the bridge's parser (`tests/conformance.js`, `corpus.json`, `python.json`), with the app contract's
  examples and target round trip. Serve the tools folder (preview `signoff-suite-alt`, port 8774); the page title
  becomes PASS, FAIL, or ERROR. 72 tests (the Panel's and the Sound tab's parsers and lint, and reading Fabcheck's demo package, among them). It loads
  `assets/app.js` with `tests/no-ui.js` first (`PLUMB_NO_UI`), so only `PLUMB.lang` (the parser) comes up.
- `bridge/`: **the bench bridge** (2026-11-24, Chris: the bridge runs the tests; nothing installed by hand, no VISA).
  `python bridge/run.py` sets up `bridge/.venv` (websockets, pyserial, pinned in `requirements.txt`) and serves the
  page on `ws://127.0.0.1:47615` (Origin allowlist plus a pairing code in `bridge/.pairing`). `plumb_bridge/lang.py`
  is a line-for-line port of the page's parser; `runner.py` of its runner; `ifaces.py` has SCPI over LAN, serial
  lines, and the JSON + CRC device; `can.py` the CAN fallback; `sims.py` a SCPI supply, a JSON + CRC thermostat
  board, and a simulated gs_usb adapter; `contract.py` the app contract; `server.py` the WebSocket; `cli.py` `serve`,
  `run`, `check`, `sim`, `conformance`; `run.py` also the launch links (`install-launcher`, `add-app`, and the rest).
  Tests: `python -m pytest bridge/tests` (23), `bridge/tests/server_check.py` (23), `bridge/tests/app_check.py` (12).
  Everything is in `docs/bridge.md`. **A step-language change goes into both parsers**, then `python -m
  plumb_bridge conformance` (from `bridge/`) and the test page. The page's side (`BR`, `brConnect`, `brMsg` in
  `app.js`): the bench panel's Bridge row connects and pairs; while connected, Run goes to the bridge, and its
  events draw on the same rows (step results by line index), its operator questions in the page's dialog. The
  Bench and Telemetry tabs read the bridge's live values (`liveRead`, the `watch` message) and send commands through
  it (`brCommand`); `attached(name)` is the bridge's reach while connected. A page another page displaced stops (close
  code 4000) instead of taking the bridge back. Chrome asks once to allow local network access for the hosted page.
- **Telemetry and commands is Plot first** (Chris, 2026-12-08: "go with Plot first"; pushed `82cd2fe`; designed in
  `lab/telemetry-layouts.html`, pushed `3f4b8a0`). A drawer (Telemetry and Commands tabs, values only in the list, the
  picked point's or command's details at its foot, folding to a rail, its edge dragged 260 to 620 px) beside the plot,
  with favorite tiles (★) over it. The plot: wheel zooms 3 s to 10 min, a drag looks back (`X.end`; double-click or
  ● Live returns; there is no Pause), Shift+wheel holds a lane's scale, a click on a lane's axis cycles Auto, Limits,
  and Hold, and points dragged from the list, a tile, or the legend drop onto a lane (same unit overlays). Quick
  buttons only for a command with one short choice; a button fills in the sender, Send still sends. Under 820 px of
  tab width the drawer is a bottom sheet. Kept: `renderExList` (the bridge's redraw), `renderExplorer`, `drawPlot` on
  `TBLab`, `sendCommand`, `attached()`, `X.cmdVals`, `X.cmdSent`; `plumb.v1.ui.plot` gains lane, stack, ydef, ymode,
  favs, drawer, tab, and pfw.
- **CAN targets: WebUSB in the page** (Chris, 2026-12-09: "Yes, WebUSB in the page"; the bridge's CAN came back later only as the fallback where the browser has no WebUSB, "Yes, that fallback"). An
  `interface usb gsusb …` target is read and commanded by the page itself (`assets/gsusb.js`, `assets/canlink.js`,
  `docs/can-targets.md`; tests `tests/canlink.html`, 29), ported from the local fork beside this repo (branch
  `can/gsusb-target`, never pushed; delete it once Chris says so). A point names a frame and a field
  (`"can 0x123 pb 3 enum OFF|ON"`, `pb 9.3[2]`, `when 9.2=1`, `×D`, `÷D`, `invalid N`); `when` points are registered at
  Connect (`link.prime`) and hold their page between frames. Frames in the first 50 ms after the start are dropped
  (`GsUsb.quietMs`, an adapter's held-over burst). Sending is the one place the page drives hardware, fenced: `send=on`
  on the interface line, the card's Arm sending (off at every Disconnect), `confirm` asks every time, and a `stop`
  command is a red card button that sends unarmed (and sits in the confirm dialog too). `attached`, `liveRead`,
  `readRef`, and `sendCommand` route CAN targets to their link whether or not the bridge is connected; a run of only
  CAN tests stays in the page (`run`). New bench › From a file… makes a bench from a bench file. Never a client's ids
  or fields here: made-up ones only.
  **Several targets share one adapter channel** (2026-12-15, Chris: boards on one CAN network through any one adapter):
  the channel is a port (`ports` in `canlink.js`), opened by the first target and closed with the last; every frame
  goes to every target; each keeps its own Connect, Arm sending, and seq counts; the card says "adapter shared with …".
  A port is matched by the device object or its USB ids and serial. Two channels of one adapter at once are refused
  (a `Channel` claims the whole device), and the bridge's CAN fallback doesn't share yet.
- **The app contract** (2026-12-08, Chris: JSON throughout, text stays the editing view; the bridge the first app
  and the CAN fallback where WebUSB is missing; targets stored as text, JSON built on send). `docs/app-contract.md`,
  `contract/plumb-app.schema.json`, `contract/examples.json`, `assets/contract.js` and `bridge/plumb_bridge/contract.py`
  (text and JSON, a validator), `contract/reference_app.py`. The bridge and page speak only the contract's packets: a
  packet change goes into the schema, both sides, and the examples. Launch links `plumb-app://start/<id>`
  (`bridge/run.py install-launcher`): installed on Chris's PC 2026-12-08. Open: the page connecting to apps
  other than the bridge, and a text form for `confirm` and `stop` outside CAN wires.
- **The Panel tab** (2026-12-14, Chris: "I don't want to have to load a file"; his answers: On and Off send at once
  while Arm sending is on, no question each press; Clear is its own step). `assets/panel.js` (`window.PlumbPanel`:
  `parse`, `lint`, `layout`, `mount`) draws the open bench's linked Signoff EE board to scale with each load's
  readings and an On/Off button over its connector, bus readings on input connectors, status pills, All off, and one
  prepare button, and a Cycle button per load when its `cycle` line names a command (2026-12-16: the board
  switches the load off, waits, and on again; enabled only while the load is on). Its text is the bench's own field `bench.panel` (separate from the targets and tests, so neither
  parser, the conformance corpus, the contract, nor the bridge sees it); the syntax is at the top of `panel.js`.
  `{n}`, `{n-1}`, `{n+7}` templates; a prepare step is a command step with `if POINT == A|B` and `until … within N s`
  guards, since the step language has no `if`. Readings go through `liveRead`, commands through `sendCommand`, so a
  CAN target keeps its fence; the head draws each CAN target's card row (`canRow`, handlers shared with the Bench tab
  by `bindCan`; `canBox` updates every copy). Each load's controls go above its connector, else below, left, or
  right, wherever they cover no other load (`place`, redone on resize). The board picture is `assets/boardpic.js`
  (`window.PlumbBoard`): the linked review's latest tagged revision's fab package (else its latest stored Fabcheck
  run), found through EE's working copy in this browser or by searching the data and `review-ee-*` repos, parts
  joined and SHA-256 checked, read by `assets/unzip.js` (the page's CSP forbids a CDN) and Fabcheck's parsers:
  outline, unplated holes over 1.5 mm, and connector and relay boxes from the netlist's pads (Loom's `boards.js`
  rules). The drawing (a few kilobytes) is kept **with the bench** (`bench.boardPic`, Chris 2026-12-14: "pre-generate
  the board image, I don't want it reading the board data every time"): the first draw saves it there (`savePic`, an
  edit that syncs), and an open with a drawing of its own board reads nothing at all (`PlumbPanel.storedPic`).
  Redraw the board reads the package again and replaces it; changing the bench's board drops it. localStorage
  `plumb.v1.boardpic` (by board id and package sha256) is still kept as the browser's own copy. In the demo, `pdemo7` and `pdemo11` read Fabcheck's made-up packages. The demo
  bench's panel switches the Main PCBA's two relays. The lab (`lab/board-panel.*`) stays as it was. A `nodes A B C` line (2026-12-15) puts a picker in the head for several boards of one design; `{t}` in any line is the
  picked target, kept per list in localStorage `plumb.v1.ui.panelNode`.
- **The Sound tab** (2026-12-17, Chris: a page to play a board's buzzer, "New Sound tab"). `assets/sound.js`
  (`window.PlumbSound`: `parse`, `lint`, `mount`, note helpers) draws tune buttons, a piano keyboard (mouse, or the
  home-row keys A W S E D F T G Y H U J K, with Z and X for octaves, Esc for Stop), a frequency slider and box, the
  tone's length, a volume slider, Hold (a key sounds while held: length 0, Stop on release), ■ Stop, status pills,
  and one prepare button. Its text is the bench's own field `bench.sound` (like `bench.panel`: no parser, corpus,
  contract, or bridge change); the syntax is at the top of `sound.js`. Every control sends an ordinary command step
  through `sendCommand`, so a CAN target keeps its fence; sends go one at a time, and only the newest tone, length,
  and volume wait (Stop drops what waits). `playing POINT` reads the tune sounding and lights its button (a number;
  fractions round, so a flag word ÷256 works). Length, volume, frequency, and Hold are kept per bench in localStorage
  `plumb.v1.ui.sound`. The demo's MAIN gained a made-up buzzer (`chime`, `tone`, `tone_length`, `volume`, `quiet`,
  `chime_now`) that the simulated bench plays through the computer's speaker (Web Audio, quiet square waves), and
  `DEFAULT_SOUND`; a stored demo bench without it is brought up to date. From a file… keeps a file's `sound`.
- **CAN seq per echo frame** (2026-12-14): the link keeps the last seq sent for each echo frame, so a board answering
  commands on two frames (say a controller's and one of its subsystems') has each counted on its own; the bridge's fallback too.
  **The board's count wins** (2026-12-15): `#seq` is one past the seq the echo frame publishes, never past what was sent,
  which stands in only with no fresh echo frame (a stop). A supervisor that admits only seq = its mechanism's + 1 drops
  anything else unanswered, so taking the higher of the two left a page stuck ahead of a board that had restarted;
  Connect also forgets the old seqs.
- `docs/generator-suite.md`: the survey of a real pytest acceptance suite against Plumb, the plan, and Chris's
  decisions. The real mapping (client names) is private: `C:/Dovetail/scratch/plumb-generator/mapping.md`.

## Benches (Plumb projects)

Chris, 2026-11-24: a Plumb project is its own thing, stored on GitHub, associated with **one Signoff EE board**
(optional); stored runs come later. In the UI a project is a **bench**. The sidebar groups benches by client
project; the page head links the board in Signoff EE (`?project=<id>`).

- **File:** `plumb_data/projects/<id>.json`, `{ schema: 1, id, meta: { name, project, board: { id, name } | null,
  deleted, updatedAt, updatedBy }, bench: { defs, script, panel?, sound?, boardPic? }, summary }` (`panel`, the Panel tab's
  text, `sound`, the Sound tab's, and `boardPic`, its board drawing, only when a bench has them). `bench` is the truth; `summary`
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
   The page drives hardware only for CAN targets, fenced (see above); any other energizing test runs in the bridge.
6. A hub link only when Chris says so.
7. Sign out leaves `plumb.v1.*` benches in the browser. Adding `plumb.v1.` to `SUITE_NS` means changing EE's
   `app.js` and the hub's `sidefoot.js` together (keep them in step); for Chris to sequence.

## Open decisions (from the lab's Research tab)

Where Pyodide comes from (host it, or allow jsDelivr); the bridge's job; whether a failed check stops a test.
