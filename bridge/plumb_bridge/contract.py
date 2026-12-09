"""The app contract (docs/app-contract.md, contract/plumb-app.schema.json): a target as JSON, its canonical text,
and the packet checks. Kept line for line with assets/contract.js; the conformance check holds them together."""
import json
import math
import os

from . import lang

CONTRACT = 1
HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA_PATH = os.path.normpath(os.path.join(HERE, '..', '..', 'contract', 'plumb-app.schema.json'))
_schema = None


def schema():
    global _schema
    if _schema is None:
        with open(SCHEMA_PATH, encoding='utf-8') as f:
            _schema = json.load(f)
    return _schema


def _num(n):
    return lang.js_num_str(n)


def _end(v):
    return None if v is None or (isinstance(v, float) and math.isinf(v)) else v


def _range_json(r):
    return [_end(r[0]), _end(r[1])] if r else None


def _range_text(r):
    return ('' if r[0] is None else _num(r[0])) + '..' + ('' if r[1] is None else _num(r[1]))


def target_to_json(t, flags=None):
    """A parsed target (lang.parse_defs) as contract JSON. flags(command, target) may add {confirm, stop}."""
    iface = None
    if t.get('iface'):
        args, options = [], {}
        for p in [p for p in t['iface']['parts'] if p]:
            k = p.find('=')
            if k > 0:
                options[p[:k]] = p[k + 1:]
            else:
                args.append(p)
        iface = {'kind': t['iface']['type'], 'args': args, 'options': options}
    commands = []
    for c in t['commands'].values():
        params = []
        for p in c['params']:
            if p['kind'] == 'choice':
                params.append({'name': p['name'], 'type': 'choice', 'choices': list(p['choices'])})
            elif p['kind'] == 'range':
                params.append({'name': p['name'], 'type': 'number', 'min': _end(p['range'][0]), 'max': _end(p['range'][1]),
                               'unit': p.get('unit') or ''})
            else:
                params.append({'name': p['name'], 'type': 'any'})
        o = {'name': c['name'], 'params': params, 'wire': c['wire'], 'returns': c.get('returns') or None}
        f = (flags(c, t) if flags else None) or {}
        if f.get('confirm'):
            o['confirm'] = True
        if f.get('stop'):
            o['stop'] = True
        commands.append(o)
    telemetry = []
    for k in t['order']:
        p = t['telemetry'][k]
        o = {'name': p['name'], 'unit': p['unit'], 'query': p['query']}
        if p.get('yellow'):
            o['yellow'] = _range_json(p['yellow'])
        if p.get('red'):
            o['red'] = _range_json(p['red'])
        telemetry.append(o)
    return {'contract': CONTRACT, 'name': t['name'], 'title': t['title'], 'interface': iface,
            'commands': commands, 'telemetry': telemetry}


def target_text(j):
    """Contract JSON as the text a person edits (canonical: text → JSON → text is a fixed point)."""
    out = ['target %s "%s"' % (j['name'], j['title'])]
    i = j.get('interface')
    if i:
        o = i.get('options') or {}
        out.append('  interface ' + ' '.join([i['kind']] + list(i['args']) + ['%s=%s' % (k, v) for k, v in o.items()]))
    for c in j.get('commands') or []:
        ps = []
        for p in c['params']:
            if p['type'] == 'choice':
                ps.append(p['name'] + '=' + '|'.join(p['choices']))
            elif p['type'] == 'number':
                ps.append(p['name'] + '=' + _range_text([p.get('min'), p.get('max')]) + (p.get('unit') or ''))
            else:
                ps.append(p['name'])
        out.append('  command ' + ' '.join([c['name']] + ps) + (' "%s"' % c['wire'] if c.get('wire') else '') +
                   (' -> ' + c['returns'] if c.get('returns') else ''))
    for p in j.get('telemetry') or []:
        out.append('  telemetry %s %s "%s"' % (p['name'], p.get('unit') or '-', p.get('query') or '') +
                   (' yellow ' + _range_text(p['yellow']) if p.get('yellow') else '') +
                   (' red ' + _range_text(p['red']) if p.get('red') else ''))
    return '\n'.join(out) + '\n'


def defs_text(targets):
    return '\n'.join(target_text(t) for t in targets)


def targets_of(parsed, flags=None):
    return [target_to_json(t, flags) for t in parsed['targets'].values()]


# ---- packet checks: the subset of JSON Schema that plumb-app.schema.json uses
def _type_of(v):
    if v is None:
        return 'null'
    if isinstance(v, bool):
        return 'boolean'
    if isinstance(v, int):
        return 'integer'
    if isinstance(v, float):
        return 'integer' if v.is_integer() else 'number'
    if isinstance(v, str):
        return 'string'
    if isinstance(v, list):
        return 'array'
    return 'object'


def _check(s, v, path, defs, errs):
    if '$ref' in s:
        return _check(defs[s['$ref'].replace('#/$defs/', '')], v, path, defs, errs)
    if 'anyOf' in s:
        if not any(not _errs_of(x, v, path, defs) for x in s['anyOf']):
            errs.append(path + ': matches none of its forms')
        return
    if 'const' in s and (v != s['const'] or isinstance(v, bool) != isinstance(s['const'], bool)):
        errs.append(path + ': must be ' + json.dumps(s['const']))
    if 'enum' in s and v not in s['enum']:
        errs.append(path + ': must be one of ' + ', '.join(str(x) for x in s['enum']))
    if 'type' in s:
        ts = s['type'] if isinstance(s['type'], list) else [s['type']]
        t = _type_of(v)
        if t not in ts and not (t == 'integer' and 'number' in ts):
            errs.append(path + ': must be ' + ' or '.join(ts))
            return
    if _type_of(v) in ('integer', 'number') and 'minimum' in s and v < s['minimum']:
        errs.append(path + ': below ' + json.dumps(s['minimum']))
    if isinstance(v, dict):
        for k in s.get('required') or []:
            if k not in v:
                errs.append(path + ': needs ' + k)
        props, extra = s.get('properties') or {}, s.get('additionalProperties')
        for k, x in v.items():
            if k in props:
                _check(props[k], x, path + '.' + k, defs, errs)
            elif isinstance(extra, dict):
                _check(extra, x, path + '.' + k, defs, errs)
    if isinstance(v, list) and 'items' in s:
        for i, x in enumerate(v):
            _check(s['items'], x, '%s[%d]' % (path, i), defs, errs)


def _errs_of(s, v, path, defs):
    e = []
    _check(s, v, path, defs, e)
    return e


def validate(v, as_=None):
    """Problems with a packet (by its type) or a target (as_='target'); [] when it's fine."""
    defs = schema()['$defs']
    name = as_ or (v.get('type') if isinstance(v, dict) else None)
    if not name or name not in defs:
        return ['Unknown packet type ' + json.dumps(name)]
    return _errs_of(defs[name], v, name, defs)
