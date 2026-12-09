# The bench bridge

The bench bridge is a small Python program on the bench PC. It reaches the real targets (supplies, instruments,
and the board under test) and runs a bench's tests against them. The Plumb page sends it the open bench and shows
the run live. Without the bridge, Plumb's runs are simulated in the page.

Decided with Chris (2026-11-24):
- **The bridge runs the tests.** It has its own copy of Plumb's step language in Python, so a closed tab can't
  skip a cleanup, the same runner works with no browser, and `script on bridge` steps run where they can reach a
  debug probe, a mounted drive, or files on disk.
- **Nothing to install by hand, and no VISA.** One command sets it up the first time.

## Starting it

```
python bridge/run.py
```

The first run creates a private Python environment beside it (`bridge/.venv`, git-ignored). It installs two
pinned packages into that environment, nowhere else: `websockets` for the page's link, and `pyserial` for serial
and USB serial ports (`bridge/requirements.txt`). Later runs start at once. It needs Python 3.10 or newer.

It prints a **pairing code**. In Plumb, the bench panel's Bridge row has Connect, then Pair with that code; the
page remembers it. The first time, Chrome asks whether the site may access devices on your local network (an https page
reaching this PC): choose Allow. Until then the Bridge row waits in Connecting… (the page says so after a few
seconds). Tried 2026-11-24: the hosted page paired with a bridge on this PC once allowed. The code is kept in `bridge/.pairing` (git-ignored), so it stays the same between starts until
that file is deleted. Ctrl+C stops the bridge; a run that's going is meant to abort first and run its cleanup
(not yet tried on Windows, where Python delivers Ctrl+C differently: check it at the first hardware session).

Other commands: `python bridge/run.py run BENCH.json --tests PWR-01,PWR-02 --operator console` runs tests with no
browser (a bench file is what `plumb_data` keeps). `check BENCH.json` reads a bench and lists problems. `sim`
starts the simulated supply and board.

## Who may use it

The bridge runs test steps, including their Python, on the bench PC, so:
- it listens on 127.0.0.1 only, so nothing on the network reaches it;
- it takes connections only from Plumb's own pages (the hosted page, or a local server on 8774 or 8771), by the
  browser's Origin header, so another website open in the same browser can't drive it;
- the page must give the pairing code before anything else;
- it never fetches a bench itself. It runs exactly the text the page sent, and refuses a run whose text has
  changed since it was loaded (both sides compare a SHA-256 of the definitions and the script).

## How the page and the bridge talk

There is one WebSocket, `ws://127.0.0.1:47615`, with JSON messages both ways.

| From | Message | Meaning |
| --- | --- | --- |
| page | `hello {token}` | the pairing code |
| page | `load {bench: {id, name, defs, script}}` | the bench the page shows; the bridge answers `loaded {hash, targets}` |
| page | `run {ids, hash}` | runs those tests (all, in order, when `ids` is empty) |
| page | `abort` | stops at the next step; cleanup still runs |
| page | `answer {id, value}` | the operator's answer to an `ask` |
| page | `attach` | tries the targets again; answered with `targets` |
| page | `watch {on}` | live values for the Bench and Telemetry tabs, answered with `tlm` four times a second |
| page | `command {id, text}` | a command sent by hand (`PSU.output on`); answered with `command-result {id, value or error}`; refused during a run |
| bridge | `ready {version, running, targets}` | paired; `running` when a run is already going |
| bridge | `log`, `step`, `test`, `current`, `run` | the runner's events: log lines, a step's result by its line index, a test's result, the step running, a run starting or ending |
| bridge | `ask {id, msg, choices}` | an operator step |
| bridge | `tlm {values, errors}` | live values by `TARGET.point`; a point the bridge asks only once a second isn't in every snapshot, so the page merges them |
| bridge | `targets {targets}` | a target's state changed (a device appeared on USB, or left it) |
| bridge | `ask-done {id}` | the question is gone (answered, or Abort): the page closes its dialog |
| bridge | `error {msg}`, `unpaired` | |

**Live values.** While the page watches, a device that streams (the JSON + CRC kind) is read from what it already
sent, at no cost; an instrument that must be asked (SCPI, a serial line) is asked once a second, and not at all
while a test runs, so the page never gets between a test and its instrument.

**Two pages.** One page uses the bridge at a time. A second page that connects takes it over, and the first stops
and says so rather than taking it back.

A step's result carries its line index in the script, as the page's rows do, so the page draws the bridge's
results on the same rows. **A page that closes doesn't stop a run.** Only Abort or Ctrl+C stops it, and cleanup
still runs. A page that comes back gets the run's events so far and any question still waiting.

## Targets and interfaces

The bridge picks a driver from each target's `interface` line:

| Interface | Driver |
| --- | --- |
| `interface lan HOST:PORT scpi` | SCPI over a plain TCP socket (port 5025 on most instruments). A command whose wire text ends in `?`, or that has `-> name`, reads one line back; a telemetry point's query is sent and its answer read. |
| `interface serial PORT BAUD line` | A text line out, and a text line back for a query or a command with `-> name`. |
| `interface serial PORT json-crc16 [k=v …]` | A device that streams `{JSON}|CRC` lines (CRC-16/CCITT-FALSE, in hex). See below. |
| `interface usb gsusb [SERIAL][/CHANNEL] [NOMINAL/DATA] [stale=2.5s] [send=on]` | A board on a CAN FD bus, through a gs_usb (candleLight) USB-CAN adapter. See *CAN targets* below. |
| anything else (`usb usbtmc`, `usb sigrok`, `bridge …`) | Not yet. The target reads as unreachable and its tests skip, saying why. |

`PORT` is a COM port, `usb VID:PID` (found among the connected devices by its USB IDs), or a pyserial URL such
as `socket://127.0.0.1:9101`. A URL is how the simulators and tests reach a "device" with no hardware.

**Station addresses.** A bench's text names the addresses one station uses. Another station can give its own in
`bridge/station.json` (git-ignored), so the bench text never changes:

```json
{ "PSU": "10.0.0.7:5025", "GEN": "COM5" }
```

**A target that can't be reached** makes its tests skip ("Needs PSU, which isn't reachable"), with the reason in
the log and on the bench panel's chips. A target that answers wrongly fails or errors the test.

**A device that isn't on USB yet** (a board the bench supply powers) is not missing: the bridge keeps looking for
it, its chip shows `… GEN` ("waiting for the device"), and its tests run, since their first steps usually power it
up.

### The JSON + CRC device

The JSON key names are the device's own, given as options after `json-crc16`; these are the defaults:

| Option | Default | The key that |
| --- | --- | --- |
| `cmd=` | `cmd` | names the command |
| `id=` | `id` | carries the command's number |
| `ack=` | `ack` | an ack answers that number with |
| `status=` | `status` | holds the ack's result |
| `reply=` | `msg` | holds the ack's text |
| `tag=` | `stream` | names a tagged stream |

So a device whose acks are `{"answer": 7, …}` is `interface serial COM5 json-crc16 ack=answer`.

A reader thread keeps the latest of everything the device streams:
- **Telemetry lines** (no tag, no ack key): every key is a field.
- **Tagged lines** (`"stream": "status"` and so on): kept per stream.
- **Acks**: matched to the command's number.

A command's wire text `msg NAME k={k} …` is sent as `{"cmd": NAME, "id": n, "k": value, …}` (with the device's
key names). A value made of several `a=b` words (`"setpoint=45 slope=40"`) spreads into its fields. With
`-> ack` the command waits up to 1 s for its ack and returns the result (such as `success` or `error`); with
`-> id` it returns the ack's text. Without a return it doesn't wait (a restart command, whose answer is the board
leaving USB).

Point queries:

| Query | Reads |
| --- | --- |
| `field X` | the latest `X` |
| `field X ÷N` | `X` divided by N (a value sent as N times itself) |
| `field X & 0xMASK` | `X` with the mask applied |
| `bit X N` | bit N of `X`, as 0 or 1 |
| `T X` | `X` from the latest line of stream `T`, such as `status linkUp` |

**Staleness and restarts.** A value older than 0.5 s doesn't read as live: a read waits up to that long for a
fresh line, then fails with "No telemetry". `wait until` keeps polling through that, and `check` fails. When the
device drops off USB (a restart, a power cycle), the reader forgets everything it had and reopens the port as soon
as the device is back. A command waits up to 3 s for it to come back.

### CAN targets

A board on a CAN FD bus is a target like any other. The bridge opens a gs_usb (candleLight) USB-CAN adapter with
pyusb and its bundled libusb (no driver or library to install by hand), so the bridge owns the adapter while it's
connected: close any browser tab or tool that holds it (only one program can claim it). The code is
`bridge/plumb_bridge/can.py`; the tests are `bridge/tests/test_can.py`, against a simulated adapter and node
(`sims.FakeGsUsb`, `sims.ThermostatNode`). It began as a page-side prototype over WebUSB (2026-12-08); Chris moved it
to the bridge (2026-12-09) so the bridge, not a tab, sends commands, and a closed tab can't leave a load on.

**The interface line.**

| Part | What it means |
| --- | --- |
| `SERIAL` | The adapter's USB serial number. Leave it out to use the only adapter attached. `sim` is a simulated adapter with the made-up thermostat relay node on it, for trying a bench with no hardware. |
| `/CHANNEL` | The adapter channel, 0 by default. |
| `NOMINAL/DATA` | Arbitration and data bit rates, 1 Mbit/s and 2 Mbit/s by default. CAN FD with bit-rate switching is always on. |
| `stale=` | How old the latest frame may be before a point reads as no answer (2.5 s by default). |
| `send=on` | The target may send commands. Without it, it only listens, and every send is refused. |

Opening the adapter follows candleLight: the host format; DEVICE_CONFIG; BT_CONST and BT_CONST_EXT (the clock and
limits); an exact timing solved from the adapter's clock with an 80 % sample point and SJW equal to phase seg 2 (a
40 MHz clock gives 40 tq at 1 Mbit/s and 20 tq at 2 Mbit/s); reset, nominal timing, data timing; then start in FD
mode. The channel runs in normal mode, so it ACKs the board. Opening also drops what the adapter held from before:
a bench board's candleLight adapter released frames heard after the previous close in a burst right after the next start (seen
2026-12-09: a heartbeat counter from the last session arrived first, so `count` and `age` lied for a moment). So the
queue is drained before the start, and everything arriving in the first 50 ms after it is dropped; a real frame
dropped there comes round again in its next cycle. An adapter that isn't on USB yet (a board the bench supply
powers) is waited for, as a JSON device is: its chip shows waiting, and the bridge keeps looking.

**Points name a frame and a field.** A CAN board streams, so the bridge keeps the latest frame of every id; a read
costs nothing and never waits. `telemetry NAME UNIT "can ID QUERY"`, where ID is the arbitration id in hex (up to
0x7FF standard, above extended) and QUERY is one of:

| Query | Reads |
| --- | --- |
| `age` | seconds since the latest frame with that id (never stale) |
| `count` | frames with that id since the adapter opened |
| `byte N [MODS]` | byte N of the payload |
| `pb F[.G…][[i]] [AS] [MODS]` | field F of the payload read as protobuf, nested by `.G`; `[i]` is entry i of a repeated field, packed or not; AS is nothing (unsigned), `sint` (zigzag), `bit N`, `enum A|B|C`, `text`, or `hex` |

MODS, in any order after the field:

| Mod | What it does |
| --- | --- |
| `÷D`, `×D` | scale a number (`×0.001` for a raw value in mV, shown in V) |
| `when F[.G]=V` | take the value only from frames whose field F[.G] is V (an absent field reads 0), and hold it between them: for a frame that pages its contents, one page per frame. The held value goes stale like a frame does. |
| `invalid N` | the raw value N means no reading: it reads as no answer, not as a number |

Give a point its base unit and scale into it (`telemetry current0 A "can 0x0B3 pb 9.3[0] when 9.2=0 ×0.0025 invalid
4095"`), so a check like `check NODE.current0 < 500 mA` compares like with like.

Protobuf is read without a schema: a payload is read as sent, else trimmed of trailing zeros, else grown back a byte
at a time (CAN FD pads to the next length); an absent field reads 0; unknown fields are skipped.

**Commands.** `command NAME params "can ID pb F=V … [echo …] [confirm] [stop]"`. Fields: `F=V` unsigned, `Fs=V`
zigzag, `F=#seq` the next sequence number, `{param}` a parameter. A frame goes out as CAN FD with bit-rate switching,
and the send waits up to 1 s for the adapter's echo (the frame reached the bus).
- **Echo.** `echo ID seq F result F enum A|B|C ok B [cause F enum …]` names the state frame the board answers in:
  `#seq` is one past the seq it last published, the command waits up to 1 s for the frame carrying it, and returns the
  result's name (`DONE · seq 7`) or fails with the result and cause (`REFUSED (cause: not_running) · seq 7`).
- **Several frames.** Join them with `then`: in order, each waiting for its echo; the first refusal stops the rest.
- **`confirm`**: the bridge asks the operator before every send, showing the frames (`Send NODE.relay_on? It sends
  0xE3 [080210021802]`), in the page's dialog, from a test step or a hand command alike. Cancel sends nothing.
- **`stop`**: never asks. A target's stop commands with no parameters are the page's red **■ Stop** button on its
  Bench card, which the bridge sends at once, even while a test runs (`stop` message).

**Hand commands** from the Bench and Telemetry tabs go through the bridge as before; each runs on its own, so a
command waiting on the operator never holds up the answer, or a Stop.

## Kept in step with the page

`bridge/plumb_bridge/lang.py` is a line-for-line port of the page's parser. `tests/conformance/corpus.json`
holds the cases: the demo bench, synthetic benches, steps, conditions, quantities, and number formats.
`python -m plumb_bridge conformance` (run from `bridge/`) writes the bridge's answers to
`tests/conformance/python.json`, and the page's test page (`tests/test.html`) checks that its own answers are the
same. **After a change to the step language on either side, change the other, rerun conformance, and rerun the
test page.**

## Tests

- `python -m pytest bridge/tests`: CRC, the SCPI and JSON drivers against the simulators (a restart and
  reconnect too), and the runner's rules (cleanup order, `call`, `$name`, `todo`, operator steps, Python steps,
  Abort running cleanup, an unreachable target skipping), and CAN (`test_can.py`: bit timing, host frames,
  protobuf with padding, the point and command language, and runs against the simulated adapter: echoes, refusals,
  confirm yes and no, two-frame commands, listen-only, and an unplugged adapter coming back). 18 tests. Run it with a
  Python that has pytest; the bridge's own `.venv` doesn't.
- `bridge/.venv/Scripts/python bridge/tests/server_check.py`: the WebSocket side as the page uses it, against the
  simulators (origin and pairing refusals, a script's `log()` reaching the page, Abort during an operator question,
  a CAN target's stop going out mid-test, and a page that disconnects mid-run and comes back). 17 checks.
- `tests/test.html`: the page's sync tests and the conformance check.

Everything so far has run against simulators only (the hosted page has paired with a real bridge, with no targets
behind it). The first hardware session should check: a real COM port appearing and disappearing with the supply,
Ctrl+C on Windows, and the real instruments' SCPI.

## Not yet

- USB instruments (USBTMC), sigrok logic analyzers, and debug probes. `script on bridge` steps can use them through
  `bridge.*` calls once a bench provides them; a call a bench doesn't provide fails, saying so.
- Stored runs, and a run record carrying the conditions it ran under.

The page itself never drives real hardware: it simulates, or it hands the run to the bridge. So a test that
energizes a load always runs in the bridge, where closing a tab can't skip its cleanup.
