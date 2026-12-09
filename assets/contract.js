/* The app contract (docs/app-contract.md, contract/plumb-app.schema.json): a target as JSON, its canonical text,
   and the packet checks. Kept line for line with bridge/plumb_bridge/contract.py; the conformance check holds them
   together. Pure: no page, no network. */
(function (root) {
  'use strict';
  const CONTRACT = 1;

  // Numbers as the page writes them (String(n)); an open end of a range is null in JSON and empty in text.
  const num = (n) => String(n);
  const end = (v) => (v === -Infinity || v === Infinity || v == null ? null : v);
  const rangeJson = (r) => (r ? [end(r[0]), end(r[1])] : null);
  const rangeText = (r) => (r[0] == null ? '' : num(r[0])) + '..' + (r[1] == null ? '' : num(r[1]));

  /* A parsed target (the page's parseDefs) as contract JSON. flags(command, target) may add { confirm, stop }. */
  function targetToJson(t, flags) {
    const iface = t.iface ? (() => {
      const parts = t.iface.parts.filter(Boolean), args = [], options = {};
      parts.forEach((p) => { const k = p.indexOf('='); if (k > 0) options[p.slice(0, k)] = p.slice(k + 1); else args.push(p); });
      return { kind: t.iface.type, args, options };
    })() : null;
    return {
      contract: CONTRACT, name: t.name, title: t.title, interface: iface,
      commands: Object.values(t.commands).map((c) => {
        const o = {
          name: c.name,
          params: c.params.map((p) => p.kind === 'choice' ? { name: p.name, type: 'choice', choices: p.choices.slice() }
            : p.kind === 'range' ? { name: p.name, type: 'number', min: end(p.range[0]), max: end(p.range[1]), unit: p.unit || '' }
            : { name: p.name, type: 'any' }),
          wire: c.wire, returns: c.returns || null
        };
        const f = flags ? flags(c, t) || {} : {};
        if (f.confirm) o.confirm = true;
        if (f.stop) o.stop = true;
        return o;
      }),
      telemetry: t.order.map((k) => {
        const p = t.telemetry[k], o = { name: p.name, unit: p.unit, query: p.query };
        if (p.yellow) o.yellow = rangeJson(p.yellow);
        if (p.red) o.red = rangeJson(p.red);
        return o;
      })
    };
  }

  /* Contract JSON as the text a person edits. Canonical: text → JSON → text is a fixed point, and a target nobody
     touched is never rewritten (Plumb writes text back only for a target that came in as JSON). */
  function targetText(j) {
    const out = ['target ' + j.name + ' "' + j.title + '"'];
    if (j.interface) {
      const o = j.interface.options || {};
      out.push('  interface ' + [j.interface.kind].concat(j.interface.args, Object.keys(o).map((k) => k + '=' + o[k])).join(' '));
    }
    (j.commands || []).forEach((c) => {
      const ps = c.params.map((p) => p.type === 'choice' ? p.name + '=' + p.choices.join('|')
        : p.type === 'number' ? p.name + '=' + rangeText([p.min, p.max]) + (p.unit || '') : p.name);
      out.push('  command ' + [c.name].concat(ps).join(' ') + (c.wire ? ' "' + c.wire + '"' : '') + (c.returns ? ' -> ' + c.returns : ''));
    });
    (j.telemetry || []).forEach((p) => {
      out.push('  telemetry ' + p.name + ' ' + (p.unit || '-') + ' "' + (p.query || '') + '"' +
        (p.yellow ? ' yellow ' + rangeText(p.yellow) : '') + (p.red ? ' red ' + rangeText(p.red) : ''));
    });
    return out.join('\n') + '\n';
  }

  /* The definitions text for a list of targets, and the targets of a definitions text. */
  function defsText(targets) { return targets.map(targetText).join('\n'); }
  function targetsOf(parsedDefs, flags) { return Object.values(parsedDefs.targets).map((t) => targetToJson(t, flags)); }

  /* ---- packet checks: the subset of JSON Schema that plumb-app.schema.json uses ---- */
  const typeOf = (v) => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
  function check(schema, v, path, defs, errs) {
    if (schema.$ref) return check(defs[schema.$ref.replace('#/$defs/', '')], v, path, defs, errs);
    if (schema.anyOf) { if (!schema.anyOf.some((s) => { const e = []; check(s, v, path, defs, e); return !e.length; })) errs.push(path + ': matches none of its forms'); return; }
    if ('const' in schema && v !== schema.const) errs.push(path + ': must be ' + JSON.stringify(schema.const));
    if (schema.enum && !schema.enum.includes(v)) errs.push(path + ': must be one of ' + schema.enum.join(', '));
    if (schema.type) {
      const ts = [].concat(schema.type), t = typeOf(v);
      if (!ts.includes(t) && !(t === 'integer' && ts.includes('number'))) { errs.push(path + ': must be ' + ts.join(' or ')); return; }
    }
    if (typeof v === 'number' && 'minimum' in schema && v < schema.minimum) errs.push(path + ': below ' + schema.minimum);
    if (typeOf(v) === 'object') {
      (schema.required || []).forEach((k) => { if (!(k in v)) errs.push(path + ': needs ' + k); });
      Object.keys(v).forEach((k) => {
        if (schema.properties && schema.properties[k]) check(schema.properties[k], v[k], path + '.' + k, defs, errs);
        else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') check(schema.additionalProperties, v[k], path + '.' + k, defs, errs);
      });
    }
    if (Array.isArray(v) && schema.items) v.forEach((x, i) => check(schema.items, x, path + '[' + i + ']', defs, errs));
  }
  /* Problems with a packet (by its type) or a target (as: 'target'); [] when it's fine. */
  function validate(schemaDoc, v, as) {
    const defs = schemaDoc.$defs;
    const name = as || (v && v.type);
    if (!name || !defs[name]) return ['Unknown packet type ' + JSON.stringify(name)];
    const errs = [];
    check(defs[name], v, name, defs, errs);
    return errs;
  }

  root.PlumbContract = { CONTRACT, targetToJson, targetText, defsText, targetsOf, validate };
})(typeof window !== 'undefined' ? window : globalThis);
