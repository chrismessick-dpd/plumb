"""The bridge's WebSocket side, against the simulators, as the page uses it. Run with the bridge's own Python:

    bridge/.venv/Scripts/python bridge/tests/server_check.py      (bridge/.venv/bin/python elsewhere)

Checks, in the app contract's packets (docs/app-contract.md): Origin and pairing refusals; hello and reach; every
packet the bridge sends is valid by the schema, and one that isn't is refused; a command and live telemetry; a
script's log() reaching the page; Abort during an operator question (the test aborts, its cleanup runs, the page is
told the question is gone); a page that disconnects mid-run and comes back (the run carries on, its events replay, a
waiting question is asked again); and bye.
"""
import asyncio
import json
import os
import sys
import threading

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

from websockets.asyncio.client import connect  # noqa: E402
from websockets.asyncio.server import serve  # noqa: E402

from plumb_bridge import contract, lang  # noqa: E402
from plumb_bridge.server import Bridge  # noqa: E402
from plumb_bridge.sims import JsonCrcDevice, ScpiPsuSim, ThermostatModel  # noqa: E402

ORIGIN = 'http://localhost:8774'
CODE = '424242'
FAILS = []


def ok(cond, name, detail=''):
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ': ' + str(detail)), flush=True)
    if not cond:
        FAILS.append(name)


INVALID = []          # packets from the bridge that the schema refuses


async def recv_until(ws, pred, timeout=15):
    seen = []
    async def loop():
        while True:
            m = json.loads(await ws.recv())
            if contract.validate(m):
                INVALID.append((m.get('type'), contract.validate(m)))
            seen.append(m)
            if pred(m):
                return m
    try:
        return await asyncio.wait_for(loop(), timeout), seen
    except asyncio.TimeoutError:
        return None, seen


async def hello(port):
    ws = await connect('ws://127.0.0.1:%d' % port, origin=ORIGIN)
    await ws.send(json.dumps({'type': 'pair', 'token': CODE}))
    return ws


async def load(ws, defs, script):
    targets = contract.targets_of(lang.parse_defs(defs))
    await ws.send(json.dumps({'type': 'load', 'bench': {'id': 'b', 'name': 'b', 'script': script}, 'targets': targets, 'pageServed': ['PAGE']}))
    m, _ = await recv_until(ws, lambda m: m['type'] == 'loaded')
    r, _ = await recv_until(ws, lambda m: m['type'] == 'reach')
    return m, r


async def main():
    psu, dev = ScpiPsuSim().start(), JsonCrcDevice(ThermostatModel()).start()
    defs = '''target PSU "Supply"
  interface lan 127.0.0.1:%d scpi
  command output state=on|off "OUTP {state}"
  telemetry current A "MEAS:CURR?"
target MAIN "Board"
  interface serial socket://127.0.0.1:%d json-crc16
  telemetry state - "field state"
target LATER "A board not on USB yet"
  interface serial socket://127.0.0.1:1 json-crc16
  telemetry state - "field state"
target PAGE "A CAN node the page serves over WebUSB"
  interface usb gsusb sim send=on
  telemetry mode - "can 0x0A3 pb 2 enum IDLE|RUN"
target NODE "A CAN node on the simulated adapter"
  interface usb gsusb sim send=on
  telemetry mode - "can 0x0A3 pb 2 enum IDLE|RUN"
  command run "can 0x0E3 pb 1=#seq 2=4 echo 0x0A3 seq 1 result 4 enum NONE|DONE|REFUSED ok DONE"
  command stop "can 0x0E3 pb 1=#seq 2=1 echo 0x0A3 seq 1 result 4 enum NONE|DONE|REFUSED ok DONE stop"
''' % (psu.port, dev.port)
    script = '''suite S
  group G
    test L-01 Logs from Python
      script
        log('hello from python')
    test A-01 Abort while asking
      PSU.output on
      ask "Waiting forever?"
      cleanup
        PSU.output off
    test S-01 Stopped mid-test
      wait until NODE.mode == "IDLE" within 3 s
      NODE.run
      wait 3 s
    test D-01 Survives a disconnect
      wait 2 s
      ask "Still there?"
      check MAIN.state == "RUN"
'''
    b = Bridge(CODE, {})
    b.loop, b.loop_thread = asyncio.get_running_loop(), threading.get_ident()
    async with serve(b.connection, '127.0.0.1', 0) as srv:
        port = srv.sockets[0].getsockname()[1]

        try:
            async with connect('ws://127.0.0.1:%d' % port, origin='https://elsewhere.example') as ws:
                await ws.recv()
            ok(False, 'another origin is refused')
        except Exception as e:
            ok('4403' in str(e), 'another origin is refused', e)
        async with connect('ws://127.0.0.1:%d' % port, origin=ORIGIN) as ws:
            await ws.send(json.dumps({'type': 'pair', 'token': '000000'}))
            ok(json.loads(await ws.recv())['type'] == 'unpaired', 'a wrong pairing code is refused')

        ws = await hello(port)
        hi, _ = await recv_until(ws, lambda m: m['type'] == 'hello')
        ok(hi is not None and hi['contract'] == 1 and hi['capabilities'] == ['runner', 'can'], 'paired: hello names the contract, the runner, and CAN', hi)
        loaded, reach = await load(ws, defs, script)
        t = reach['targets']
        ok(t['MAIN']['state'] == 'ready', 'a connected device reads as ready', t['MAIN'])
        ok(t['LATER']['state'] == 'waiting', 'a device not on USB yet reads as waiting, not missing', t['LATER'])
        ok(t['PAGE']['state'] == 'no' and 'page' in t['PAGE'].get('reason', '') and 'PAGE' not in b.runner.ifaces,
           'a target the page serves is never opened by the bridge, and reads no', (t['PAGE'], list(b.runner.ifaces)))

        await ws.send(json.dumps({'type': 'command', 'id': 5, 'target': 'PSU', 'command': 'output'}))
        bad, _ = await recv_until(ws, lambda m: m['type'] == 'error')
        ok(bad and 'needs args' in bad['msg'] and bad.get('about') == 5, 'a packet the schema refuses is answered with error', bad)
        await ws.send(json.dumps({'type': 'command', 'id': 6, 'target': 'PSU', 'command': 'output', 'args': {'state': 'on'}}))
        res, _ = await recv_until(ws, lambda m: m['type'] == 'result' and m['id'] == 6)
        ok(res and res['ok'] and psu.on, 'a contract command goes out', res)
        await ws.send(json.dumps({'type': 'command', 'id': 7, 'target': 'PSU', 'command': 'output', 'args': {'state': 'sideways'}}))
        res, _ = await recv_until(ws, lambda m: m['type'] == 'result' and m['id'] == 7)
        ok(res and not res['ok'] and 'one of on, off' in res['error'], 'a bad argument comes back as a failed result', res)
        await ws.send(json.dumps({'type': 'watch', 'points': ['MAIN.state'], 'rate': 4}))
        tlm, _ = await recv_until(ws, lambda m: m['type'] == 'telemetry' and 'MAIN.state' in m['values'])
        ok(tlm and set(tlm['values']) == {'MAIN.state'}, 'watch streams only the points asked for', tlm)
        await ws.send(json.dumps({'type': 'watch', 'points': []}))
        await ws.send(json.dumps({'type': 'stop', 'id': 8, 'target': 'PSU'}))
        res, _ = await recv_until(ws, lambda m: m['type'] == 'result' and m['id'] == 8)
        ok(res and not res['ok'] and 'no stop command' in res['error'], 'stop on a target with none says so', res)

        await ws.send(json.dumps({'type': 'run', 'ids': ['L-01'], 'hash': loaded['hash']}))
        end, seen = await recv_until(ws, lambda m: m['type'] == 'run' and m['state'] == 'ended')
        ok(any(m['type'] == 'log' and m['text'] == 'hello from python' for m in seen), "a script's log() reaches the page")

        await ws.send(json.dumps({'type': 'run', 'ids': ['A-01'], 'hash': loaded['hash']}))
        ask, _ = await recv_until(ws, lambda m: m['type'] == 'ask')
        await ws.send(json.dumps({'type': 'abort'}))
        end, seen = await recv_until(ws, lambda m: m['type'] == 'run' and m['state'] == 'ended')
        ok(end and end['results'].get('A-01') == 'aborted', 'Abort ends a test waiting on a question', end)
        ok(any(m['type'] == 'ask-done' and m['id'] == ask['id'] for m in seen), 'the page is told the question is gone')
        ok(any(m['type'] == 'log' and 'OUTP off' in m['text'] for m in seen) and not psu.on, 'its cleanup ran')

        await ws.send(json.dumps({'type': 'run', 'ids': ['S-01'], 'hash': loaded['hash']}))
        await recv_until(ws, lambda m: m['type'] == 'log' and m['text'].startswith('NODE →'))   # NODE.run went out
        await ws.send(json.dumps({'type': 'stop', 'id': 9, 'target': 'NODE'}))
        res, _ = await recv_until(ws, lambda m: m['type'] == 'result' and m['id'] == 9)
        ok(res and res['ok'] and 'DONE' in str(res.get('value')), 'a CAN stop goes out while a test is running', res)
        ok(b.run_task is not None and not b.run_task.done(), 'the test was still running when it did')
        end, _ = await recv_until(ws, lambda m: m['type'] == 'run' and m['state'] == 'ended')
        ok(end and end['results'].get('S-01') == 'pass', 'and the test carries on', end)

        await ws.send(json.dumps({'type': 'run', 'ids': ['D-01'], 'hash': loaded['hash']}))
        await recv_until(ws, lambda m: m['type'] == 'test' and m['result']['verdict'] == 'running')
        await ws.close()                                   # the page goes away mid-test
        await asyncio.sleep(2.5)                           # the run reaches its question meanwhile
        ws = await hello(port)
        ready, seen = await recv_until(ws, lambda m: m['type'] == 'ask')
        ok(any(m['type'] == 'hello' and m['running'] for m in seen), 'a returning page hears a run is going')
        ok(any(m['type'] == 'step' for m in seen), "and gets the run's events so far")
        ok(ready is not None and ready['msg'] == 'Still there?', 'and the waiting question again', ready)
        await ws.send(json.dumps({'type': 'answer', 'id': ready['id'], 'value': True}))
        end, _ = await recv_until(ws, lambda m: m['type'] == 'run' and m['state'] == 'ended')
        ok(end and end['results'].get('D-01') == 'pass', 'and the run finishes', end)
        b.stop_future = asyncio.get_running_loop().create_future()
        await ws.send(json.dumps({'type': 'bye'}))
        bye, _ = await recv_until(ws, lambda m: m['type'] == 'bye')
        ok(bye is not None and b.stop_future.done(), 'bye from the page stops the bridge when no run is going', bye)
        ok(not INVALID, 'every packet the bridge sent is valid by the schema', INVALID[:3])
        await ws.close()
    if b.runner:
        b.runner.close()
    psu.close()
    dev.close()
    print('%d failed' % len(FAILS))
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
