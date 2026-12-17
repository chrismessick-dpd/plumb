// Plumb's tests: benches synced with a fake plumb_data (tests/fake-github.js). Two browsers are two storage
// namespaces. Sets the page title to PASS, FAIL, or ERROR, as the suite's test pages do.
(async function () {
  'use strict';
  const ST = window.PLUMB.store;
  const out = document.getElementById('out');
  let pass = 0, fail = 0;
  const say = (cls, text) => { const s = document.createElement('span'); s.className = cls; s.textContent = text + '\n'; out.appendChild(s); };
  function ok(cond, name, detail) { if (cond) { pass++; say('ok', '✓ ' + name); } else { fail++; say('bad', '✗ ' + name + (detail ? ': ' + detail : '')); } }
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const A = 'plumb.test.a.', B = 'plumb.test.b.';
  const clear = () => Object.keys(localStorage).filter((k) => k.indexOf('plumb.test.') === 0).forEach((k) => localStorage.removeItem(k));
  const files = (gh) => [...gh.trees.get(gh.commits.get(gh.head).tree).keys()].sort();
  const fileJson = (gh, path) => { const t = gh.trees.get(gh.commits.get(gh.head).tree); const e = t.get(path); return e ? JSON.parse(new TextDecoder().decode(gh.blobs.get(e.sha))) : null; };
  const sync = (gh, o) => ST.sync(Object.assign({ token: 'x', fetch: gh.fetch }, o || {}));

  try {
    clear();
    const gh = window.FakeGitHub();

    // A new bench is edited until it has synced.
    ST.setNamespace(A);
    const p1 = ST.create({ name: 'Main PCBA bring-up', project: 'Smart Thermostat', board: { id: 'pdemo7', name: 'Main PCBA' }, defs: 'target PSU "Supply"\n', script: 'suite S\n  test T-01 One\n    log "hi"\n' });
    await tick();
    const p2 = ST.create({ name: 'Display bench', project: 'Smart Thermostat', defs: '', script: '' });
    ok(ST.edited(p1.id) && ST.unsynced().length === 2, 'new benches count as unsynced');

    // Dry run: reads, writes nothing, says what it would write.
    const commitsBefore = gh.stats.commits, headBefore = gh.head;
    const dry = await sync(gh, { dry: true });
    ok(gh.stats.commits === commitsBefore && gh.head === headBefore, 'a dry run commits nothing');
    ok(dry.dry && dry.dry.files.map((f) => f.path).sort().join() === ['projects/' + p1.id + '.json', 'projects/' + p2.id + '.json'].sort().join(), 'a dry run lists the two files it would write', JSON.stringify(dry.dry && dry.dry.files.map((f) => f.path)));
    const dj = JSON.parse(dry.dry.files.find((f) => f.path.indexOf(p1.id) > 0).text);
    ok(dj.summary && dj.summary.tool === 'plumb' && dj.summary.targets === 1 && dj.summary.tests === 1 && dj.summary.board.id === 'pdemo7', 'the file carries a derived summary', JSON.stringify(dj.summary));
    ok(ST.unsynced().length === 2, 'a dry run leaves the benches unsynced');

    // The real sync writes one commit; the dry run's files match it byte for byte.
    const r1 = await sync(gh);
    ok(r1.pushed === 2 && gh.stats.commits === commitsBefore + 1, 'sync writes both benches in one commit', JSON.stringify(r1));
    const wrote = new TextDecoder().decode(gh.blobs.get(gh.trees.get(gh.commits.get(gh.head).tree).get('projects/' + p1.id + '.json').sha));
    ok(wrote === dry.dry.files.find((f) => f.path.indexOf(p1.id) > 0).text, 'the dry run showed exactly what sync wrote');
    ok(ST.unsynced().length === 0, 'nothing is unsynced after the sync');
    ok(!('summary' in ST.get(p1.id)), 'the summary is not kept in the browser copy');

    // An untouched browser doesn't write.
    const r2 = await sync(gh);
    ok(r2.pushed === 0 && gh.stats.commits === commitsBefore + 1, 'a sync with nothing edited writes nothing');

    // Browser B pulls both.
    ST.setNamespace(B);
    await sync(gh);
    ok(ST.list().length === 2 && ST.get(p1.id).bench.script.indexOf('T-01') > 0, 'another browser pulls both benches');
    ok(ST.unsynced().length === 0, 'pulled benches are not unsynced');

    // B edits, syncs; A (unedited) takes B's copy and writes nothing.
    await tick();
    ST.update(p1.id, { script: 'suite S\n  test T-01 One, edited in B\n    log "hi"\n' });
    await sync(gh);
    ST.setNamespace(A);
    const c0 = gh.stats.commits;
    await sync(gh);
    ok(ST.get(p1.id).bench.script.indexOf('edited in B') > 0 && gh.stats.commits === c0, 'an unedited browser takes the newer copy and writes nothing');

    // Both edit the same bench: the newer wins, the other becomes a conflict copy, nothing is lost.
    await tick(); ST.update(p1.id, { name: 'Main PCBA bring-up (A)' });
    ST.setNamespace(B); await tick(); ST.update(p1.id, { name: 'Main PCBA bring-up (B)' }); await sync(gh);
    ST.setNamespace(A);
    const r3 = await sync(gh);
    const names = ST.list().map((p) => p.meta.name);
    ok(r3.conflicts.length === 1, 'an edit on both sides makes one conflict copy', JSON.stringify(names));
    ok(names.indexOf('Main PCBA bring-up (B)') >= 0 && names.some((n) => n === 'Main PCBA bring-up (A) (conflict copy)'), 'the newer copy wins and the older is kept as a copy', JSON.stringify(names));
    const r4 = await sync(gh);
    ok(files(gh).length === 3 && r4.pushed === 1, 'the conflict copy reaches GitHub on the next sync', JSON.stringify(files(gh)));

    // The Panel's board drawing is kept with the bench and syncs, so another browser reads no package.
    {
      const pic = { v: 1, board: { id: 'pdemo7', name: 'Main PCBA' }, sha256: 'ab', source: 'test', size: { w: 40, h: 30 }, outline: null, holes: [], parts: [{ ref: 'J1', x: 1, y: 1, w: 4, h: 2, pins: 2 }] };
      ST.setNamespace(A); await tick();
      const wp = ST.get(p1.id);
      ST.update(wp.id, { boardPic: pic });
      ok(ST.edited(wp.id) && ST.get(wp.id).bench.boardPic.sha256 === 'ab', 'a board drawing is a bench edit');
      const stamp = ST.get(wp.id).meta.updatedAt;
      ST.update(wp.id, { boardPic: JSON.parse(JSON.stringify(pic)) });
      ok(ST.get(wp.id).meta.updatedAt === stamp, 'the same drawing again changes nothing');
      await sync(gh);
      ok(fileJson(gh, 'projects/' + wp.id + '.json').bench.boardPic.parts[0].ref === 'J1', 'the drawing reaches GitHub with the bench');
      ST.setNamespace(B); await sync(gh);
      ok(ST.get(wp.id).bench.boardPic.size.w === 40, 'another browser gets the drawing with the bench');
      const PP = window.PlumbPanel;
      ok(PP.storedPic(pic, { id: 'pdemo7' }) === pic && !PP.storedPic(pic, { id: 'pdemo11' }) && !PP.storedPic({ board: { id: 'pdemo7' } }, { id: 'pdemo7' }), 'a stored drawing is used only for its own board, and only whole');
      ST.setNamespace(A); await sync(gh);
    }

    // Deleting syncs as a tombstone.
    ST.remove(p2.id);
    await sync(gh);
    const t = fileJson(gh, 'projects/' + p2.id + '.json');
    ok(t && t.meta.deleted === true, 'a deleted bench is written as a tombstone');
    ST.setNamespace(B); await sync(gh);
    ok(!ST.get(p2.id) && ST.list().every((p) => p.id !== p2.id), 'the other browser stops listing it');

    // An edit to a meta field that doesn't change it stamps nothing.
    const before = ST.stampKey(ST.get(p1.id));
    ST.update(p1.id, { name: ST.get(p1.id).meta.name });
    ok(ST.stampKey(ST.get(p1.id)) === before && !ST.edited(p1.id), 'an unchanged save is not an edit');

    // The page's automatic sync (pullOnly) never writes: with an edited bench it does nothing at all.
    await tick(); ST.update(p1.id, { name: 'Edited, not pressed' });
    const c1 = gh.stats.commits;
    const auto = await sync(gh, { pullOnly: true });
    ok(auto.skipped && gh.stats.commits === c1 && ST.edited(p1.id), 'the automatic sync skips while a bench is edited, and writes nothing');
    await sync(gh);
    // A bench made and deleted before it ever synced is never written, and isn't counted as unsynced.
    const ghost = ST.create({ name: 'Never synced', project: 'Smart Thermostat' });
    ST.remove(ghost.id);
    ok(!ST.edited(ghost.id) && ST.unsynced().length === 0, 'a never-synced deleted bench is not unsynced');
    const c2 = gh.stats.commits;
    const rg = await sync(gh);
    ok(rg.pushed === 0 && gh.stats.commits === c2 && !files(gh).some((f) => f.indexOf(ghost.id) >= 0), 'a never-synced deleted bench is never written', JSON.stringify(files(gh)));
    // With nothing edited, the automatic sync pulls another browser's change.
    ST.setNamespace(A); await sync(gh);
    ST.setNamespace(B); await tick(); ST.update(p1.id, { project: 'Smart Thermostat 2' }); await sync(gh);
    ST.setNamespace(A);
    const c3 = gh.stats.commits;
    await sync(gh, { pullOnly: true });
    ok(ST.get(p1.id).meta.project === 'Smart Thermostat 2' && gh.stats.commits === c3, 'the automatic sync pulls when nothing here is edited');

    // Signed out: sync refuses.
    let refused = false; try { await ST.sync({ token: '', fetch: gh.fetch }); } catch (e) { refused = /Sign in/.test(e.message); }
    ok(refused, 'sync without a token refuses');

    // The Panel tab's text (assets/panel.js): loads by template, buses, status, a guarded prepare, and lint.
    {
      const PP = window.PlumbPanel;
      const sp = PP.parse([
        '# a comment', 'hide J5 P7', 'move P6 below J4 gap 2 mm', 'label J4 48V IN',
        'load 1..3 at J8.{n}', '  volts PSU.vload{n}', '  is on MAIN.load{n}_on', '  turn on MAIN.load_on {n-1}', '  turn off MAIN.load_off {n-1}', '  clear MAIN.clear_fault {n+7}', '  cycle MAIN.cycle {n}',
        'bus 48V at J4 MAIN.bus48', 'status Mode MAIN.mode', 'all off MAIN.stop',
        'prepare Enter Maintenance', '  MAIN.maintenance until MAIN.mode == MAINTENANCE within 2 s', '  MAIN.clear if MAIN.state == ABORTED|FAULTED until MAIN.state == STOPPED within 500 ms',
      ].join('\n'));
      ok(!sp.errors.length, 'a panel parses cleanly');
      ok(sp.loads[1].cycle === 'MAIN.cycle 2', 'a load\'s cycle line becomes its Cycle step', JSON.stringify(sp.loads[1]));
      ok(sp.loads.length === 3 && sp.loads[2].at === 'J8.3' && sp.loads[2].volts === 'PSU.vload3' && sp.loads[0].turnOn === 'MAIN.load_on 0' && sp.loads[1].clear === 'MAIN.clear_fault 9', 'panel loads fill {n}, {n-1}, and {n+7}');
      ok(sp.hide.join() === 'J5,P7' && sp.moves[0].gap === 2 && sp.labels.J4 === '48V IN' && sp.buses[0].point === 'MAIN.bus48' && sp.status[0].label === 'Mode' && sp.allOff === 'MAIN.stop', 'panel hide, move, label, bus, status, and all off');
      const st = sp.prepare.steps;
      ok(sp.prepare.label === 'Enter Maintenance' && st.length === 2 && st[0].until.is[0] === 'MAINTENANCE' && st[0].ms === 2000 && st[1].onlyIf.is.join() === 'ABORTED,FAULTED' && st[1].ms === 500 && st[1].send === 'MAIN.clear', 'panel prepare steps keep their guards');
      const bad = PP.parse('load 1 at J1\n  volume X.y\n  stray\nfrobnicate');
      ok(bad.errors.length === 3 && bad.errors[0].line === 2 && bad.errors[2].line === 4, 'panel errors name their lines');
      ok(PP.parse('  is on A.b').errors.length === 1, 'an indented line with nothing above it is an error');
      const defs = { targets: { MAIN: { telemetry: { load1_on: {}, mode: {} }, commands: {} } } };
      const issues = PP.lint(PP.parse('load 1 at J9\n  is on MAIN.load1_on\n  turn on MAIN.go\n  turn off MAIN.go\nstatus Mode MAIN.mood'), defs, { parts: [{ ref: 'J1' }] }, (l) => (/^MAIN\.go$/.test(l) ? 'MAIN has no command go' : ''));
      ok(issues.some((x) => /no connector J9/.test(x)) && issues.some((x) => /no command go/.test(x)) && issues.some((x) => /no point mood/.test(x)), 'panel lint names missing connectors, commands, and points');
      const boot = PP.parse('load 1..2 at J{n}\n  is on MAIN.on{n}\n  turn on MAIN.go {n}\n  turn off MAIN.stop {n}\n  at boot MAIN.boot{n}\n  boot on MAIN.set_boot {n} 1\n  boot off MAIN.set_boot {n} 0');
      ok(!boot.errors.length && boot.loads[1].boot === 'MAIN.boot2' && boot.loads[1].bootOn === 'MAIN.set_boot 2 1' && boot.loads[0].bootOff === 'MAIN.set_boot 1 0', 'panel At boot reads its point and its two steps');
      const half = PP.lint(PP.parse('load 1 at J1\n  is on MAIN.load1_on\n  turn on MAIN.go\n  turn off MAIN.go\n  at boot MAIN.load1_on'), defs, null, () => '');
      ok(half.some((x) => /At boot box needs/.test(x)), 'panel lint wants boot on and boot off with at boot');
      const net = 'nodes NODE_A NODE_B  # two boards on one network\nstatus State {t}.state\nload 1..2 at J{n}\n  is on {t}.on{n}\n  turn on {t}.go {n}\n  turn off {t}.halt {n}';
      const na = PP.parse(net), nb = PP.parse(net, 'NODE_B'), nx = PP.parse(net, 'NODE_Z');
      ok(!na.errors.length && na.nodes.join() === 'NODE_A,NODE_B' && na.node === 'NODE_A' && na.status[0].point === 'NODE_A.state' && na.loads[1].turnOn === 'NODE_A.go 2', 'panel nodes: {t} is the first node by default');
      ok(nb.node === 'NODE_B' && nb.loads[0].on === 'NODE_B.on1' && nb.loads[1].turnOff === 'NODE_B.halt 2' && nx.node === 'NODE_A', 'panel nodes: {t} is the picked node, and an unknown pick falls back to the first');
      ok(PP.parse('status State {t}.state').errors.some((e) => /add a nodes line/.test(e.msg)) && PP.parse('nodes NODE_A bad').errors.some((e) => /bad/.test(e.msg)), 'panel nodes: {t} without a nodes line, and a name that isn’t a target, are errors');
      ok(PP.truthy('closed') && PP.truthy(1) && !PP.truthy('open') && !PP.truthy(0) && PP.matches('run', ['RUN']) && PP.matches(3, ['3']), 'panel readings: on words and case-insensitive matches');
      const lay = PP.layout({ parts: [{ ref: 'J4', x: 0, y: 0, w: 10, h: 5 }, { ref: 'P6', x: 50, y: 50, w: 6, h: 4 }, { ref: 'J5', x: 20, y: 0, w: 4, h: 4 }] }, PP.parse('hide J5\nmove P6 below J4 gap 2 mm'));
      const p6 = lay.parts.find((p) => p.ref === 'P6');
      ok(lay.parts.length === 2 && p6.x === 2 && p6.y === 7, 'panel layout hides and moves connectors');
    }

    // The Sound tab's text (assets/sound.js): tunes, tone, length, volume, stop, keys, playing, status, prepare, lint.
    {
      const PS = window.PlumbSound;
      const sd = PS.parse([
        '# a buzzer', 'tune Power on MAIN.chime 1', 'tune Alarm MAIN.chime 2  # loud', 'tone MAIN.tone {hz}', 'length MAIN.tone_length {ms}',
        'volume MAIN.volume {v} 0..500', 'stop MAIN.quiet', 'keys C6..C8', 'playing MAIN.chime_now', 'status State MAIN.state',
        'prepare Power up', '  PSU.output on until MAIN.state == RUN within 6 s',
      ].join('\n'));
      ok(!sd.errors.length, 'a sound parses cleanly', JSON.stringify(sd.errors));
      ok(sd.tunes.length === 2 && sd.tunes[0].label === 'Power on' && sd.tunes[0].send === 'MAIN.chime 1' && sd.tunes[1].n === 2, 'sound tunes keep their label, step, and number');
      ok(sd.tone.send === 'MAIN.tone {hz}' && sd.length.send === 'MAIN.tone_length {ms}' && sd.volume.range.join() === '0,500' && sd.stop.send === 'MAIN.quiet', 'sound tone, length, volume range, and stop');
      ok(sd.keys.lo === PS.noteMidi('C6') && sd.keys.hi === 108 && sd.playing === 'MAIN.chime_now' && sd.status[0].point === 'MAIN.state', 'sound keys, playing, and status');
      ok(sd.prepare.steps[0].send === 'PSU.output on' && sd.prepare.steps[0].until.is[0] === 'RUN' && sd.prepare.steps[0].ms === 6000, 'sound prepare keeps its guard');
      ok(PS.midiHz(69) === 440 && PS.midiHz(PS.noteMidi('C7')) === 2093 && PS.midiName(PS.noteMidi('F#6')) === 'F#6' && PS.noteMidi('Bb6') === PS.noteMidi('A#6'), 'note names and pitches');
      const bad = PS.parse('tune MAIN.chime 1\ntone MAIN.tone 2000\nkeys C8..C6\n  MAIN.x\nwhistle');
      ok(bad.errors.length === 5 && bad.errors.map((e) => e.line).join() === '1,2,3,4,5', 'sound errors name their lines', JSON.stringify(bad.errors));
      const iss = PS.lint(PS.parse('tune Go MAIN.chime 1\ntone MAIN.beep {hz}'), (l) => (/^MAIN\.beep/.test(l) ? 'MAIN has no command beep' : ''));
      ok(iss.some((x) => x.line === 2 && /no command beep/.test(x.msg)) && iss.some((x) => /No stop line/.test(x.msg)), 'sound lint names missing commands and a missing stop');
      ok(PS.parse('tone MAIN.tone {hz}').keys.lo === PS.noteMidi('C6'), 'a tone without keys gets C6 to C8');
      // The demo's sound reads against the demo's own targets with nothing missing.
      const L = window.PLUMB.lang, dd = L.parseDefs(L.DEFAULT_DEFS);
      const chk = (line) => { const st = L.parseStep(line); const t = dd.targets[st.target]; const c = t && t.commands[st.cmd]; return !c ? 'missing ' + line : st.args.length !== c.params.length ? 'count ' + line : ''; };
      ok(!dd.errors.length && !PS.lint(PS.parse(L.DEFAULT_SOUND), chk).length, 'the demo sound names only the demo bench\'s commands', JSON.stringify(PS.lint(PS.parse(L.DEFAULT_SOUND), chk)));
      const sp = ST.create({ name: 'Sound bench', sound: 'stop MAIN.quiet' });
      ok(sp.bench.sound === 'stop MAIN.quiet', 'a bench keeps its sound text');
      ST.update(sp.id, { sound: 'stop MAIN.hush' });
      ok(ST.get(sp.id).bench.sound === 'stop MAIN.hush', 'a sound edit is a bench edit');
      ST.remove(sp.id);
    }

    // The board picture from a fab package (assets/boardpic.js): Fabcheck's made-up thermostat package.
    {
      const bytes = new Uint8Array(await (await fetch('../../pcb_dfm/demo/thermostat-main-pcba.zip')).arrayBuffer());
      const pic = await window.PlumbBoard.readPackage(bytes);
      const refs = pic.parts.map((p) => p.ref);
      ok(pic.size.w > 20 && pic.size.h > 20 && !!pic.outline, 'a fab package gives the board its size and outline');
      ok(['J1', 'J2', 'J3', 'J4', 'K1', 'K2'].every((r) => refs.includes(r)), 'a fab package gives its connectors and relays');
      ok(pic.parts.every((p) => p.x >= -1 && p.y >= -1 && p.x + p.w <= pic.size.w + 1 && p.y + p.h <= pic.size.h + 1), 'every connector sits on the board');
    }

    // The bench bridge's parser reads every corpus item as the page's does.
    await window.PlumbConformance(ok);
  } catch (e) {
    fail++; say('bad', 'ERROR ' + (e && e.stack || e));
    document.title = 'ERROR';
  } finally {
    clear();
  }
  say(fail ? 'bad' : 'ok', pass + ' passed, ' + fail + ' failed');
  if (document.title !== 'ERROR') document.title = fail ? 'FAIL' : 'PASS';
})();
