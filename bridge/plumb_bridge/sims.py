"""Simulated instruments and devices, so the bridge runs end to end with no bench.

    ScpiPsuSim       a bench supply speaking SCPI on a TCP port (OUTP, VOLT, CURR, MEAS:VOLT?, MEAS:CURR?)
    JsonCrcDevice    a device streaming {JSON}|CRC-16 telemetry over TCP, answering commands with acks; the
                     behavior is a model object, so a bench can bring its own (ThermostatModel is the made-up demo)

A device reached at socket://127.0.0.1:PORT looks to the bridge exactly like one on a COM port. A model's
`reboot()` drops the connection and refuses new ones for a while, as a board restarting off USB would.
"""
import socket
import threading
import time

from .ifaces import frame, unframe


class _Server:
    def __init__(self, port, host='127.0.0.1'):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind((host, port))
        self.sock.listen(4)
        self.port = self.sock.getsockname()[1]
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._accept, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def close(self):
        self.stop.set()
        try:
            self.sock.close()
        except OSError:
            pass

    def _accept(self):
        while not self.stop.is_set():
            try:
                c, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(c,), daemon=True).start()


class ScpiPsuSim(_Server):
    """A supply with a resistive load (`load_ohms`, or a callable for a load that changes) and a current limit."""

    def __init__(self, port=0, load_ohms=400.0):
        super().__init__(port)
        self.on, self.v, self.ilim, self.load = False, 0.0, 3.0, load_ohms

    def out(self):
        if not self.on:
            return 0.0, 0.0
        r = self.load() if callable(self.load) else self.load
        i = self.v / r if r > 0 else self.ilim
        if i > self.ilim:                       # constant current: the voltage sags
            return self.ilim * r, self.ilim
        return self.v, i

    def _serve(self, c):
        f = c.makefile('rwb', buffering=0)
        try:
            for raw in f:
                cmd = raw.decode().strip()
                u = cmd.upper()
                if u.startswith('OUTP '):
                    self.on = u.split()[1] in ('ON', '1')
                elif u.startswith('VOLT '):
                    self.v = float(cmd.split()[1])
                elif u.startswith('CURR '):
                    self.ilim = float(cmd.split()[1])
                elif u == 'MEAS:VOLT?':
                    f.write(b'%.4f\n' % self.out()[0])
                elif u == 'MEAS:CURR?':
                    f.write(b'%.5f\n' % self.out()[1])
                elif u == '*IDN?':
                    f.write(b'Plumb,SimPSU,0,1.0\n')
        except OSError:
            pass
        finally:
            c.close()


class JsonCrcDevice(_Server):
    """Streams model.telemetry() every `period` s to the connected host, and answers each command line."""

    def __init__(self, model, port=0, period=0.01):
        super().__init__(port)
        self.model, self.period, self.client, self.down_until, self.lock = model, period, None, 0.0, threading.Lock()
        model.device = self
        threading.Thread(target=self._stream, daemon=True).start()

    def reboot(self, off_for=1.5):
        """Drop off USB and come back: the connection closes and new ones are refused until the board is up."""
        self.down_until = time.monotonic() + off_for
        c, self.client = self.client, None
        if c:
            try:
                c.shutdown(socket.SHUT_RDWR)
                c.close()
            except OSError:
                pass

    def _serve(self, c):
        if time.monotonic() < self.down_until:
            c.close()
            return
        with self.lock:
            if self.client:
                try:
                    self.client.close()
                except OSError:
                    pass
            self.client = c
        buf = b''
        try:
            while True:
                chunk = c.recv(4096)
                if not chunk:
                    break
                buf += chunk
                while b'\n' in buf:
                    line, _, buf = buf.partition(b'\n')
                    obj = unframe(line)
                    if not isinstance(obj, dict):
                        continue
                    ack = self.model.command(obj)
                    if ack is not None:
                        self.send(ack)
        except OSError:
            pass
        finally:
            if self.client is c:
                self.client = None
            try:
                c.close()
            except OSError:
                pass

    def send(self, obj):
        c = self.client
        if c:
            try:
                with self.lock:
                    c.sendall(frame(obj))
            except OSError:
                pass

    def _stream(self):
        while not self.stop.is_set():
            t = time.monotonic()
            if time.monotonic() >= self.down_until:
                self.model.tick()
                if self.client:
                    self.send(self.model.telemetry())
                    for s in self.model.streams():
                        self.send(s)
            time.sleep(max(0.0, self.period - (time.monotonic() - t)))


class ThermostatModel:
    """The made-up Smart Thermostat's main board (Acme Climate), for the demo and the bridge's own tests."""

    def __init__(self):
        self.device = None
        self.boot = time.monotonic()
        self.setpoint, self.temp, self.relays, self.fault = 21.0, 22.5, [0, 0], 0

    def tick(self):
        self.temp += (self.setpoint - self.temp) * 0.001

    def telemetry(self):
        return {'elapsedSec': round(time.monotonic() - self.boot, 3), 'state': 'RUN', 'temp': round(self.temp, 2),
                'setpoint': self.setpoint, 'relay1': self.relays[0], 'relay2': self.relays[1], 'rail_3v3': 3.301,
                'faultFlags': self.fault}

    def streams(self):
        return []

    def command(self, m):
        t, i = m.get('cmd'), m.get('id')
        ok = lambda msg='': {'ack': i, 'status': 'success', 'msg': msg}  # noqa: E731
        if t == 'ping':
            return ok('pong')
        if t == 'setPoint':
            self.setpoint = float(m.get('t', self.setpoint))
            return ok()
        if t == 'relay':
            self.relays[int(m.get('n', 1)) - 1] = 1 if str(m.get('state')) in ('on', '1') else 0
            return ok()
        if t == 'reboot':
            self.boot = time.monotonic() + 1.0
            self.device.reboot(1.0)
            return None
        return None        # unknown: silence, as many devices do


# ---------------------------------------------------------------- a gs_usb adapter and a CAN node, simulated
def pb_encode(fields):
    """{field: int} → protobuf bytes (varints; negative ints as zigzag sint32 when given as ('s', v))."""
    out = bytearray()

    def varint(v):
        v &= 0xFFFFFFFFFFFFFFFF
        while v > 0x7F:
            out.append((v & 0x7F) | 0x80)
            v >>= 7
        out.append(v)
    for f, v in sorted(fields.items()):
        if isinstance(v, tuple):
            v = ((v[1] << 1) ^ (v[1] >> 31)) & 0xFFFFFFFF
        if v == 0:
            continue
        varint(f << 3)
        varint(v)
    return bytes(out)


class SimUsbTimeout(Exception):
    """What a pyusb read raises on a timeout (the driver checks the word "timeout")."""


class _Intf:
    bInterfaceClass, bInterfaceNumber = 0xFF, 0


class FakeGsUsb:
    """A gs_usb adapter on one 40 MHz CAN FD channel, with a node on the bus. Answers the control requests a channel
    opens with, echoes every frame sent once the node "ACKs" it, and passes it to the node. `unplug()` takes it off
    USB: the next read fails, as a real one does."""

    def __init__(self, node):
        import queue
        self.node, self.q, self.requests = node, queue.Queue(), []
        self.running, self.gone = False, False
        node.adapters.append(self)

    def get_active_configuration(self):
        return [_Intf()]

    def set_configuration(self):
        pass

    def ctrl_transfer(self, rtype, req, value, index, data_or_len):
        if self.gone:
            raise OSError('No such device (it may have been disconnected)')
        self.requests.append(req)
        lim = lambda t1, t2, sjw: [1, t1, 1, t2, sjw, 1, 1024, 1]  # noqa: E731
        if rtype & 0x80:
            n = data_or_len
            if req == 5:
                return bytes([0, 0, 0, 0]) + bytes(8)
            if req == 4:
                return (b''.join(x.to_bytes(4, 'little') for x in [(1 << 8) | (1 << 10), 40000000] + lim(256, 128, 128)))[:n]
            if req == 11:
                return (b''.join(x.to_bytes(4, 'little') for x in [(1 << 8) | (1 << 10), 40000000] + lim(256, 128, 128) + lim(32, 16, 16)))[:n]
            return bytes(n)
        if req == 2:
            self.running = int.from_bytes(bytes(data_or_len)[:4], 'little') == 1
        return len(data_or_len)

    def write(self, ep, data, timeout):
        if self.gone:
            raise OSError('No such device (it may have been disconnected)')
        data = bytes(data)
        if self.running and self.node.powered:
            self.q.put(data)                                    # the echo: the frame reached the bus
            can_id = int.from_bytes(data[4:8], 'little') & 0x1FFFFFFF
            dlc_len = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64][data[8] & 15]
            self.node.received(can_id, data[12:12 + dlc_len])
        return len(data)

    def read(self, ep, n, timeout):
        import queue
        if self.gone:
            raise OSError('No such device (it may have been disconnected)')
        try:
            return self.q.get(timeout=timeout / 1000)
        except queue.Empty:
            raise SimUsbTimeout('Operation timed out') from None

    def put_frame(self, can_id, payload):
        if not self.running:
            return
        n = next(l for l in [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64] if l >= len(payload))
        dlc = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64].index(n)
        self.q.put((0xFFFFFFFF).to_bytes(4, 'little') + can_id.to_bytes(4, 'little') + bytes([dlc, 0, 2 | 4, 0])
                   + payload + bytes(n - len(payload)))

    def unplug(self):
        self.gone, self.running = True, False


class ThermostatNode:
    """The made-up Smart Thermostat's relay node on a CAN FD bus (node 0x23). Every 100 ms it publishes its state on
    0x0A3: {1 seq, 2 mode (0 IDLE, 1 RUN), 3 relay mask, 4 result of the last command (1 DONE, 2 REFUSED), 5 cause
    (1 not_running, 2 bad_relay), 6 temperature in 0.1 °C}, zero-padded to the CAN FD length. Commands come on 0x0E3:
    {1 seq, 2 verb (1 stop, 2 relay on, 3 relay off, 4 run), 3 relay (sint)}; it answers by publishing the command's
    seq at once. A relay turns on only while running."""

    STATE, COMMAND = 0x0A3, 0x0E3

    def __init__(self):
        self.adapters, self.powered = [], True
        self.seq, self.mode, self.relays, self.result, self.cause, self.temp = 0, 0, 0, 0, 0, 215
        self.stop = threading.Event()
        threading.Thread(target=self._publish, daemon=True).start()

    def state(self):
        return pb_encode({1: self.seq, 2: self.mode, 3: self.relays, 4: self.result, 5: self.cause, 6: self.temp})

    def _send_state(self):
        if not self.powered:
            return
        p = self.state()
        for a in [a for a in self.adapters if not a.gone]:        # every adapter on the bus hears it
            a.put_frame(self.STATE, p + bytes(12 - len(p)) if len(p) < 12 else p)

    def _publish(self):
        while not self.stop.is_set():
            self._send_state()
            time.sleep(0.1)

    def received(self, can_id, payload):
        if can_id != self.COMMAND:
            return
        from .can import pb_padded
        f = pb_padded(payload)
        val = lambda k: f[k][1] if k in f else 0  # noqa: E731
        verb, relay = val(2), val(3)
        relay = (relay >> 1) ^ -(relay & 1)
        self.seq = val(1)
        self.result, self.cause = 1, 0
        if verb == 1:
            self.mode, self.relays = 0, 0
        elif verb == 4:
            self.mode = 1
        elif verb in (2, 3):
            if not 0 <= relay < 2:
                self.result, self.cause = 2, 2
            elif verb == 2 and self.mode != 1:
                self.result, self.cause = 2, 1
            elif verb == 2:
                self.relays |= 1 << relay
            else:
                self.relays &= ~(1 << relay)
        self._send_state()
