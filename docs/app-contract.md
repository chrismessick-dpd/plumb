# The app contract

Plumb starts a helper program on the PC with a launch link, and the two talk over a published JSON contract. Anything
that keeps the contract can be a Plumb target: the bench bridge, a small Python script, or a thin wrapper around a
vendor's tool. Built 2026-12-08 (not pushed yet); section 6 says what's done and what's open.

**Decisions so far (Chris, 2026-12-09):**
- JSON is the contract. The text definitions (`target PSU …`, `telemetry voltage V "MEAS:VOLT?"`) stay the editing
  view.
- The first app is the bench bridge itself, both as the contract's test and as the fallback where WebUSB isn't
  available: the bridge's CAN driver comes back, used only where the browser has no WebUSB (Chris: "Yes, that
  fallback").
- Storage (A): the bench keeps its targets as text, and the JSON is built from it whenever it's sent (Chris: "Yes,
  start").

## 1. What the contract covers

| Piece | What it is |
| --- | --- |
| **Target JSON** | One target: its interface, commands, and telemetry. The same object is stored, sent to an app, and returned by an app that describes itself. |
| **Packets** | JSON messages over a localhost WebSocket: who the app is, what it can serve, commands and their results, telemetry, operator questions, stop. |
| **Capabilities** | What an app does beyond commands and telemetry. The bridge adds `runner` (it runs whole tests) and, as the fallback, `can`. |
| **Launch** | A registered link that starts only apps already listed on that PC. |

The files:
- `contract/plumb-app.schema.json`: one JSON Schema with a definition per packet type and for the target
  (`$defs.target`), chosen by `type`.
- `contract/examples.json`: valid and invalid example packets. The page's tests and the bridge's both check that every
  valid one passes and every invalid one is refused.
- `assets/contract.js` (`window.PlumbContract`) and `bridge/plumb_bridge/contract.py`: text ↔ JSON for targets, and a
  small validator for the schema's subset (type, required, properties, items, enum, const, minimum, anyOf, `$ref`).
  The conformance check (`tests/conformance/python.json`) holds the two to the same JSON and text for every bench.
- `contract/reference_app.py`: a made-up lamp dimmer, 168 lines, only `websockets`, nothing from Plumb. Checked by
  `bridge/tests/app_check.py`.

## 2. Target JSON

It's what the page's parser already builds from the text, made canonical: fixed key order, lists instead of maps,
and no `text` copies.

```json
{
  "contract": 1,
  "name": "PSU",
  "title": "Bench supply",
  "interface": { "kind": "lan", "args": ["192.168.1.40:5025", "scpi"], "options": {} },
  "commands": [
    { "name": "set_voltage", "params": [{ "name": "v", "type": "number", "min": 0, "max": 30, "unit": "V" }],
      "wire": "VOLT {v}", "returns": null },
    { "name": "output", "params": [{ "name": "state", "type": "choice", "choices": ["on", "off"] }],
      "wire": "OUTP {state}", "returns": null, "confirm": false, "stop": false }
  ],
  "telemetry": [
    { "name": "voltage", "unit": "V", "query": "MEAS:VOLT?",
      "yellow": [4.8, 5.2], "red": [4.5, 5.5] }
  ]
}
```

- **`wire` and `query` are the app's business.** To Plumb they're opaque strings it hands over: SCPI text, a CAN
  frame (`can 0x0A3 pb 2 enum IDLE|RUN`), a JSON + CRC field name. An app that describes itself may leave them out,
  because it knows its own device.
- **Text ↔ JSON.** The text is parsed to this JSON, and the JSON writes canonical text (one space apart, no comments).
  Text → JSON → text → JSON is a fixed point, checked over every demo bench, the conformance corpus, and both
  private benches. A unitless point is `"unit": ""`; an open range end is `null` (`yellow ..50` is `[null, 50]`).
- **Storage.** The bench keeps `bench.defs` as text; the JSON is built when it's sent. The bridge runs the canonical
  text of the JSON it's sent, and the page hashes that same text, so both agree on what was loaded.
- **`confirm` and `stop`** come from a CAN command's wire today (the page sets them when it builds the JSON). Other
  commands have no text form for them yet, so an app's `stop: true` doesn't survive a bench taken in as text (open).

## 3. Packets

Every packet is one JSON object with a `type`. Requests carry an `id`, and the answer names it. Unknown fields are
ignored, and an unknown `type` is answered with `error`, so either side can add to the contract without breaking
the other. `contract` in `hello` is the major version; a mismatch closes the connection with a clear message.

| Packet | From | Fields | Meaning |
| --- | --- | --- | --- |
| `hello` | app | `app`, `version`, `contract`, `capabilities` | Who's there and what it does. Sent once paired. |
| `pair` | Plumb | `token` | The pairing code, as the bridge asks for now. |
| `targets` | Plumb | `id`, `targets: [Target]` | The bench's targets this app should serve. |
| `reach` | app | `id`, `targets: {NAME: {state, reason}}` | For each: `ready`, `waiting` (not on USB yet, still looking), or `no` with why. Sent again whenever a state changes. |
| `describe` | app | `targets: [Target]` | An app that knows its device offers its own targets. Plumb shows them, and a bench can take them in as text. |
| `command` | Plumb | `id`, `target`, `command`, `args: {name: value}` | Send one command. Numbers in base units; `confirm` is asked in Plumb before it's sent. |
| `result` | app | `id`, `ok`, `value` or `error`, `cause` | The answer: a value, or why it failed (a refusal's cause by name). |
| `watch` | Plumb | `points: ["TARGET.point"]`, `rate` | Start (or change) the telemetry stream; an empty list stops it. |
| `telemetry` | app | `t`, `values: {ref: v}`, `errors: {ref: msg}` | Live values. Plumb merges them, since a slow point isn't in every packet. |
| `stop` | Plumb | `id`, `target` | Send that target's `stop` commands at once, even mid-run, never asking. Answered with `result`. |
| `ask` / `answer` | app / Plumb | `id`, `msg`, `choices` / `id`, `value` | An operator question. `ask-done` closes it. |
| `log` | app | `kind`, `text` | A line for the run log. |
| `error` | either | `msg`, `about` (the `id`, if any) | Something went wrong outside a request. |
| `bye` | either | `reason` | Closing down. Plumb's `bye` asks the app to exit; the bridge refuses during a run. |

**The `runner` capability** is the bridge's own, and keeps today's packets under the same rules: `load` (the bench's
text and its targets), `run`, `abort`, and the events `step`, `test`, `current`, `run`.

## 4. Transport and launch

- **Socket.** `ws://127.0.0.1:<port>`, with an Origin allowlist (the hosted page and localhost) and a pairing code.
  One page at a time; a second page takes over, and the first stops and says so, as the bridge does now.
- **Ports.** Each app has a fixed port in its registration; the bridge keeps 47615. A target names its app on the
  interface line: `interface app bridge`, or `interface app <id> <port>` for others.
- **Launch.** One link scheme, `plumb-app://start/<id>`. A small handler, installed once (`python bridge/run.py
  install-launcher`, under HKCU, with a dry run), starts `<id>` only if it's on that PC's list of apps
  (`HKCU\Software\Dovetail\Plumb\Apps\<id>` holds its command line). A link from a web page can't start anything
  that isn't already listed, and takes no arguments beyond the id. The held launch-link work (`plumb-bridge://start`,
  Start bridge and Stop bridge) becomes the first entry. Installing it is a registry write, so it waits for your OK.

## 5. The bridge as the first app (built)

1. **On the contract.** The page sends `pair`, the bridge says `hello` (`capabilities: ["runner", "can"]`, `can` only
   when its CAN packages load), `load` carries the bench's script and its targets as JSON (and `pageServed`, the targets the page drives itself, which the bridge never opens), `reach` replaces the target
   status messages, `command` names a target, a command, and arguments in base units (the bridge writes the step line
   for its runner), `result`, `watch` with a list of points, and `telemetry`. Every packet from the page is checked
   against the schema; one that fails is answered with `error` (`about` its `id`). No old messages kept.
2. **The WebUSB fallback.** A gs_usb target goes to WebUSB in the page where `navigator.usb` exists. Where it doesn't
   and the bridge reports `can`, the page's `isCan` is false, so reads, commands, live values, and runs go to the
   bridge. The card keeps the page's fences: the ■ stop button (the contract's `stop`, sent even mid-run) and Arm
   sending (off when the bridge disconnects); `confirm` is asked by the bridge's runner through `ask`. The bridge's CAN
   driver is back from `9a89c1b` (`can.py`, pyusb with the bundled libusb, its simulated adapter, and its tests).
   Where WebUSB is there, the page names its CAN targets in `load`'s `pageServed`, so the bridge never opens the
   adapter the page holds (tried: the bridge's log stays clean, and a CAN-only run stays in the page).
   Tried in the page with WebUSB hidden, against the bridge's simulated adapter: live values, an unarmed send refused,
   an armed `run`, and the stop button.
3. **The reference app**, `contract/reference_app.py` (above).
4. **Launch links.** `python bridge/run.py install-launcher [--dry-run]` registers `plumb-app:` for this user and lists
   the bridge as `bridge`; `add-app ID --port N [--title T] -- COMMAND …`, `remove-app ID`, `apps`, and
   `uninstall-launcher`. The handler reads only the id from `plumb-app://start/ID` and starts that id's listed command
   line; anything else (a path, a query, an unlisted id) starts nothing. The page's Start bridge opens
   `plumb-app://start/bridge`; Stop bridge sends `bye`, which the bridge refuses during a run. **Not installed**: it's
   a registry write, waiting for your OK (the dry run shows exactly what it writes).

## 6. Status and open

Tests: page 37 (the examples, the round trip, and conformance), canlink 28, bridge pytest 23 (`test_contract.py`,
`test_can.py`), `server_check.py` 23, `app_check.py` 12.

Open:
- The page connects only to the bridge. A target on another app (`interface app <id> <port>`) has its JSON form and
  passes the schema, but the page doesn't yet open a second socket for it.
- A text form for `confirm` and `stop` on commands that aren't CAN wires.
- Installing the launcher on this PC (your OK).
- Nothing is pushed; no hardware tried on the contract yet.
