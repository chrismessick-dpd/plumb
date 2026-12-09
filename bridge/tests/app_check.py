"""The reference app (contract/reference_app.py) against the contract, as a page would use it. Run with the bridge's
own Python:  bridge/.venv/Scripts/python bridge/tests/app_check.py

Every packet the app sends must be valid by the schema; its described target must be a valid target that goes
text -> JSON -> text unchanged; and pair, targets, command, watch, stop, an unknown packet, and bye behave as
docs/app-contract.md says.
"""
import asyncio
import importlib.util
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
from websockets.asyncio.client import connect  # noqa: E402

from plumb_bridge import contract, lang  # noqa: E402

spec = importlib.util.spec_from_file_location('reference_app', os.path.join(HERE, '..', '..', 'contract', 'reference_app.py'))
ref = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ref)

FAILS, INVALID = [], []


def ok(cond, name, detail=''):
    print(('PASS ' if cond else 'FAIL ') + name + ('' if cond else ': ' + str(detail)), flush=True)
    if not cond:
        FAILS.append(name)


async def until(ws, pred, timeout=5):
    async def loop():
        while True:
            m = json.loads(await ws.recv())
            if contract.validate(m):
                INVALID.append((m.get('type'), contract.validate(m)))
            if pred(m):
                return m
    try:
        return await asyncio.wait_for(loop(), timeout)
    except asyncio.TimeoutError:
        return None


async def main():
    port = 47691
    task = asyncio.get_running_loop().create_task(ref.main(port, '111222'))
    await asyncio.sleep(0.5)
    url = 'ws://127.0.0.1:%d' % port
    async with connect(url, origin='http://localhost:8774') as ws:
        await ws.send(json.dumps({'type': 'pair', 'token': '000000'}))
        ok((await until(ws, lambda m: True) or {}).get('type') == 'unpaired', 'a wrong code is refused')
    async with connect(url, origin='http://localhost:8774') as ws:
        await ws.send(json.dumps({'type': 'pair', 'token': '111222'}))
        hi = await until(ws, lambda m: m['type'] == 'hello')
        ok(hi and hi['contract'] == 1 and hi['capabilities'] == [], 'hello: contract 1, no extra capabilities', hi)
        d = await until(ws, lambda m: m['type'] == 'describe')
        t = d and d['targets'][0]
        ok(t and not contract.validate(t, 'target'), 'its described target is a valid target', t and contract.validate(t, 'target'))
        txt = contract.target_text(t)
        back = contract.targets_of(lang.parse_defs(txt))[0]
        # confirm and stop have no text form outside CAN wires yet (an open question), so they're set aside here.
        bare = dict(t, commands=[{k: v for k, v in c.items() if k not in ('confirm', 'stop')} for c in t['commands']])
        ok(back == bare and contract.target_text(back) == txt, 'and goes text -> JSON -> text unchanged (but for stop)', txt)

        await ws.send(json.dumps({'type': 'targets', 'id': 1, 'targets': [t]}))
        r = await until(ws, lambda m: m['type'] == 'reach')
        ok(r and r['targets'] == {'DIM': {'state': 'ready'}}, 'targets is answered with reach', r)
        await ws.send(json.dumps({'type': 'command', 'id': 2, 'target': 'DIM', 'command': 'power', 'args': {'state': 'on'}}))
        await ws.send(json.dumps({'type': 'command', 'id': 3, 'target': 'DIM', 'command': 'set_level', 'args': {'level': 75}}))
        r = await until(ws, lambda m: m['type'] == 'result' and m['id'] == 3)
        ok(r and r['ok'], 'commands go out', r)
        await ws.send(json.dumps({'type': 'command', 'id': 4, 'target': 'DIM', 'command': 'set_level', 'args': {'level': 140}}))
        r = await until(ws, lambda m: m['type'] == 'result' and m['id'] == 4)
        ok(r and not r['ok'] and '0 to 100' in r['error'], 'a bad value comes back as a failed result', r)
        await ws.send(json.dumps({'type': 'watch', 'points': ['DIM.power', 'DIM.state'], 'rate': 10}))
        tl = await until(ws, lambda m: m['type'] == 'telemetry')
        ok(tl and tl['values'] == {'DIM.power': 45.0, 'DIM.state': 'ON'}, 'watch streams the points asked for', tl)
        await ws.send(json.dumps({'type': 'stop', 'id': 5, 'target': 'DIM'}))
        r = await until(ws, lambda m: m['type'] == 'result' and m['id'] == 5)
        tl = await until(ws, lambda m: m['type'] == 'telemetry')
        ok(r and r['ok'] and tl['values']['DIM.state'] == 'OFF', 'stop turns it off', (r, tl))
        await ws.send(json.dumps({'type': 'watch', 'points': []}))
        await ws.send(json.dumps({'type': 'load', 'bench': {'id': 'b', 'name': 'b', 'script': ''}, 'targets': [t]}))
        e = await until(ws, lambda m: m['type'] == 'error')
        ok(e and 'load' in e['msg'], 'a packet it does not take is answered with error', e)
        await ws.send(json.dumps({'type': 'bye'}))
        b = await until(ws, lambda m: m['type'] == 'bye')
        ok(b is not None, 'bye is answered with bye')
    await asyncio.wait_for(task, 3)
    ok(task.done(), 'and the app exits')
    ok(not INVALID, 'every packet the app sent is valid by the schema', INVALID[:3])
    print('%d failed' % len(FAILS))
    return 1 if FAILS else 0


if __name__ == '__main__':
    sys.exit(asyncio.run(main()))
