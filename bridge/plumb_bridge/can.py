"""CAN targets: a board on a CAN FD bus, reached through a gs_usb (candleLight) USB-CAN adapter.

    interface usb gsusb [SERIAL][/CHANNEL] [NOMINAL/DATA] [stale=2.5s] [send=on]
        `interface usb gsusb /0 1000000/2000000`: the only gs_usb adapter attached, channel 0, CAN FD with bit-rate
        switching. Without send=on the target only listens. SERIAL `sim` is a simulated adapter with the made-up
        thermostat relay node on it (sims.ThermostatNode), for trying a bench with no hardware.
    telemetry NAME UNIT "can ID QUERY" [limits]
        ID is the arbitration id in hex (0x7FF and below standard, above extended). QUERY is one of:
          age                      seconds since the latest frame with that id (never stale)
          count                    frames seen with that id since the adapter opened
          byte N [MODS]            byte N of the payload
          pb F[.G…][[i]] [AS] [MODS]  field F of the payload read as protobuf, nested by .G, [i] an entry of a repeated
                                   field (packed or not); AS is nothing (unsigned), sint (zigzag), bit N, enum A|B|C,
                                   text, or hex
        MODS, in any order: ÷D and ×D scale a number; `when F[.G]=V` takes the value only from frames whose field F[.G]
        is V (absent reads 0) and holds it between them, for a frame that pages its contents; `invalid N` reads the raw
        value N as no reading.
    command NAME params "can ID pb F=V … [echo ID seq F result F enum A|B ok B [cause F enum …]] [confirm] [stop]"
        Fields: F=V unsigned, Fs=V zigzag, F=#seq the next sequence number. With an echo the board answers in a state
        frame: #seq is one past the seq it last published (or the last one sent answered on that frame, if higher), and the command waits
        up to 1 s for the frame carrying that seq, then returns the result's name when it's the ok one and fails with
        the result and cause otherwise. Frames join with "then": in order, each waiting for its echo.
          confirm   the operator says yes before every send (the runner asks; see runner.py)
          stop      the way to make the board safe: never asks (the page's stop button sends it)

A line-for-line port of the page-side prototype (gs_usb per candleLight_fw include/gs_usb.h and Linux's
drivers/net/can/usb/gs_usb.c: little endian, vendor requests to the vendor-class interface, bulk IN 0x81 and OUT
0x02). The bridge owns the adapter: one program at a time can claim it.
"""
import re
import threading
import time

from .ifaces import BridgeError, NoTelemetry

KNOWN_IDS = [(0x1D50, 0x606F), (0x1209, 0x2323), (0x1CD2, 0x606F), (0x16D0, 0x10B8)]
VENDOR_CLASS = 0xFF
EP_IN, EP_OUT = 0x81, 0x02
BREQ = {'HOST_FORMAT': 0, 'BITTIMING': 1, 'MODE': 2, 'BT_CONST': 4, 'DEVICE_CONFIG': 5, 'DATA_BITTIMING': 10, 'BT_CONST_EXT': 11}
HOST_FORMAT_LE = 0x0000BEEF
MODE_RESET, MODE_START = 0, 1
FEATURE_FD, FEATURE_BT_CONST_EXT = 1 << 8, 1 << 10
MODE_FLAG_FD = FEATURE_FD
FLAG_OVERFLOW, FLAG_FD, FLAG_BRS, FLAG_ESI = 1, 2, 4, 8
CAN_EFF_FLAG, CAN_RTR_FLAG, CAN_ERR_FLAG = 0x80000000, 0x40000000, 0x20000000
ECHO_ID_RX = 0xFFFFFFFF
HEADER_LEN = 12
BT_CONST_LEN, BT_CONST_EXT_LEN = 40, 72
RX_BUF_LEN = 512
SAMPLE_POINT_PERMILLE = 800
DLC_LEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64]
SEND_TIMEOUT = 1.0
ECHO_TIMEOUT = 1.0
SEQ_MAX = 0xFFFF
REQ_OUT = 0x41   # host to device, vendor, interface
REQ_IN = 0xC1    # device to host, vendor, interface


def u32(b, off):
    return int.from_bytes(b[off:off + 4], 'little')


def words(vals):
    return b''.join((v & 0xFFFFFFFF).to_bytes(4, 'little') for v in vals)


def parse_limits(b, off):
    k = ['tseg1_min', 'tseg1_max', 'tseg2_min', 'tseg2_max', 'sjw_max', 'brp_min', 'brp_max', 'brp_inc']
    return {name: u32(b, off + 4 * i) for i, name in enumerate(k)}


def parse_bt_const(b):
    """BT_CONST (40 bytes) or BT_CONST_EXT (72, adds the data-phase limits). None when short."""
    if len(b) < BT_CONST_LEN:
        return None
    return {'feature': u32(b, 0), 'fclk_can': u32(b, 4), 'nominal': parse_limits(b, 8),
            'data': parse_limits(b, 40) if len(b) >= BT_CONST_EXT_LEN else None}


def solve_bit_timing(fclk, bitrate, lim, sample_permille=SAMPLE_POINT_PERMILLE):
    """An exact timing from the adapter's clock: the smallest prescaler that divides it, the sample point as near
    sample_permille as the limits allow, SJW = phase_seg2. 40 MHz gives 40 tq (SJW 8) at 1 Mbit/s, 20 tq at 2."""
    if not bitrate or fclk % bitrate:
        return None
    ticks = fclk // bitrate
    inc = max(lim['brp_inc'], 1)
    brp = max(lim['brp_min'], 1)
    while brp <= lim['brp_max']:
        if ticks % brp == 0:
            tq = ticks // brp
            tseg2 = (tq * (1000 - sample_permille) + 500) // 1000
            tseg2 = min(max(tseg2, max(lim['tseg2_min'], 1)), lim['tseg2_max'])
            tseg1 = tq - 1 - tseg2
            if max(lim['tseg1_min'], 2) <= tseg1 <= lim['tseg1_max']:
                return {'prop_seg': 1, 'phase_seg1': tseg1 - 1, 'phase_seg2': tseg2,
                        'sjw': max(min(tseg2, lim['sjw_max']), 1), 'brp': brp}
        brp += inc
    return None


def timing_bytes(t):
    return words([t['prop_seg'], t['phase_seg1'], t['phase_seg2'], t['sjw'], t['brp']])


def encode_frame(can_id, ext, payload, echo_id, channel):
    """One host frame for the OUT endpoint: FD frames always take the full 76-byte layout (candleLight drops shorter
    FD transfers); the payload is zero-padded to the next CAN FD length."""
    if len(payload) > 64:
        raise BridgeError('A CAN FD payload is at most 64 bytes')
    n = next(l for l in DLC_LEN if l >= len(payload))
    head = words([echo_id, (can_id | CAN_EFF_FLAG) if ext else (can_id & 0x7FF)])
    return head + bytes([DLC_LEN.index(n), channel, FLAG_FD | FLAG_BRS, 0]) + bytes(payload) + bytes(64 - len(payload))


def decode_frame(b, channel):
    """One IN transfer → {'kind': 'frame'|'overflow'|'echo'|'error'|'other', …}, or None."""
    if len(b) < 11:
        return None
    echo_id, can_id, dlc, ch, flags = u32(b, 0), u32(b, 4), b[8], b[9], b[10]
    if ch != channel:
        return {'kind': 'other', 'channel': ch}
    if echo_id != ECHO_ID_RX:
        return {'kind': 'echo', 'echo_id': echo_id}
    payload = bytes(b[HEADER_LEN:])
    if can_id & CAN_ERR_FLAG:
        return {'kind': 'error', 'cls': can_id & 0x1FFFFFFF, 'data': (payload + bytes(8))[:8]}
    fd = bool(flags & FLAG_FD)
    n = DLC_LEN[dlc & 15] if fd else min(dlc, 8)
    if len(payload) < n:
        return None
    ext = bool(can_id & CAN_EFF_FLAG)
    frame = {'id': (can_id & 0x1FFFFFFF) if ext else (can_id & 0x7FF), 'ext': ext, 'data': payload[:n], 'fd': fd}
    return {'kind': 'overflow' if flags & FLAG_OVERFLOW else 'frame', 'frame': frame}


def describe_error(cls):
    names = [(1, 'tx-timeout'), (2, 'lost-arbitration'), (4, 'controller'), (8, 'protocol'), (0x10, 'transceiver'),
             (0x20, 'no-ack'), (0x40, 'bus-off'), (0x80, 'bus-error'), (0x100, 'restarted')]
    parts = [n for bit, n in names if cls & bit]
    return '+'.join(parts) if parts else 'error frame 0x%08X' % cls


# ---------------------------------------------------------------- the interface line, points, and commands
def parse_iface(parts):
    """`gsusb [SERIAL][/CHANNEL] [NOMINAL/DATA] [stale=2.5s] [send=on]` (parts after `usb`)."""
    o = {'serial': None, 'channel': 0, 'nominal': 1000000, 'data': 2000000, 'stale': 2.5, 'send': False}
    for p in parts[1:]:
        m = re.match(r'^stale=([\d.]+)(ms|s)?$', p)
        if m:
            o['stale'] = float(m.group(1)) / (1000 if m.group(2) == 'ms' else 1)
            continue
        m = re.match(r'^send=(on|off)$', p)
        if m:
            o['send'] = m.group(1) == 'on'
            continue
        m = re.match(r'^(\d+)/(\d+)$', p)
        if m:
            o['nominal'], o['data'] = int(m.group(1)), int(m.group(2))
            continue
        m = re.match(r'^([^/]*)(?:/(\d))?$', p)
        if m:
            if m.group(1):
                o['serial'] = m.group(1)
            if m.group(2) is not None:
                o['channel'] = int(m.group(2))
            continue
        raise BridgeError("Can't read %s on the interface line" % p)
    return o


def parse_id(s):
    m = re.match(r'^0x([0-9a-fA-F]+)$', s or '')
    if not m:
        raise BridgeError('A CAN id is hex, such as 0x123: %s' % s)
    i = int(m.group(1), 16)
    if i > 0x1FFFFFFF:
        raise BridgeError('CAN id out of range: %s' % s)
    return {'id': i, 'ext': i > 0x7FF}


def id_text(i):
    return '0x%X' % i


def compile_query(text):
    w = str(text).split()
    if len(w) < 3 or w[0] != 'can':
        raise BridgeError('A CAN point reads "can ID QUERY", such as "can 0x123 pb 1"')
    q = parse_id(w[1])
    i = 2

    def mods():
        """After the field: ÷D, ×D, when F[.G]=V, and invalid N, in any order."""
        nonlocal i
        q['div'], q['mul'], q['when'], q['invalid'] = 1, 1, None, None
        while i < len(w):
            m = re.match(r'^[÷/]([\d.]+)$', w[i])
            x = re.match(r'^[×*x]([\d.]+)$', w[i])
            if m:
                q['div'] = float(m.group(1))
                i += 1
            elif x:
                q['mul'] = float(x.group(1))
                i += 1
            elif w[i] == 'when':
                c = re.match(r'^(\d+(?:\.\d+)*)=(\d+)$', w[i + 1] if i + 1 < len(w) else '')
                if not c:
                    raise BridgeError('when takes a field and a value, such as when 9.2=1')
                q['when'] = ([int(f) for f in c.group(1).split('.')], int(c.group(2)))
                i += 2
            elif w[i] == 'invalid':
                v = w[i + 1] if i + 1 < len(w) else ''
                if not v.isdigit():
                    raise BridgeError('invalid takes the raw value that means no reading, such as invalid 4095')
                q['invalid'] = int(v)
                i += 2
            else:
                break
    if w[i] in ('age', 'count'):
        q['kind'] = w[i]
        i += 1
    elif w[i] == 'byte':
        q['kind'] = 'byte'
        q['byte'] = int(w[i + 1]) if i + 1 < len(w) and w[i + 1].isdigit() else -1
        i += 2
        if not 0 <= q['byte'] < 64:
            raise BridgeError('byte is 0 to 63')
        mods()
        if q['when']:
            raise BridgeError('when goes with pb points')
    elif w[i] == 'pb':
        q['kind'] = 'pb'
        pm = re.match(r'^(\d+(?:\.\d+)*)(?:\[(\d+)\])?$', w[i + 1] if i + 1 < len(w) else '')
        path = [int(x) for x in pm.group(1).split('.')] if pm else []
        if not path or any(not 1 <= f < 536870912 for f in path):
            raise BridgeError('pb takes a field number, such as pb 3, pb 9.1, or pb 9.3[2] (an entry of a repeated field)')
        q['path'] = path
        q['index'] = int(pm.group(2)) if pm.group(2) is not None else None
        i += 2
        q['as'] = 'uint'
        if i < len(w) and w[i] in ('sint', 'text', 'hex'):
            q['as'] = w[i]
            i += 1
        elif i < len(w) and w[i] == 'bit':
            q['as'] = 'bit'
            q['bit'] = int(w[i + 1]) if i + 1 < len(w) and w[i + 1].isdigit() else -1
            i += 2
            if not 0 <= q['bit'] < 64:
                raise BridgeError('bit is 0 to 63')
        elif i < len(w) and w[i] == 'enum':
            q['as'] = 'enum'
            q['names'] = (w[i + 1] if i + 1 < len(w) else '').split('|')
            i += 2
            if len(q['names']) < 2:
                raise BridgeError('enum lists names: enum OFF|ON')
        mods()
        if q['index'] is not None and q['as'] in ('text', 'hex'):
            raise BridgeError('An entry of a repeated field reads as a number')
    else:
        raise BridgeError('After the id: age, count, byte N, or pb F')
    if i < len(w):
        raise BridgeError("Can't read \"%s\"" % ' '.join(w[i:]))
    return q


class DecodeError(Exception):
    pass


def read_varint(b, pos):
    v, shift = 0, 0
    for _ in range(10):
        if pos[0] >= len(b):
            raise DecodeError('truncated varint')
        byte = b[pos[0]]
        pos[0] += 1
        v |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            return v & 0xFFFFFFFFFFFFFFFF
    raise DecodeError('varint too long')


class Fields(dict):
    """field → its last value, and `.all`: field → every occurrence in order (for repeated fields)."""

    def __init__(self):
        super().__init__()
        self.all = {}

    def __setitem__(self, f, v):
        super().__setitem__(f, v)
        self.all.setdefault(f, []).append(v)


def pb_fields(b):
    """field → its last value: (0, int) | (2, bytes) | (1 or 5, bytes). Tag 0, an unknown wire type, or anything
    truncated raises, which is how the padding is found."""
    out, pos = Fields(), [0]
    while pos[0] < len(b):
        key = read_varint(b, pos)
        f, wt = key >> 3, key & 7
        if f == 0:
            raise DecodeError('invalid tag 0')
        if wt == 0:
            out[f] = (0, read_varint(b, pos))
        elif wt == 2:
            n = read_varint(b, pos)
            if pos[0] + n > len(b):
                raise DecodeError('truncated field')
            out[f] = (2, bytes(b[pos[0]:pos[0] + n]))
            pos[0] += n
        elif wt in (1, 5):
            n = 8 if wt == 1 else 4
            if pos[0] + n > len(b):
                raise DecodeError('truncated field')
            out[f] = (wt, bytes(b[pos[0]:pos[0] + n]))
            pos[0] += n
        else:
            raise DecodeError('invalid wire type %d' % wt)
    return out


def pb_padded(b):
    """Read as sent; else trimmed of trailing zeros; else grown back a byte at a time (a last real byte of 0x00)."""
    try:
        return pb_fields(b)
    except DecodeError as raw:
        end = len(b)
        while end > 0 and b[end - 1] == 0:
            end -= 1
        last = raw
        for n in range(end, len(b)):
            try:
                return pb_fields(b[:n])
            except DecodeError as e:
                last = e
        raise BridgeError('Not protobuf: %s' % last)


def packed(occurrences):
    """A repeated varint field's entries: packed (one length-delimited run) or not (one occurrence each), or both."""
    out = []
    for wt, v in occurrences:
        if wt == 0:
            out.append(v)
        elif wt == 2:
            pos = [0]
            while pos[0] < len(v):
                out.append(read_varint(v, pos))
        else:
            raise BridgeError('Only varint repeated fields have entries here')
    return out


def pb_path(fields, path):
    """The value at a path (absent → None), and the fields object holding its last hop."""
    v = fields
    for k, f in enumerate(path):
        got = v.get(f)
        if got is None:
            return None, v
        if k == len(path) - 1:
            return got, v
        if got[0] != 2:
            raise BridgeError("Field %s isn't a message" % '.'.join(map(str, path[:k + 1])))
        v = pb_fields(got[1])
    return None, v


def pb_matches(fields, when):
    """Whether a frame's field at `when`'s path is its value (an absent field reads 0, as proto3 leaves it out)."""
    path, want = when
    got, _ = pb_path(fields, path)
    return (got[1] if got and got[0] == 0 else 0) == want


def pb_value(fields, q):
    if q.get('index') is not None:
        got, holder = pb_path(fields, q['path'])
        entries = packed(holder.all.get(q['path'][-1], [])) if got is not None else []
        path = '.'.join(map(str, q['path']))
        if q['index'] >= len(entries):
            raise BridgeError('Field %s has %d entries; no [%d]' % (path, len(entries), q['index']))
        return _number(entries[q['index']], q, path)
    v = fields
    for k, f in enumerate(q['path']):
        got = v.get(f)
        if got is None:
            v = None
            break
        if k == len(q['path']) - 1:
            v = got
            break
        if got[0] != 2:
            raise BridgeError("Field %s isn't a message" % '.'.join(map(str, q['path'][:k + 1])))
        v = pb_fields(got[1])
    path = '.'.join(map(str, q['path']))
    if q['as'] == 'hex' and v and v[0] == 0:
        return '0x%08x' % v[1]
    if q['as'] in ('text', 'hex'):
        if not v:
            return ''
        if v[0] == 0:
            raise BridgeError("Field %s isn't bytes" % path)
        return v[1].hex() if q['as'] == 'hex' else v[1].decode('utf-8', 'replace')
    if v and v[0] != 0:
        raise BridgeError("Field %s isn't a number" % path)
    return _number(v[1] if v else 0, q, path)


def _number(n, q, path):
    if q.get('invalid') is not None and n == q['invalid']:
        raise NoTelemetry('Field %s reads %d, which means no valid reading' % (path, n))
    if q['as'] == 'bit':
        return (n >> q['bit']) & 1
    if q['as'] == 'enum':
        names = q['names']
        return names[n] if n < len(names) else str(n)
    if q['as'] == 'sint':
        n &= 0xFFFFFFFF
        n = (n >> 1) ^ -(n & 1)
    mul, div = q.get('mul', 1), q.get('div', 1)
    return n if mul == 1 and div == 1 else n * mul / div


def compile_command(wire):
    w = str(wire).split()
    if len(w) < 3 or w[0] != 'can' or w[2] != 'pb':
        raise BridgeError('A CAN command reads "can ID pb F=V …"')
    c = dict(parse_id(w[1]), fields=[], echo=None, confirm=False, stop=False)
    i = 3
    while i < len(w) and w[i][:1].isdigit():
        m = re.match(r'^(\d+)(s?)=(#seq|[-+]?\d+|\{\w+\})$', w[i])
        if not m:
            raise BridgeError("Can't read field %s (F=V, or Fs=V for a signed value)" % w[i])
        if not 1 <= int(m.group(1)) < 536870912:
            raise BridgeError('Field number out of range: %s' % w[i])
        c['fields'].append({'f': int(m.group(1)), 'signed': bool(m.group(2)), 'v': m.group(3)})
        i += 1
    if not c['fields']:
        raise BridgeError('A CAN command encodes at least one field, such as 1=#seq')
    while i < len(w):
        k = w[i]
        i += 1
        if k == 'confirm':
            c['confirm'] = True
        elif k == 'stop':
            c['stop'] = True
        elif k == 'echo':
            if c['echo']:
                raise BridgeError('One echo per command')
            e = c['echo'] = dict(parse_id(w[i] if i < len(w) else ''), seq=0, result=0, names=None, ok=None, cause=0, causes=None)
            i += 1
            last = None

            def num(what):
                nonlocal i
                s = w[i] if i < len(w) else ''
                i += 1
                if not s.isdigit() or int(s) < 1:
                    raise BridgeError('%s takes a field number' % what)
                return int(s)
            while i < len(w) and w[i] in ('seq', 'result', 'cause', 'enum', 'ok'):
                kk = w[i]
                i += 1
                if kk == 'seq':
                    e['seq'] = num('seq')
                elif kk == 'result':
                    e['result'] = num('result')
                    last = 'names'
                elif kk == 'cause':
                    e['cause'] = num('cause')
                    last = 'causes'
                elif kk == 'enum':
                    if not last:
                        raise BridgeError('enum follows result F or cause F')
                    e[last] = (w[i] if i < len(w) else '').split('|')
                    i += 1
                else:
                    e['ok'] = w[i] if i < len(w) else None
                    i += 1
            if not e['seq'] or not e['result']:
                raise BridgeError('An echo names its seq and result fields: echo ID seq F result F …')
            if not e['names'] or e['ok'] is None:
                raise BridgeError("The echo's result needs enum NAMES and ok NAME")
            if e['ok'] not in e['names']:
                raise BridgeError("ok %s isn't one of the result names" % e['ok'])
            if not any(x['v'] == '#seq' for x in c['fields']):
                raise BridgeError('An echo matches on the seq sent: encode one field as F=#seq')
        else:
            raise BridgeError("Can't read \"%s\" (after the fields: echo …, confirm, stop)" % k)
    return c


def compile_commands(wire):
    parts = re.split(r'\s+then\s+', str(wire).strip())
    out = []
    for k, p in enumerate(parts):
        try:
            out.append(compile_command(p))
        except BridgeError as e:
            raise BridgeError(('Frame %d: %s' % (k + 1, e)) if len(parts) > 1 else str(e)) from None
    return out


def push_varint(out, v):
    v &= 0xFFFFFFFFFFFFFFFF
    while v > 0x7F:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    out.append(v)


def encode_fields(c, seq):
    out = []
    for x in c['fields']:
        if x['v'] == '#seq':
            v = seq
        else:
            try:
                v = int(x['v'])
            except ValueError:
                raise BridgeError('Field %d has no value (%s)' % (x['f'], x['v'])) from None
        if (x['signed'] and not -2147483648 <= v <= 2147483647) or (not x['signed'] and not 0 <= v <= 4294967295):
            raise BridgeError('Field %d is out of range: %d' % (x['f'], v))
        if v == 0:
            continue            # proto3: a default isn't sent
        push_varint(out, x['f'] << 3)
        push_varint(out, ((v << 1) ^ (v >> 31)) & 0xFFFFFFFF if x['signed'] else v)
    return bytes(out)


def frame_text(can_id, ext, payload):
    return ('ext ' if ext else '') + id_text(can_id) + ' [' + bytes(payload).hex() + ']'


def name_at(names, v):
    return names[v] if names and v < len(names) and names[v] != '-' else str(v)


# ---------------------------------------------------------------- the adapter
def find_adapters(serial=None):
    """gs_usb adapters on USB (pyusb with the bundled libusb), optionally by serial number."""
    import usb.core
    import libusb_package
    backend = libusb_package.get_libusb1_backend()
    found = []
    for vid, pid in KNOWN_IDS:
        for d in usb.core.find(find_all=True, idVendor=vid, idProduct=pid, backend=backend) or []:
            if serial:
                try:
                    if d.serial_number != serial:
                        continue
                except Exception:
                    continue
            found.append(d)
    return found


class GsUsbChannel:
    """One channel of an opened adapter. `dev` is a pyusb device (or a stand-in with ctrl_transfer, read, write).
    handlers: frame(f), error(cls, data, text), overflow(), closed(reason)."""

    def __init__(self, dev, channel=0, handlers=None):
        self.dev, self.channel, self.h = dev, channel, handlers or {}
        self.ifnum, self.running, self.timing = 0, False, None
        self.next_echo, self.echo_wait, self.lock = 0, {}, threading.Lock()
        self.thread = None

    def _out(self, req, value, data):
        self.dev.ctrl_transfer(REQ_OUT, req, value, self.ifnum, data)

    def _in(self, req, value, n):
        return bytes(self.dev.ctrl_transfer(REQ_IN, req, value, self.ifnum, n))

    def open(self, nominal=1000000, data=2000000):
        d, ch = self.dev, self.channel
        try:
            cfg = d.get_active_configuration()
        except Exception:
            d.set_configuration()
            cfg = d.get_active_configuration()
        intf = next((i for i in cfg if i.bInterfaceClass == VENDOR_CLASS), None)
        self.ifnum = intf.bInterfaceNumber if intf is not None else 0
        try:
            import usb.core
            import usb.util
            if isinstance(d, usb.core.Device):
                usb.util.claim_interface(d, self.ifnum)
        except ImportError:
            pass
        except Exception as e:
            raise BridgeError("Could not claim the adapter's USB interface %d (in use by another program, such as a "
                              "browser tab or awawa?): %s" % (self.ifnum, e)) from None
        self._out(BREQ['HOST_FORMAT'], 1, words([HOST_FORMAT_LE]))
        dc = self._in(BREQ['DEVICE_CONFIG'], 1, 12)
        if len(dc) < 4:
            raise BridgeError('short DEVICE_CONFIG reply')
        channels = dc[3] + 1
        if ch >= channels:
            raise BridgeError('the adapter has %d channel(s); channel %d does not exist' % (channels, ch))
        basic = parse_bt_const(self._in(BREQ['BT_CONST'], ch, BT_CONST_LEN))
        if not basic:
            raise BridgeError('short BT_CONST reply')
        if not basic['feature'] & FEATURE_FD or not basic['feature'] & FEATURE_BT_CONST_EXT:
            raise BridgeError('the adapter is not CAN FD capable (no FD or BT_CONST_EXT feature)')
        ext = parse_bt_const(self._in(BREQ['BT_CONST_EXT'], ch, BT_CONST_EXT_LEN))
        if not ext or not ext['data']:
            raise BridgeError('BT_CONST_EXT has no data-phase limits')
        nbt = solve_bit_timing(ext['fclk_can'], nominal, ext['nominal'])
        if not nbt:
            raise BridgeError('no exact %d bit/s timing from a %d Hz clock' % (nominal, ext['fclk_can']))
        dbt = solve_bit_timing(ext['fclk_can'], data, ext['data'])
        if not dbt:
            raise BridgeError('no exact %d bit/s data timing from a %d Hz clock' % (data, ext['fclk_can']))
        self.timing = {'fclk': ext['fclk_can'], 'nominal': nbt, 'data': dbt, 'nominal_bps': nominal, 'data_bps': data}
        self._out(BREQ['MODE'], ch, words([MODE_RESET, 0]))
        self.drained = self._drain()
        self._out(BREQ['BITTIMING'], ch, timing_bytes(nbt))
        self._out(BREQ['DATA_BITTIMING'], ch, timing_bytes(dbt))
        self._out(BREQ['MODE'], ch, words([MODE_START, MODE_FLAG_FD]))
        self.drained += self._drain(after_start=True)
        self.running = True
        self.thread = threading.Thread(target=self._reader, name='gs_usb reader', daemon=True)
        self.thread.start()
        return self.timing

    DRAIN_AFTER_START = 0.05             # s

    def _drain(self, after_start=False):
        """Read off what the adapter held from before this open, so a fresh connection counts only what the bus sends
        now. On a bench board's candleLight (2026-12-09), frames heard after the last close come out in a burst right after
        the next start, so this runs before the start (until the queue is empty) and after it (for a fixed 50 ms, which
        a live bus never lets go empty). A real frame dropped here comes round again. Returns how many were dropped."""
        n = 0
        end = time.monotonic() + self.DRAIN_AFTER_START
        for _ in range(512):
            if after_start and time.monotonic() >= end:
                break
            try:
                b = self.dev.read(EP_IN, RX_BUF_LEN, 10)
            except Exception:
                if after_start:
                    continue             # a timeout: keep listening until the window closes
                break                    # before the start: the queue is empty
            if not b:
                break
            n += 1
        return n

    def _reader(self):
        while self.running:
            try:
                b = self.dev.read(EP_IN, RX_BUF_LEN, 100)
            except Exception as e:
                if 'timeout' in type(e).__name__.lower() or 'timed out' in str(e).lower() or 'timeout' in str(e).lower():
                    continue
                if self.running:
                    self.running = False
                    self._fail_echoes('The adapter left USB')
                    if self.h.get('closed'):
                        self.h['closed'](str(e))
                return
            if b:
                self._handle(bytes(b))

    def _handle(self, b):
        r = decode_frame(b, self.channel)
        if not r:
            return
        if r['kind'] in ('frame', 'overflow'):
            if r['kind'] == 'overflow' and self.h.get('overflow'):
                self.h['overflow']()
            if self.h.get('frame'):
                self.h['frame'](r['frame'])
        elif r['kind'] == 'error':
            if self.h.get('error'):
                self.h['error'](r['cls'], r['data'], describe_error(r['cls']))
        elif r['kind'] == 'echo':
            with self.lock:
                ev = self.echo_wait.pop(r['echo_id'], None)
            if ev:
                ev.set()

    def _fail_echoes(self, why):
        with self.lock:
            waits, self.echo_wait = list(self.echo_wait.values()), {}
        for ev in waits:
            ev.why = why
            ev.set()

    def send(self, can_id, ext, payload):
        """One frame; returns when the adapter echoes it (it reached the bus: another node ACKed it)."""
        if not self.running:
            raise BridgeError("The adapter's channel isn't running")
        ev = threading.Event()
        ev.why = None
        with self.lock:
            echo_id = self.next_echo
            self.next_echo = (self.next_echo + 1) % 64
            self.echo_wait[echo_id] = ev
        try:
            self.dev.write(EP_OUT, encode_frame(can_id, ext, payload, echo_id, self.channel), int(SEND_TIMEOUT * 1000))
        except Exception as e:
            with self.lock:
                self.echo_wait.pop(echo_id, None)
            raise BridgeError('USB send: %s' % e) from None
        if not ev.wait(SEND_TIMEOUT):
            with self.lock:
                self.echo_wait.pop(echo_id, None)
            raise BridgeError("The adapter didn't put the frame on the bus within 1 s (no ACK, bus off, or the board unpowered?)")
        if ev.why:
            raise BridgeError(ev.why)

    def close(self):
        was = self.running
        self.running = False
        self._fail_echoes('Disconnected')
        if was:
            try:
                self._out(BREQ['MODE'], self.channel, words([MODE_RESET, 0]))
            except Exception:
                pass
        if self.thread:
            self.thread.join(1)
        try:
            import usb.util
            usb.util.release_interface(self.dev, self.ifnum)
            usb.util.dispose_resources(self.dev)
        except Exception:
            pass


_SIM_NODE = None


class CanTarget:
    """A target behind a gs_usb adapter. Like the JSON device, it never fails to open: an adapter that isn't on USB
    yet (a board the bench supply powers) is waited for, and `connected` says which."""

    def __init__(self, name, parts, open_device=None, telemetry=None):
        self.name = name
        self.cfg = parse_iface(parts)
        self.open_device = open_device or self._find
        self.ch, self.dev = None, None
        self.frames = {}                 # id → {'data', 't', 'n', 'fields', 'err'}
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.seq, self.connected, self.err, self.bus = 0, False, None, None
        self.seqs = {}   # the last seq sent, by the frame that echoes it (a board answering on two frames counts each)
        self.stop, self.thread = threading.Event(), None
        self.queries = {}
        self.held = {}                   # query text → (value or exception, time): `when` points, between frames
        for p in (telemetry or {}).values():  # compiled now, so a `when` point sees every matching frame
            try:
                self._query(p['query'])
            except BridgeError:
                pass

    # ---- the adapter, kept open
    def _find(self):
        if self.cfg['serial'] == 'sim':               # the simulated adapter and node, for trying a bench with none
            from .sims import FakeGsUsb, ThermostatNode
            global _SIM_NODE
            if _SIM_NODE is None:
                _SIM_NODE = ThermostatNode()
            return FakeGsUsb(_SIM_NODE)
        found = find_adapters(self.cfg['serial'])
        if not found:
            raise BridgeError('No gs_usb adapter on USB' + (' with serial %s' % self.cfg['serial'] if self.cfg['serial'] else ''))
        if len(found) > 1 and not self.cfg['serial']:
            raise BridgeError('%d gs_usb adapters on USB: name one by its serial on the interface line' % len(found))
        return found[0]

    def open(self):
        if self.thread is None:
            self.stop.clear()
            self.thread = threading.Thread(target=self._keep, name='can ' + self.name, daemon=True)
            self.thread.start()
        deadline = time.monotonic() + 1.0
        while not self.connected and time.monotonic() < deadline:
            time.sleep(0.02)

    def _keep(self):
        while not self.stop.is_set():
            if self.ch is None:
                try:
                    dev = self.open_device()
                    ch = GsUsbChannel(dev, self.cfg['channel'], {
                        'frame': self._frame, 'error': self._error, 'closed': self._closed})
                    ch.open(self.cfg['nominal'], self.cfg['data'])
                    with self.cond:
                        self.frames, self.held, self.dev, self.ch, self.connected, self.err = {}, {}, dev, ch, True, None
                except Exception as e:
                    self.err = str(e)
                    time.sleep(0.5)
                    continue
            time.sleep(0.1)

    def _frame(self, f):
        with self.cond:
            e = self.frames.setdefault(f['id'], {'n': 0})
            e.update(data=f['data'], t=time.monotonic(), fields=None, err=None)
            e['n'] += 1
            for text, q in self.queries.items():
                if q.get('when') and q['id'] == f['id']:
                    fields = self._decoded(e)
                    if fields is None:
                        continue
                    try:
                        if pb_matches(fields, q['when']):
                            self.held[text] = (pb_value(fields, q), e['t'])
                    except (BridgeError, NoTelemetry) as x:
                        self.held[text] = (x, e['t'])
            self.cond.notify_all()

    def _error(self, cls, data, text):
        self.bus = (text, time.monotonic())

    def _closed(self, why):
        with self.cond:
            self.ch, self.connected, self.err, self.frames, self.held = None, False, why or 'The adapter left USB', {}, {}
            self.cond.notify_all()

    def close(self):
        self.stop.set()
        ch, self.ch = self.ch, None
        if ch:
            ch.close()
        if self.thread:
            self.thread.join(2)
        self.thread, self.connected = None, False

    # ---- reading
    def _decoded(self, e):
        if e.get('fields') is None and e.get('err') is None:
            try:
                e['fields'] = pb_padded(e['data'])
            except BridgeError as x:
                e['err'] = str(x)
        return e.get('fields')

    def _query(self, text):
        q = self.queries.get(text)
        if q is None:
            q = self.queries[text] = compile_query(text)
        return q

    def read(self, point):
        q = self._query(point['query'])
        if not self.connected:
            raise NoTelemetry('No adapter: %s' % (self.err or 'not connected yet'))
        with self.lock:
            e = self.frames.get(q['id'])
            if q['kind'] == 'count':
                return e['n'] if e else 0
            if not e:
                raise NoTelemetry('No frames with id %s yet' % id_text(q['id']))
            age = time.monotonic() - e['t']
            if q['kind'] == 'age':
                return age
            if age > self.cfg['stale']:
                raise NoTelemetry('No frames with id %s for %.1f s' % (id_text(q['id']), age))
            if q['kind'] == 'byte':
                if q['byte'] >= len(e['data']):
                    raise BridgeError('The frame has %d bytes' % len(e['data']))
                v = e['data'][q['byte']]
                return v if q['div'] == 1 else v / q['div']
            if q.get('when'):
                h = self.held.get(point['query'])
                cond = '%s = %d' % ('.'.join(map(str, q['when'][0])), q['when'][1])
                if not h:
                    raise NoTelemetry('No frame with id %s where %s yet' % (id_text(q['id']), cond))
                hv, ht = h
                if time.monotonic() - ht > self.cfg['stale']:
                    raise NoTelemetry('No frame with id %s where %s for %.1f s' % (id_text(q['id']), cond, time.monotonic() - ht))
                if isinstance(hv, Exception):
                    raise hv
                return hv
            fields = self._decoded(e)
            if fields is None:
                raise BridgeError(e['err'])
            return pb_value(fields, q)

    peek = read                          # a CAN read never waits

    # ---- commands
    def next_seq(self, echo):
        pub = None
        if echo:
            with self.lock:
                e = self.frames.get(echo['id'])
                if e and time.monotonic() - e['t'] <= self.cfg['stale']:
                    f = self._decoded(e)
                    if f is not None:
                        v = f.get(echo['seq'])
                        pub = v[1] if v and v[0] == 0 else 0
        # The board's own count always wins (a restart, or a command it dropped without an echo); the last seq sent
        # on that frame stands in only with no fresh echo frame, as for a stop.
        base = pub if pub is not None else self.seqs.get(echo['id'] if echo else -1, 0)
        return (base % SEQ_MAX) + 1, pub is not None

    def confirm_text(self, wire):
        """The frames a confirm command would send, for the operator's question; None when it doesn't ask."""
        parts = compile_commands(wire)
        if all(c['stop'] for c in parts) or not any(c['confirm'] for c in parts):
            return None
        seq, _ = self.next_seq(parts[0]['echo'])
        texts = []
        for c in parts:
            texts.append(frame_text(c['id'], c['ext'], encode_fields(c, seq)))
            seq += 1
        return ' then '.join(texts)

    def is_stop(self, wire):
        try:
            return all(c['stop'] for c in compile_commands(wire))
        except BridgeError:
            return False

    def command(self, cmd, wire, vals, returns):
        parts = compile_commands(wire)
        stop = all(c['stop'] for c in parts)
        if not self.cfg['send']:
            raise BridgeError('This target only listens: add send=on to its interface line')
        if not self.connected or self.ch is None:
            raise BridgeError('No adapter: %s' % (self.err or 'not connected yet'))
        out = []
        for k, c in enumerate(parts):
            try:
                out.append(self._send_one(c, stop))
            except BridgeError as e:
                if len(parts) > 1:
                    raise BridgeError('Frame %d of %d: %s%s' % (k + 1, len(parts), e, (' (after %s)' % ', '.join(out)) if out else '')) from None
                raise
        return ', then '.join(out)

    def _send_one(self, c, stop):
        seq, known = self.next_seq(c['echo'])
        if c['echo'] and not known and not stop:
            raise BridgeError("No frame with id %s to take the board's seq from yet" % id_text(c['echo']['id']))
        payload = encode_fields(c, seq)
        if any(x['v'] == '#seq' for x in c['fields']):
            self.seq = seq
            self.seqs[c['echo']['id'] if c['echo'] else -1] = seq
        text = frame_text(c['id'], c['ext'], payload)
        self.ch.send(c['id'], c['ext'], payload)
        if not c['echo']:
            return 'SENT ' + text
        e = c['echo']
        deadline = time.monotonic() + ECHO_TIMEOUT
        with self.cond:
            while True:
                got = self.frames.get(e['id'])
                f = self._decoded(got) if got else None
                if f is not None:
                    s = f.get(e['seq'])
                    if s and s[0] == 0 and s[1] == seq:
                        break
                left = deadline - time.monotonic()
                if left <= 0:
                    raise BridgeError('Sent %s, but no frame %s echoed seq %d within 1 s' % (text, id_text(e['id']), seq))
                self.cond.wait(left)
        rv = f.get(e['result'])
        r = rv[1] if rv and rv[0] == 0 else 0
        name = name_at(e['names'], r)
        if name == e['ok']:
            return '%s · seq %d' % (name, seq)
        cv = f.get(e['cause']) if e['cause'] else None
        cause = cv[1] if cv and cv[0] == 0 else 0
        raise BridgeError('%s%s · seq %d' % (name, (' (cause: %s)' % name_at(e['causes'], cause)) if cause else '', seq))

    def check(self, target):
        """Every problem with this target's points and commands, as messages (for `check` and the bench panel)."""
        out = []
        for k in target['order']:
            try:
                compile_query(target['telemetry'][k]['query'])
            except BridgeError as e:
                out.append('%s: %s' % (k, e))
        for c in target['commands'].values():
            try:
                compile_commands(c['wire'])
            except BridgeError as e:
                out.append('%s: %s' % (c['name'], e))
        return out
