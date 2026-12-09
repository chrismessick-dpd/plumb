r"""A reference app for Plumb's app contract (docs/app-contract.md, contract/plumb-app.schema.json): a made-up lamp
dimmer, simulated, in one file, with nothing from Plumb imported. Copy it to wrap a real device or a vendor's tool.

    python contract/reference_app.py [--port 47620] [--code 123456]

Needs only the websockets package (the bench bridge's .venv has it). To start it from a Plumb page's link, list it once:

    python bridge/run.py add-app dimmer --port 47620 --title "Lamp dimmer (reference app)" -- python C:\path\to\reference_app.py

What it does, packet by packet: after the page's pair with the right code it says hello (no extra capabilities) and
describes its one target, DIM; a targets packet naming DIM is answered with reach; command sets the level or the power;
watch streams the points asked for; stop turns the lamp off; bye ends it.
"""
import argparse
import asyncio
import json
import secrets
import time

from websockets.asyncio.server import serve

ORIGINS = {'https://chrismessick-dpd.github.io', 'http://localhost:8774', 'http://127.0.0.1:8774',
           'http://localhost:8771', 'http://127.0.0.1:8771'}

# The app's own target, as contract JSON. wire and query are the app's business; Plumb only hands them back.
TARGET = {
    'contract': 1, 'name': 'DIM', 'title': 'Lamp dimmer (reference app)', 'interface': {'kind': 'app', 'args': ['dimmer', '47620'], 'options': {}},
    'commands': [
        {'name': 'power', 'params': [{'name': 'state', 'type': 'choice', 'choices': ['on', 'off']}], 'wire': 'power', 'returns': None},
        {'name': 'set_level', 'params': [{'name': 'level', 'type': 'number', 'min': 0, 'max': 100, 'unit': '%'}], 'wire': 'level', 'returns': None},
        {'name': 'off', 'params': [], 'wire': 'off', 'returns': None, 'stop': True},
    ],
    'telemetry': [
        {'name': 'level', 'unit': '%', 'query': 'level'},
        {'name': 'power', 'unit': 'W', 'query': 'watts', 'yellow': [None, 50], 'red': [None, 60]},
        {'name': 'state', 'unit': '', 'query': 'state'},
    ],
}


class Dimmer:
    """The simulated device: a 60 W lamp whose draw follows its level."""
    def __init__(self):
        self.on, self.level = False, 0.0

    def read(self, query):
        return {'level': self.level, 'watts': round(0.6 * self.level if self.on else 0.0, 2),
                'state': 'ON' if self.on else 'OFF'}[query]

    def command(self, wire, args):
        if wire == 'power':
            self.on = args['state'] == 'on'
        elif wire == 'level':
            v = args['level']
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 <= v <= 100:
                raise ValueError('level is a number from 0 to 100 %')
            self.level = float(v)
        elif wire == 'off':
            self.on = False
        return None


class App:
    def __init__(self, code):
        self.code, self.dev, self.ws, self.served = code, Dimmer(), None, False
        self.points, self.rate, self.stream = [], 4, None
        self.done = asyncio.Event()

    async def send(self, m):
        if self.ws:
            await self.ws.send(json.dumps(m))

    async def telemetry(self):
        while self.points and self.ws:
            values, errors = {}, {}
            for ref in self.points:
                tn, _, k = ref.partition('.')
                p = next((x for x in TARGET['telemetry'] if x['name'] == k), None)
                if tn != 'DIM' or not p:
                    errors[ref] = 'not a point of this app'
                elif not self.served:
                    errors[ref] = 'not reachable'
                else:
                    values[ref] = self.dev.read(p['query'])
            await self.send({'type': 'telemetry', 't': round(time.monotonic(), 3), 'values': values, 'errors': errors})
            await asyncio.sleep(1 / max(0.2, min(20, self.rate)))

    async def handle(self, m):
        t = m.get('type')
        if t == 'targets':
            names = [x.get('name') for x in m.get('targets', [])]
            self.served = 'DIM' in names
            reach = {n: ({'state': 'ready'} if n == 'DIM' else {'state': 'no', 'reason': 'This app serves only DIM'}) for n in names}
            await self.send({'type': 'reach', 'id': m.get('id'), 'targets': reach})
        elif t in ('command', 'stop'):
            rid = m.get('id')
            try:
                if m.get('target') != 'DIM':
                    raise ValueError('No target %s here' % m.get('target'))
                if t == 'stop':
                    cmds = [c for c in TARGET['commands'] if c.get('stop')]
                else:
                    cmds = [c for c in TARGET['commands'] if c['name'] == m.get('command')]
                    if not cmds:
                        raise ValueError('DIM has no command %s' % m.get('command'))
                args = m.get('args') or {}
                for c in cmds:
                    missing = [p['name'] for p in c['params'] if p['name'] not in args]
                    if missing:
                        raise ValueError('%s needs %s' % (c['name'], ', '.join(missing)))
                    choice = next((p for p in c['params'] if p['type'] == 'choice' and args[p['name']] not in p['choices']), None)
                    if choice:
                        raise ValueError('%s is one of %s' % (choice['name'], ', '.join(choice['choices'])))
                    self.dev.command(c['wire'], args)
                await self.send({'type': 'result', 'id': rid, 'ok': True, 'value': None})
            except Exception as e:
                await self.send({'type': 'result', 'id': rid, 'ok': False, 'error': str(e)})
        elif t == 'watch':
            self.points, self.rate = list(m.get('points') or []), m.get('rate') or 4
            if self.points and (self.stream is None or self.stream.done()):
                self.stream = asyncio.get_running_loop().create_task(self.telemetry())
        elif t == 'bye':
            await self.send({'type': 'bye', 'reason': 'Asked to stop'})
            self.done.set()
        elif t != 'answer':
            await self.send({'type': 'error', 'msg': 'This app does not take %s packets' % json.dumps(t), **({'about': m['id']} if 'id' in m else {})})

    async def connection(self, ws):
        if ws.request.headers.get('Origin') not in ORIGINS:
            return await ws.close(4403, 'This page may not use this app')
        try:
            first = json.loads(await asyncio.wait_for(ws.recv(), 10))
        except Exception:
            return
        if first.get('type') != 'pair' or not secrets.compare_digest(str(first.get('token', '')), self.code):
            await ws.send(json.dumps({'type': 'unpaired'}))
            return await ws.close(4401, 'Pairing code needed')
        old, self.ws = self.ws, ws
        if old:
            await old.close(4000, 'Another page took over')
        await self.send({'type': 'hello', 'app': 'reference-dimmer', 'version': '1.0', 'contract': 1, 'capabilities': []})
        await self.send({'type': 'describe', 'targets': [TARGET]})
        try:
            async for raw in ws:
                try:
                    await self.handle(json.loads(raw))
                except Exception as e:
                    await self.send({'type': 'error', 'msg': str(e)})
        except Exception:
            pass
        finally:
            if self.ws is ws:
                self.ws, self.points = None, []


async def main(port, code):
    app = App(code)
    async with serve(app.connection, '127.0.0.1', port) as srv:
        print('Reference app (lamp dimmer) on ws://127.0.0.1:%d; pairing code %s' % (srv.sockets[0].getsockname()[1], code), flush=True)
        await app.done.wait()


if __name__ == '__main__':
    a = argparse.ArgumentParser()
    a.add_argument('--port', type=int, default=47620)
    a.add_argument('--code', default='%06d' % secrets.randbelow(10 ** 6))
    o = a.parse_args()
    asyncio.run(main(o.port, o.code))
