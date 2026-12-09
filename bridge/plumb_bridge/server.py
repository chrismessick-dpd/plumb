"""The bridge's link to the Plumb page: a WebSocket on this PC only (127.0.0.1), for Plumb's own pages, after pairing.

Who may connect, since the bridge runs tests (and their Python) on this PC:
  - it listens on 127.0.0.1 only, so nothing on the network reaches it;
  - a browser must come from Plumb's own origin (the hosted page, or a local server on 8774 or 8771), so another
    website open in the same browser can't drive it;
  - the page must give the pairing code the bridge prints when it starts (kept in bridge/.pairing, so a page pairs
    once and stays paired until the file is deleted).
The bridge never fetches a bench itself: the page sends the bench it shows, and the bridge runs exactly that text.

Messages, JSON both ways:
  page → bridge: hello {token}, load {bench: {id, name, defs, script}}, run {ids, hash}, abort, answer {id, value},
                 attach (try the targets again)
  bridge → page: ready {version, targets}, loaded {hash, targets}, the runner's events (log, step, test, current,
                 run), ask {id, msg, choices}, error {msg}
A page that closes doesn't stop a run: the run carries on (only Abort or Ctrl+C stops it, and cleanup still runs),
and a page that comes back gets the run's events so far and any question still waiting.
"""
import asyncio
import hashlib
import json
import os
import secrets
import signal
import threading

from websockets.exceptions import ConnectionClosed

from . import __version__
from .runner import Abort, Runner

PORT = 47615
ORIGINS = {'https://chrismessick-dpd.github.io', 'http://localhost:8774', 'http://127.0.0.1:8774',
           'http://localhost:8771', 'http://127.0.0.1:8771'}
HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def say(text):
    """The console: never lets a character the console can't show (→, µ, °) break a run."""
    try:
        print(text, flush=True)
    except Exception:
        try:
            print(text.encode('ascii', 'replace').decode(), flush=True)
        except Exception:
            pass


def bench_hash(defs, script):
    return hashlib.sha256((defs + '\n\u0000\n' + script).encode('utf-8')).hexdigest()


def pairing_code():
    p = os.path.join(HERE, '.pairing')
    if os.path.exists(p):
        code = open(p).read().strip()
        if code:
            return code
    code = '%06d' % secrets.randbelow(10 ** 6)
    open(p, 'w').write(code)
    return code


def load_station():
    p = os.path.join(HERE, 'station.json')
    return json.load(open(p, encoding='utf-8')) if os.path.exists(p) else {}


class Bridge:
    def __init__(self, code, station):
        self.code, self.station = code, station
        self.client = None
        self.runner, self.bench, self.hash = None, None, None
        self.run_task = None
        self.events = []             # the current run's events, replayed to a page that reconnects
        self.asks, self.next_ask = {}, 1
        self.loop, self.loop_thread = None, None
        self.watching, self.watch_task = False, None
        self.last_targets = {}

    # ------------------------------------------------------------ to the page
    async def send(self, msg):
        c = self.client
        if c:
            try:
                await c.send(json.dumps(msg, default=str))
            except Exception:
                pass

    def emit(self, ev):
        if self.loop and threading.get_ident() != self.loop_thread:
            self.loop.call_soon_threadsafe(self.emit, ev)
            return
        if self.run_task:
            self.events.append(ev)
            if len(self.events) > 5000:
                del self.events[:1000]
        self.loop.create_task(self.send(ev))
        if ev['type'] == 'log':
            say('[%s] %s' % (ev['kind'], ev['text']))

    async def operator(self, msg, choices):
        i = self.next_ask
        self.next_ask += 1
        fut = asyncio.get_running_loop().create_future()
        self.asks[i] = (fut, {'type': 'ask', 'id': i, 'msg': msg, 'choices': choices})
        await self.send(self.asks[i][1])
        try:
            return await fut
        finally:
            self.asks.pop(i, None)
            await self.send({'type': 'ask-done', 'id': i})

    # ------------------------------------------------------------ from the page
    async def targets(self):
        if not self.runner:
            return {}
        names = sorted(self.runner.defs['targets'])
        missing = await self.runner.attach(names)
        out = {}
        for n in names:
            i = self.runner.ifaces.get(n)
            waiting = bool(i is not None and getattr(i, 'connected', True) is False)
            out[n] = {'ok': n not in missing, 'waiting': waiting,
                      'reason': missing.get(n, '') or ('Waiting for the device: not connected yet (a test powers it up)' if waiting else '')}
        self.last_targets = out
        return out

    async def handle(self, m):
        t = m.get('type')
        if t == 'load':
            b = m.get('bench') or {}
            defs, script = b.get('defs', ''), b.get('script', '')
            h = bench_hash(defs, script)
            if self.run_task and not self.run_task.done():
                if h != self.hash:
                    return await self.send({'type': 'error', 'msg': 'A run is going on another copy of the bench; it loads when the run ends'})
            else:
                if self.runner:
                    self.runner.close()
                self.runner = Runner(defs, script, station=self.station, emit=self.emit, operator=self.operator)
                self.bench, self.hash = b, h
            await self.send({'type': 'loaded', 'hash': self.hash, 'name': b.get('name', ''), 'targets': await self.targets(), 'stops': self.stops()})
        elif t == 'attach':
            await self.send({'type': 'targets', 'targets': await self.targets()})
        elif t == 'run':
            if not self.runner:
                return await self.send({'type': 'error', 'msg': 'Load a bench first'})
            if m.get('hash') != self.hash:
                return await self.send({'type': 'error', 'msg': 'The bench changed since it was loaded; it loads again before a run'})
            if self.run_task and not self.run_task.done():
                return await self.send({'type': 'error', 'msg': 'A run is already going'})
            self.events = []
            self.run_task = asyncio.get_running_loop().create_task(self.runner.run(m.get('ids') or None))
        elif t == 'watch':
            self.watching = bool(m.get('on', True))
            if self.watching and (self.watch_task is None or self.watch_task.done()):
                self.watch_task = self.loop.create_task(self.watch_loop())
        elif t == 'command':
            # On their own: a command may wait on the operator, whose answer comes in on this same connection.
            self.loop.create_task(self.command(m))
        elif t == 'stop':
            self.loop.create_task(self.stop(m))
        elif t == 'abort':
            if self.runner:
                self.runner.abort()
                if not self.runner.in_cleanup:
                    for i, (fut, _) in list(self.asks.items()):
                        if not fut.done():
                            fut.set_exception(Abort('Aborted'))
        elif t == 'answer':
            a = self.asks.get(m.get('id'))
            if a and not a[0].done():
                a[0].set_result(m.get('value'))

    async def command(self, m):
        """A command sent by hand from the page's Bench or Telemetry tab (not during a run)."""
        rid = m.get('id')
        if not self.runner:
            return await self.send({'type': 'command-result', 'id': rid, 'error': 'Load a bench first'})
        if self.run_task and not self.run_task.done():
            return await self.send({'type': 'command-result', 'id': rid, 'error': 'A run is going; commands wait until it ends'})
        try:
            r = await self.runner.send_command(str(m.get('text', '')), None)
            await self.send({'type': 'command-result', 'id': rid, 'value': r})
        except Exception as e:
            await self.send({'type': 'command-result', 'id': rid, 'error': str(e)})

    def stops(self):
        """{target: [command]}: the commands that make a target safe (CAN `stop`, no parameters): the page's red buttons."""
        out = {}
        r = self.runner
        if not r:
            return out
        from .can import compile_commands
        for name, t in r.defs['targets'].items():
            iface = t.get('iface') or {}
            if iface.get('type') != 'usb' or (iface.get('parts') or [''])[0] != 'gsusb':
                continue
            for c in t['commands'].values():
                try:
                    if not c['params'] and all(x['stop'] for x in compile_commands(c['wire'])):
                        out.setdefault(name, []).append(c['name'])
                except Exception:
                    pass
        return out

    async def stop(self, m):
        """The page's stop button: sends a target's stop commands at once, even while a test runs, and never asks."""
        name, rid = m.get('target'), m.get('id')
        cmds = self.stops().get(name) or []
        if not cmds:
            return await self.send({'type': 'command-result', 'id': rid, 'error': '%s has no stop command' % name})
        out, err = [], None
        for c in cmds:
            try:
                out.append(str(await self.runner.send_command('%s.%s' % (name, c), None)))
            except Exception as e:
                err = '%s.%s: %s' % (name, c, e)
        await self.send({'type': 'command-result', 'id': rid, 'error': err} if err else {'type': 'command-result', 'id': rid, 'value': ', '.join(out)})

    async def watch_loop(self):
        """Live values for the page, four times a second while it watches. A device that streams is read from what
        it already sent, at no cost; an instrument that must be asked (SCPI, a serial line) is asked once a second,
        and not at all while a test runs, so the page never gets between a test and its instrument."""
        tick = 0
        while self.watching and self.client:
            r = self.runner
            if r:
                running = bool(self.run_task and not self.run_task.done())
                values, errors = {}, {}
                for name, t in r.defs['targets'].items():
                    i = r.ifaces.get(name)
                    for k, p in t['telemetry'].items():
                        ref = name + '.' + k
                        if i is None:
                            errors[ref] = 'not reachable'
                            continue
                        try:
                            if hasattr(i, 'peek'):
                                v = i.peek(p)
                            elif running or tick % 4:
                                continue
                            else:
                                v = await asyncio.to_thread(i.read, p)
                            values[ref] = int(v) if isinstance(v, bool) else v
                        except Exception as e:
                            errors[ref] = str(e)
                await self.send({'type': 'tlm', 'values': values, 'errors': errors})
                status = {n: dict(self.last_targets.get(n, {'ok': False, 'reason': 'not reachable'}),
                                  waiting=getattr(r.ifaces[n], 'connected', True) is False,
                                  reason=('Waiting for the device: not connected yet (a test powers it up)'
                                          if getattr(r.ifaces[n], 'connected', True) is False else ''), ok=True)
                          if n in r.ifaces else self.last_targets.get(n, {'ok': False, 'waiting': False, 'reason': 'not reachable'})
                          for n in r.defs['targets']}
                if status != self.last_targets:
                    self.last_targets = status
                    await self.send({'type': 'targets', 'targets': status})
            tick += 1
            await asyncio.sleep(0.25)

    async def connection(self, ws):
        origin = ws.request.headers.get('Origin')
        if origin not in ORIGINS:
            await ws.close(4403, 'This page may not use the bench bridge')
            return
        try:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 10))
        except Exception:
            return
        if hello.get('type') != 'hello' or not secrets.compare_digest(str(hello.get('token', '')), self.code):
            await ws.send(json.dumps({'type': 'unpaired'}))
            await ws.close(4401, 'Pairing code needed')
            return
        old, self.client = self.client, ws
        if old:
            await old.close(4000, 'Another page took over the bridge')
        running = bool(self.run_task and not self.run_task.done())
        await self.send({'type': 'ready', 'version': __version__, 'running': running, 'hash': self.hash,
                         'bench': (self.bench or {}).get('id'), 'targets': await self.targets() if self.runner and not running else {}})
        if running:
            for ev in list(self.events):
                await self.send(ev)
        for _, (_, ask) in list(self.asks.items()):
            await self.send(ask)
        try:
            async for raw in ws:
                try:
                    await self.handle(json.loads(raw))
                except Exception as e:
                    await self.send({'type': 'error', 'msg': str(e)})
        except ConnectionClosed:
            pass                            # the page closed, or another page took over: nothing to report
        finally:
            if self.client is ws:
                self.client = None
                self.watching = False


async def serve(port=PORT):
    from websockets.asyncio.server import serve as ws_serve
    code = pairing_code()
    station = load_station()
    b = Bridge(code, station)
    b.loop, b.loop_thread = asyncio.get_running_loop(), threading.get_ident()
    print('Plumb bench bridge %s on ws://127.0.0.1:%d' % (__version__, port), flush=True)
    print('Pairing code: %s  (enter it once in Plumb: Bench bridge, Pair)' % code, flush=True)
    if station:
        print('Station addresses (station.json): ' + ', '.join('%s=%s' % kv for kv in station.items()), flush=True)
    stop = asyncio.get_running_loop().create_future()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            asyncio.get_running_loop().add_signal_handler(sig, lambda: stop.done() or stop.set_result(None))
        except (NotImplementedError, RuntimeError):
            pass
    async with ws_serve(b.connection, '127.0.0.1', port, max_size=2 ** 22):
        try:
            await stop
        except asyncio.CancelledError:
            pass
        finally:
            await shutdown(b)


async def shutdown(b):
    """Ctrl+C: a run that's going is aborted and its cleanup runs before the bridge exits."""
    if b.run_task and not b.run_task.done():
        print('Stopping: aborting the run, then cleanup …', flush=True)
        b.runner.abort()
        for _, (fut, _) in list(b.asks.items()):
            if not fut.done():
                fut.set_result(False)
        try:
            await asyncio.wait_for(b.run_task, 60)
        except Exception:
            pass
    if b.runner:
        b.runner.close()
