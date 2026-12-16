# CAN targets (WebUSB, read in the page)

A board on a CAN FD bus is a target like any other, with an interface line, telemetry, and commands. Its interface
is a gs_usb (candleLight) USB-CAN adapter. Unlike every other interface, **the page reads it itself** over WebUSB:
the bench bridge isn't needed, and isn't used even when connected. Chris's decision (2026-12-09): CAN stays in the
page over WebUSB, with no Python and nothing to install; the bridge has no CAN driver.

The code is in `assets/gsusb.js` (the gs_usb protocol over WebUSB) and `assets/canlink.js` (links, the query
language, protobuf). The tests are `tests/canlink.html`, against the simulated adapter in `tests/fake-gsusb.js`.

## Why the page, and what that costs

Plumb's rule is that the page never drives hardware: it simulates, or it hands the run to the bridge, so a closed tab
can't skip a cleanup. Reading a CAN bus breaks no part of that rule. The adapter is a vendor-class USB device that
Chrome reaches with no driver install, so WebUSB is the shortest path.

**Sending breaks the rule, on purpose and fenced.** A CAN target can send commands from the page: Plumb is a
prototype, and a hand-driven bench needed commands before the bridge has a gs_usb driver. The cost is real. A
command that switches something on stays on if the tab closes, unless the board times it out itself. So:
- a target sends only if its interface line says `send=on`;
- the card's **Arm sending** must be on, and it turns off at every Disconnect;
- a command marked `confirm` asks the operator every time, showing the frame;
- a command marked `stop` is a red button on the card. It sends without arming and never asks, so making the board
  safe is one click.

Disconnect doesn't send the stop command: leaving something on is a choice the operator can make.

**Runs.** A run whose tests use only CAN targets runs in the page, bridge or no bridge. A test that needs both a CAN
target and one the bridge reaches goes to the bridge with the rest of the run, where its CAN steps fail: the bridge
can't reach the adapter.

## The interface line

```
interface usb gsusb [SERIAL][/CHANNEL] [NOMINAL/DATA] [stale=2.5s] [send=on]
interface usb gsusb /0 1000000/2000000 send=on
```

| Part | What it means |
| --- | --- |
| `SERIAL` | The adapter's USB serial number. Leave it out to use the only adapter attached. |
| `/CHANNEL` | The adapter channel, 0 by default. |
| `NOMINAL/DATA` | Arbitration and data bit rates. 1 Mbit/s and 2 Mbit/s by default; CAN FD with bit-rate switching is always on. |
| `stale=` | How old the latest frame may be before a point reads as no answer. The default is 2.5 s. |
| `send=on` | The target may send commands (see below). Without it, it only listens. |

**Connect** is on the target's card. The first time, Chrome's chooser lists the gs_usb adapters (`1d50:606f` and
the others Linux's driver knows); after that the page finds the same adapter itself.

Connect starts the channel as candleLight expects:
1. The host-format request.
2. DEVICE_CONFIG (the channel count).
3. BT_CONST, then BT_CONST_EXT (the clock and the timing limits).
4. An exact timing solved from the adapter's own clock, with an 80 % sample point and SJW equal to phase seg 2. A
   40 MHz clock gives 40 tq at 1 Mbit/s and 20 tq at 2 Mbit/s.
5. Reset, nominal timing, data timing, then start in FD mode.

**Disconnect** puts the channel back in reset. The channel runs in normal mode, not listen-only, so it ACKs the
board. On a two-node bench, listen-only would leave the board's frames unacknowledged and its error counters
climbing.

Only one program can hold an adapter at a time. If another tool has it, Connect fails, saying so.

**Several targets on one adapter.** Boards on one CAN network can all be reached through any one adapter on it, so a
bench may have a target per board, each on the same adapter and channel (the same serial, or the only adapter
attached). The first target to connect opens the channel; the others join it, and it closes when the last one
disconnects. Every frame goes to every target on the channel, and each reads only its own ids. Each keeps its own
fences: its own Connect, its own Arm sending, and its own seq counts, so arming one board's card never arms another's.
The card says "adapter shared with …" while others are on it. A target asking for other bit rates than the open
channel's is refused, naming the targets on it. Two channels of one adapter at once aren't supported yet (each
channel claims the whole adapter today). An example, two made-up nodes behind one adapter:

```
target NODE_A "Controller, node 1"
  interface usb gsusb /0 1000000/2000000 send=on
  telemetry state - "can 0x181 pb 2 enum IDLE|RUN|FAULT"
target NODE_B "Controller, node 2"
  interface usb gsusb /0 1000000/2000000 send=on
  telemetry state - "can 0x182 pb 2 enum IDLE|RUN|FAULT"
```

**The first 50 ms after the start are dropped.** A bench board's candleLight adapter released frames heard after the
previous close in a burst right after the next start (seen 2026-12-09: a heartbeat counter from the last session came
first, so `count` and `age` lied for a moment). Frames in the first 50 ms after the start are dropped
(`GsUsb.quietMs`); a real frame dropped there comes round again in its next cycle.

## Telemetry: points name a frame and a field

A CAN board streams; nothing is asked. The link keeps the latest frame of every id, so a read costs nothing and
never waits.

```
telemetry NAME UNIT "can ID QUERY" [yellow A..B] [red A..B]
```

`ID` is the arbitration id in hex. Ids up to 0x7FF are standard; above that, extended. `QUERY` is one of:

| Query | Reads |
| --- | --- |
| `age` | seconds since the latest frame with that id (never stale; use it with a limit for liveness) |
| `count` | frames seen with that id since Connect |
| `byte N [MODS]` | byte N of the payload |
| `pb F[.G…][[i]] [AS] [MODS]` | field F of the payload read as protobuf, nested by `.G`; `[i]` is entry i of a repeated field, packed or not (a number) |

`AS` is one of:
- nothing: unsigned;
- `sint`: zigzag;
- `bit N`: 0 or 1;
- `enum A|B|C`: the name at that value;
- `text`: bytes as UTF-8;
- `hex`: bytes in hex, or a number as `0x%08x`.

MODS, in any order after the field:

| Mod | What it does |
| --- | --- |
| `÷D`, `×D` | scale a number (`×0.001` for a raw value in mV, shown in V) |
| `when F[.G]=V` | take the value only from frames whose field F[.G] is V (an absent field reads 0), and hold it between them: for a frame that pages its contents, one page per frame. The held value goes stale like a frame does. |
| `invalid N` | the raw value N means no reading: it reads as no answer, not as a number |

Give a point its base unit and scale into it (`telemetry current0 A "can 0x2A0 pb 9.3[0] when 9.2=0 ×0.0025 invalid
4095"`), so a check like `check NODE.current0 < 500 mA` compares like with like. A `when` point is registered with its
link at Connect, so the link files each page's frames as they arrive.

**Protobuf without a schema.**
- **Padding.** Payloads are often zero-padded up to the next CAN FD length. A payload is read as sent, then trimmed
  of the padding, then grown back a byte at a time, so a message whose last real byte is 0x00 still reads.
- **Absent fields.** proto3 leaves out a field at its default, so an absent field reads 0 (or `""`).
- **Unknown fields.** These are skipped.
- **Mistakes.** A point whose query can't be read is listed on the card and in the bench's error count.

**Staleness.** A point whose frame is older than `stale=` reads as no answer: "No frames with id 0x… for 3.1 s".
`wait until` polls through that, and `check` fails.

## Commands

```
command NAME params "can ID pb F=V … [echo ID seq F result F enum A|B|C ok B [cause F enum …]] [confirm] [stop]"
command go n=0..7 "can 0x321 pb 1=#seq 3=3 4s={n} echo 0x123 seq 1 result 8 enum NONE|DONE|NO ok DONE confirm"
```

The fields to encode:
- `F=V`: an unsigned field;
- `Fs=V`: a zigzag (`sint32`) field;
- `F=#seq`: the next sequence number;
- `{param}`: a command parameter, filled in as usual.

Fields at 0 aren't encoded (proto3). The frame goes out as CAN FD with bit-rate switching. A send waits up to 1 s
for the adapter's echo, which means the frame went on the bus (another node ACKed it).

**Echo.** Many boards answer a command in a state frame they publish. `echo ID seq F result F …` names that frame:
- **The seq.** `#seq` is one past the seq the board last published in field `seq` (or one past the last seq sent
  answered on that frame, if that's higher). With no state frame yet, the command is refused, except a `stop`. A board
  that answers on two frames (a controller's and a subsystem's, say) has each counted on its own.
- **The wait.** The command waits up to 1 s for a frame `ID` whose `seq` field is the one sent.
- **The answer.** It returns the `result` field's name when that's the `ok` name (`DONE · seq 7`). Otherwise it
  fails with the name and, if the board gave one, the `cause`: `NO (cause: hot) · seq 7`.

`enum` after `result F` or `cause F` names the values; `-` marks a value with no name.

**Several frames.** Join frames with `then`, as in `can … echo … then can … echo … confirm`:
- they go in order, each waiting for its own echo;
- the first refusal stops the rest, and the error names the frame (`Frame 1 of 2: …`);
- one confirm covers them all, showing every frame;
- a command counts as `stop` only if every frame is.

**Marks.** These are at the end of the frame text:
- `confirm`: the operator says yes before every send. The dialog shows the command and its frame. It also carries the
  target's stop button, since it covers the card.
- `stop`: sent without arming, never asks, and shown as a red button on the card when it takes no parameters.

The card shows the last frame sent and its answer under Connect. The log shows each send (`→`) and answer (`←`).
A command step in a script sends the same way: arming and `confirm` apply there too.

## Simulation

A CAN target isn't simulated by the page's simulated bench, and its chip there reads `NAME · USB`. To try a
bench with no hardware, connect its link to a stand-in adapter from the DevTools console:

```js
PlumbCan.link('BRD').connect(cfg, device)
```

Here `device` is anything with the WebUSB device methods; `tests/fake-gsusb.js` is an example.

## Not yet

- Cleanups that survive a closed tab: a command that switches something on stays on if the tab closes, unless the
  board times it out.
- Tests that need both a CAN target and a bridge target in one run (see *Runs* above).
- Both channels of one adapter at once (several targets on one channel work: see *The interface line*), and
  sharing in the bench bridge's CAN fallback, which still opens an adapter per target.
- Stored traces of the raw frames.
