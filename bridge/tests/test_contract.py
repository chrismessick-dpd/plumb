"""The app contract in Python: the shared examples, and targets text -> JSON -> text as a fixed point.
Run: python -m pytest bridge/tests"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
from plumb_bridge import conformance, contract, lang  # noqa: E402

EX = json.load(open(os.path.join(conformance.PLUMB, 'contract', 'examples.json'), encoding='utf-8'))


def test_examples():
    assert [(p['type'], contract.validate(p)) for p in EX['valid'] if contract.validate(p)] == []
    assert [x['about'] for x in EX['invalid'] if not contract.validate(x['packet'])] == []


def test_round_trip_every_bench():
    dd, _ = conformance.demo_texts()
    corpus = json.load(open(conformance.CORPUS, encoding='utf-8'))
    for text in [dd] + [b['defs'] for b in corpus['benches']]:
        t1 = contract.targets_of(lang.parse_defs(text))
        txt = contract.defs_text(t1)
        t2 = contract.targets_of(lang.parse_defs(txt))
        assert t1 == t2 and contract.defs_text(t2) == txt
        assert [e for t in t1 for e in contract.validate(t, 'target')] == []


def test_options_and_open_ranges():
    t = contract.targets_of(lang.parse_defs('target N "Node"\n  interface usb gsusb /0 send=on stale=1s\n'
                                             '  telemetry t C "can 0x1 pb 1" yellow ..40 red -10..\n'))[0]
    assert t['interface'] == {'kind': 'usb', 'args': ['gsusb', '/0'], 'options': {'send': 'on', 'stale': '1s'}}
    assert t['telemetry'][0]['yellow'] == [None, 40] and t['telemetry'][0]['red'] == [-10, None]
    assert 'yellow ..40 red -10..' in contract.target_text(t)
