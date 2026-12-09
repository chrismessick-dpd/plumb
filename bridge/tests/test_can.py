"""CAN targets with no adapter: the gs_usb pieces, the point and command language, and a run against the simulated
adapter and node (sims.FakeGsUsb, sims.ThermostatNode). Run: python -m pytest bridge/tests"""
import asyncio
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import pytest  # noqa: E402

from plumb_bridge import can, lang  # noqa: E402
from plumb_bridge.ifaces import BridgeError, NoTelemetry  # noqa: E402
from plumb_bridge.runner import Runner  # noqa: E402
from plumb_bridge.sims import FakeGsUsb, ThermostatNode, pb_encode  # noqa: E402

S, C = '0x0A3', '0x0E3'
ECHO = 'echo %s seq 1 result 4 enum NONE|DONE|REFUSED ok DONE cause 5 enum NONE|not_running|bad_relay' % S
DEFS = '''target NODE "Relay node (0x23)"
  interface usb gsusb /0 1000000/2000000 stale=1s send=on
  telemetry age s "can {S} age"
  telemetry frames - "can {S} count"
  telemetry mode - "can {S} pb 2 enum IDLE|RUN"
  telemetry relay0 - "can {S} pb 3 bit 0"
  telemetry relay1 - "can {S} pb 3 bit 1"
  telemetry temp °C "can {S} pb 6 ÷10"
  telemetry first_byte - "can {S} byte 0"
  command run "can {C} pb 1=#seq 2=4 {E}"
  command relay_on n=0..1 "can {C} pb 1=#seq 2=2 3s={{n}} {E} confirm"
  command relay_off n=-1..1 "can {C} pb 1=#seq 2=3 3s={{n}} {E}"
  command stop "can {C} pb 1=#seq 2=1 {E} stop"
  command cycle n=0..1 "can {C} pb 1=#seq 2=4 {E} then can {C} pb 1=#seq 2=2 3s={{n}} {E} confirm"

target EAR "The same node, listening only"
  interface usb gsusb /0 1000000/2000000
  telemetry mode - "can {S} pb 2 enum IDLE|RUN"
  command stop "can {C} pb 1=#seq 2=1 {E} stop"
'''.format(S=S, C=C, E=ECHO)


# ---------------------------------------------------------------- pieces
def test_bit_timing_from_a_40_mhz_clock():
    lim = {'tseg1_min': 1, 'tseg1_max': 256, 'tseg2_min': 1, 'tseg2_max': 128, 'sjw_max': 128, 'brp_min': 1, 'brp_max': 1024, 'brp_inc': 1}
    n = can.solve_bit_timing(40000000, 1000000, lim)
    d = can.solve_bit_timing(40000000, 2000000, lim)
    assert n == {'prop_seg': 1, 'phase_seg1': 30, 'phase_seg2': 8, 'sjw': 8, 'brp': 1}   # 40 tq, 80 %
    assert d['phase_seg2'] == 4 and d['sjw'] == 4 and 1 + d['prop_seg'] + d['phase_seg1'] + d['phase_seg2'] == 20
    assert can.solve_bit_timing(40000000, 3000000, lim) is None                          # no exact divider


def test_host_frame_and_decode():
    f = can.encode_frame(0x123, False, b'\x01\x02\x03', 5, 0)
    assert len(f) == 76 and f[8] == 3 and f[10] == can.FLAG_FD | can.FLAG_BRS
    rx = (0xFFFFFFFF).to_bytes(4, 'little') + (0x123).to_bytes(4, 'little') + bytes([9, 0, 2, 0]) + bytes(range(12))
    r = can.decode_frame(rx, 0)
    assert r['kind'] == 'frame' and r['frame']['id'] == 0x123 and r['frame']['data'] == bytes(range(12))
    assert can.decode_frame(f, 0) == {'kind': 'echo', 'echo_id': 5}
    assert can.decode_frame(f, 1)['kind'] == 'other'


def test_protobuf_with_padding():
    # field 1 = 300, field 2 = empty bytes (its last byte is 0x00), then zero padding to 12 bytes
    body = bytes([0x08, 0xAC, 0x02, 0x12, 0x00])
    f = can.pb_padded(body + bytes(7))
    assert f[1] == (0, 300) and f[2] == (2, b'')
    q = can.compile_query('can 0x10 pb 1 ÷10')
    assert can.pb_value(f, q) == 30.0
    assert can.pb_value(f, can.compile_query('can 0x10 pb 9')) == 0                          # absent reads 0
    assert can.pb_value(f, can.compile_query('can 0x10 pb 1 hex')) == '0x0000012c'
    nested = bytes([0x4A, 0x02, 0x08, 0x05])                                                  # field 9 = {1: 5}
    assert can.pb_value(can.pb_padded(nested), can.compile_query('can 0x10 pb 9.1')) == 5


def test_query_and_command_mistakes_are_named():
    for bad, why in [('can 123 pb 1', 'hex'), ('can 0x1 pb', 'field number'), ('can 0x1 pb 1 enum A', 'enum lists'),
                     ('can 0x1 wat', 'After the id'), ('can 0x1 pb 1 bit 99', 'bit is 0 to 63')]:
        with pytest.raises(BridgeError, match=why):
            can.compile_query(bad)
    with pytest.raises(BridgeError, match='seq sent'):
        can.compile_command('can 0x1 pb 2=1 echo 0x2 seq 1 result 2 enum A|B ok A')
    with pytest.raises(BridgeError, match='Frame 2'):
        can.compile_commands('can 0x1 pb 1=1 then can 0x1 pb x=1')
    c = can.compile_command('can 0x1 pb 1=#seq 3s=-2')
    assert can.encode_fields(c, 7) == bytes([0x08, 7, 0x18, 3])                              # zigzag -2 → 3


def test_interface_line():
    o = can.parse_iface(['gsusb', 'ABC123/1', '500000/2000000', 'stale=500ms', 'send=on'])
    assert o == {'serial': 'ABC123', 'channel': 1, 'nominal': 500000, 'data': 2000000, 'stale': 0.5, 'send': True}
    assert can.parse_iface(['gsusb'])['send'] is False


# ---------------------------------------------------------------- a run against the simulated adapter and node
@pytest.fixture
def node():
    n = ThermostatNode()
    yield n
    n.stop.set()


def make_runner(node, script, answer=True, events=None):
    events = events if events is not None else []
    asked = []

    async def operator(msg, choices):
        asked.append(msg)
        return answer
    r = Runner(DEFS, script, emit=events.append, operator=operator)
    defs = lang.parse_defs(DEFS)['targets']
    for name in ('NODE', 'EAR'):
        t = can.CanTarget(name, defs[name]['iface']['parts'], open_device=lambda: FakeGsUsb(node))
        t.open()
        r.ifaces[name] = t
    return r, asked


def run(r, ids=None):
    try:
        return asyncio.run(r.run(ids))
    finally:
        r.close()


def test_points_read_from_the_stream(node):
    r, _ = make_runner(node, '''suite S
  group G
    test P-01 Reads
      wait until NODE.frames >= 3 within 2 s
      check NODE.age < 500 ms
      check NODE.mode == "IDLE"
      check NODE.temp 21.5 °C ±0.01 °C
      check NODE.relay0 == 0
''')
    res = run(r)
    assert res['P-01']['verdict'] == 'pass', res


def test_commands_echo_refuse_confirm_and_stop(node):
    events = []
    r, asked = make_runner(node, '''suite S
  group G
    test C-01 Refused while idle
      wait until NODE.frames >= 2 within 2 s
      NODE.relay_on 1
    test C-02 Run, then a relay on
      wait until NODE.frames >= 2 within 2 s
      NODE.run -> answer
      check answer contains "DONE"
      NODE.relay_on 1
      wait 50 ms
      check NODE.relay1 == 1
      cleanup
        NODE.stop
    test C-03 Two frames in one command
      wait until NODE.frames >= 2 within 2 s
      NODE.cycle 0
      wait 50 ms
      check NODE.relay0 == 1
      check NODE.mode == "RUN"
      cleanup
        NODE.stop
    test C-04 Listening only
      wait until EAR.mode == "IDLE" within 2 s
      EAR.stop
''', events=events)
    res = run(r)
    assert res['C-01']['verdict'] == 'error' and 'REFUSED (cause: not_running)' in res['C-01']['note'], res['C-01']
    assert res['C-02']['verdict'] == 'pass', [e for e in events if e['type'] == 'log' and e['kind'] in ('error', 'fail')]
    assert res['C-03']['verdict'] == 'pass', res['C-03']
    assert res['C-04']['verdict'] == 'error' and 'only listens' in res['C-04']['note']
    assert len(asked) == 3 and all('It sends 0xE3 [' in a for a in asked), asked     # relay_on twice, cycle once
    assert 'then 0xE3' in asked[2], 'one question covers both frames'
    assert node.relays == 0 and node.mode == 0, 'the cleanups stopped it'


def test_operator_says_no(node):
    r, asked = make_runner(node, '''suite S
  group G
    test N-01 Not sent
      wait until NODE.frames >= 2 within 2 s
      NODE.run
      NODE.relay_on 0
''', answer=False)
    res = run(r)
    assert res['N-01']['verdict'] == 'error' and 'operator said no' in res['N-01']['note']
    assert node.relays == 0 and node.mode == 1, 'run went out; relay_on did not'


def test_unplugged_reads_as_no_telemetry_and_comes_back(node):
    adapters, unplugged = [], []

    def plug():
        if unplugged:
            raise BridgeError('No gs_usb adapter on USB')
        a = FakeGsUsb(node)
        adapters.append(a)
        return a
    t = can.CanTarget('NODE', ['gsusb', '/0', 'send=on', 'stale=1s'], open_device=plug)
    t.open()
    q = {'query': 'can 0x0A3 pb 2 enum IDLE|RUN'}
    deadline = time.time() + 2
    while time.time() < deadline:
        try:
            if t.read(q) == 'IDLE':
                break
        except NoTelemetry:
            time.sleep(0.05)
    assert t.read(q) == 'IDLE'
    unplugged.append(1)
    adapters[-1].unplug()
    time.sleep(0.4)
    with pytest.raises(NoTelemetry):
        t.read(q)
    assert not t.connected
    unplugged.clear()
    deadline = time.time() + 3
    while time.time() < deadline and not t.connected:
        time.sleep(0.05)
    assert t.connected and len(adapters) >= 2, 'it found the adapter again'
    t.close()


# ---------------------------------------------------------------- a frame that pages its contents
def paged_frame(page, values, mask=0):
    """A made-up state frame on 0x0B3 carrying field 9 = {1 mask, 2 page (left out at 0, as proto3 does), 3 packed
    values}, the way a board pages more readings than one CAN FD frame holds."""
    def varint(v):
        out = bytearray()
        while v > 0x7F:
            out.append((v & 0x7F) | 0x80)
            v >>= 7
        out.append(v)
        return bytes(out)
    vals = b''.join(varint(v) for v in values)
    inner = (bytes([0x08]) + varint(mask) if mask else b'') + (bytes([0x10]) + varint(page) if page else b'') \
        + bytes([0x1A]) + varint(len(vals)) + vals
    body = bytes([0x08, 0x07, 0x4A]) + varint(len(inner)) + inner          # field 1 = 7, field 9 = inner
    n = next(l for l in can.DLC_LEN if l >= len(body))
    return {'id': 0x0B3, 'ext': False, 'data': body + bytes(n - len(body)), 'fd': True}


def test_paged_points_hold_their_page():
    tel = {
        'i3': {'query': 'can 0x0B3 pb 9.3[3] when 9.2=0 ×2.5 invalid 4095'},
        'v0': {'query': 'can 0x0B3 pb 9.3[0] when 9.2=1 ×10 ÷1000 invalid 4095'},
        'count': {'query': 'can 0x0B3 pb 9.3[5] when 9.2=3'},
        'nope': {'query': 'can 0x0B3 pb 9.3[7] when 9.2=3'},
        'page': {'query': 'can 0x0B3 pb 9.2'},
        'mask': {'query': 'can 0x0B3 pb 9.1'},
    }
    t = can.CanTarget('NODE', ['gsusb', '/0', 'stale=1s'], open_device=lambda: None, telemetry=tel)
    t.connected = True
    t._frame(paged_frame(0, [10, 11, 12, 100, 14, 15, 16, 17], mask=5))
    t._frame(paged_frame(1, [1200, 1, 2, 3, 4, 5, 6, 7]))
    t._frame(paged_frame(2, [0] * 8))
    t._frame(paged_frame(3, [2400, 1200, 1199, 330, 660, 42]))
    r = lambda k: t.read(tel[k])  # noqa: E731
    assert abs(r('i3') - 250.0) < 1e-9, 'page 0 held through pages 1 to 3, scaled'
    assert abs(r('v0') - 12.0) < 1e-9, '×10 then ÷1000'
    assert r('count') == 42 and r('page') == 3 and r('mask') == 0
    with pytest.raises(BridgeError, match=r'6 entries; no \[7\]'):
        r('nope')
    t._frame(paged_frame(0, [10, 11, 12, 4095, 14, 15, 16, 17]))
    with pytest.raises(NoTelemetry, match='no valid reading'):
        r('i3')
    t2 = can.CanTarget('NODE', ['gsusb', '/0', 'stale=1s'], open_device=lambda: None, telemetry=tel)
    t2.connected = True
    t2._frame(paged_frame(2, [0] * 8))
    with pytest.raises(NoTelemetry, match='where 9.2 = 1 yet'):
        t2.read(tel['v0'])


def test_paged_query_mistakes():
    with pytest.raises(BridgeError, match='when takes'):
        can.compile_query('can 0x1 pb 2 when page=2')
    with pytest.raises(BridgeError, match='invalid takes'):
        can.compile_query('can 0x1 pb 2 invalid x')
    with pytest.raises(BridgeError, match='reads as a number'):
        can.compile_query('can 0x1 pb 2[1] text')
    q = can.compile_query('can 0x1 pb 9.3[3] invalid 4095 ×2.5 when 9.2=0')    # any order
    assert q['index'] == 3 and q['mul'] == 2.5 and q['when'] == ([9, 2], 0) and q['invalid'] == 4095
