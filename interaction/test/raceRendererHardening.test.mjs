import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../web/raceRenderer.js', import.meta.url), 'utf8');
const ids = ['red', 'orange', 'yellow', 'green', 'blue', 'purple'];
const teams = ids.map(teamId => ({ teamId, totalTaps: 180, denom: 2, avgDisplay: '90.00', activeCount: 2 }));
const result = { ranking: [null, { teamId: 'red', rank: 1 }, { teamId: 'orange', rank: 2 }] };

function fixture(minimal = false) {
  const elements = new Map(), nodes = [], intervals = [], cleared = [], added = [], removed = [];
  const cues = [], killed = [], writes = [];
  let time = 0;
  function node() {
    const classes = new Set();
    const element = {
      children: [], dataset: {}, style: {}, classes, className: '', textContent: '',
      append(child) { this.children.push(child); },
      querySelector: get,
      classList: { toggle(name, on) {
        writes.push(name);
        if (on) classes.add(name);
        else classes.delete(name);
      } },
      set innerHTML(value) { assert.fail('HTML write: ' + value); },
    };
    const tracked = new Proxy(element, {
      set(target, key, value) {
        writes.push(key);
        return Reflect.set(target, key, value);
      },
    });
    nodes.push(tracked);
    return tracked;
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  }
  get('mascot').content = { firstElementChild: { cloneNode: node } };
  const window = {
    addEventListener: (...args) => added.push(args),
    removeEventListener: (...args) => removed.push(args),
    dispatchEvent: event => cues.push(event),
    gsap: {
      to(el, vars) { el.tween = vars; },
      fromTo() { writes.push('animation'); },
      ...(!minimal && { killTweensOf: targets => killed.push(targets) }),
    },
  };
  const render = runInNewContext(source.replace('export function', 'function') +
    '\ncreateRaceRenderer(document.getElementById("raceStage"))', {
    document: { getElementById: get, createElement: node }, window, CustomEvent,
    performance: { now: () => time },
    setInterval(fn, ms) { intervals.push({ fn, ms }); return 0; },
    ...(!minimal && { clearInterval: id => cleared.push(id) }),
  });
  const lanes = get('lanes').children.map(row => {
    const [, track, metric, badge] = row.children;
    const [fill, runner, target] = track.children;
    return { row, fill, runner, target, metric, badge };
  });
  const update = changes => render({ mode: 'race', state: 'RUNNING', connected: true,
    roundId: 1, serverNow: 1000, startAt: 6000, endAt: 36000, teams,
    coopTotal: 20, coopTarget: 40, chargeTarget: 100, ...changes }, true);
  function tick(ms) { time += ms; intervals[0].fn(); }
  return { render, update, tick, lanes, get, nodes, intervals, cleared, added, removed, cues, killed, writes };
}

function progress({ fill, runner }, expected) {
  assert.equal(fill.tween.scaleX, expected);
  assert.ok(Number.isFinite(fill.tween.scaleX) && fill.tween.scaleX >= 0 && fill.tween.scaleX <= 1);
  assert.equal(runner.tween.left, expected * 100 + '%');
}

test('destroy releases even a zero timer handle and makes queued callbacks and renders inert', () => {
  const f = fixture();
  assert.deepEqual(f.intervals.map(i => i.ms), [80]);
  assert.deepEqual(f.added.map(([name]) => name), ['interaction:race-baseline']);
  f.update({ state: 'COUNTDOWN' });
  f.tick(1000);
  assert.equal(f.get('strong').textContent, '4');
  const count = f.writes.length;
  f.render.destroy();
  f.tick(1000);
  f.added[0][1]({ detail: { seq: 1 } });
  f.render.resetBaseline();
  f.update({ state: 'PUBLISHED', lastCue: { seq: 42 } });
  f.render.destroy();
  assert.equal(f.writes.length, count);
  assert.deepEqual(f.cues, []);
  assert.deepEqual(f.cleared, [0]);
  assert.deepEqual(f.removed, f.added);
  assert.equal(f.killed.length, 1);
  assert.equal(f.killed[0].length, 15);
});

test('minimal VM can destroy without clearInterval or GSAP cleanup', () => {
  const f = fixture(true);
  f.update({});
  f.render.destroy();
  f.render.destroy();
  f.tick(5000);
  assert.deepEqual(f.removed, f.added);
});

test('only new safe integer cue sequences dispatch and invalid values cannot poison the baseline', () => {
  const f = fixture();
  for (const seq of [1, 1, '3', 3.2, -1, Infinity, NaN, 2 ** 53, 2]) f.update({ lastCue: { seq } });
  assert.deepEqual(f.cues.map(e => [e.type, e.detail.seq]), [['interaction:race-cue', 1], ['interaction:race-cue', 2]]);
});

test('charge rejects invalid targets across six lanes and caps valid progress', () => {
  const { update, lanes } = fixture();
  for (const chargeTarget of [0, -10, NaN, Infinity, -Infinity, undefined, null, '100']) {
    update({ mode: 'charge', chargeTarget: 50 });
    for (const lane of lanes) progress(lane, 1);
    update({ mode: 'charge', chargeTarget });
    for (const lane of lanes) {
      progress(lane, 0);
      assert.equal(lane.target.textContent, '');
    }
  }
});

test('bad averages cannot distort other teams in race or coop', () => {
  const { update, lanes } = fixture();
  for (const mode of ['race', 'coop']) {
    for (const invalid of [
      ...[0, -1, NaN, Infinity, undefined, Number.MIN_VALUE].map(denom => ({ denom })),
      ...[-50, NaN, Infinity, undefined].map(totalTaps => ({ totalTaps })),
    ]) {
      update({ mode, teams: [{ ...teams[0], ...invalid }, ...teams.slice(1)] });
      progress(lanes[0], 0);
      for (const lane of lanes.slice(1)) progress(lane, .5);
    }
  }
  for (const reachedSeq of [-2, NaN, Infinity, Number.MAX_VALUE]) {
    update({ mode: 'charge', teams: teams.map(team => ({ ...team, reachedSeq })) });
    for (const lane of lanes) {
      progress(lane, .9);
      assert.equal(lane.badge.textContent, '');
    }
  }
});

test('coop clamps totals and displays finite counts', () => {
  const { get, update } = fixture();
  for (const changes of [
    ...[0, -5, NaN, Infinity, undefined].map(coopTarget => ({ coopTarget })),
    ...[-10, NaN, Infinity, undefined].map(coopTotal => ({ coopTotal })),
  ]) {
    update({ mode: 'coop', coopTotal: 100 });
    assert.equal(get('coopFill').tween.scaleX, 1);
    update({ mode: 'coop', ...changes });
    assert.equal(get('coopFill').tween.scaleX, 0);
    assert.doesNotMatch(get('coopCount').textContent, /NaN|Infinity/);
  }
});

test('running clock respects finite start and end boundaries', () => {
  const { get, update, tick } = fixture();
  for (const key of ['serverNow', 'startAt', 'endAt']) {
    for (const value of [NaN, Infinity, -Infinity, undefined]) {
      update({ [key]: value });
      assert.doesNotMatch(get('clock').textContent, /NaN|Infinity/);
      assert.equal(get('raceOverlay').hidden, true);
    }
  }
  update({});
  tick(5000);
  assert.equal(get('strong').textContent, '出發！');
  tick(850);
  assert.equal(get('raceOverlay').hidden, true);
  tick(29150);
  assert.equal(get('strong').textContent, '結算中…');
});

test('partial and absent rosters reset stale medals and progress and ignore unknown lanes', () => {
  const { update, lanes } = fixture();
  assert.equal(lanes.length, 6);
  for (const roster of [[null, { teamId: 'rogue', totalTaps: 999, denom: 1 },
    { ...teams[4], totalTaps: 360 }, { ...teams[5], totalTaps: 90 }], null, undefined]) {
    update({ state: 'PUBLISHED', sealedResult: result });
    assert.ok(lanes[0].row.classes.has('champion'));
    for (const lane of lanes) progress(lane, .5);
    update({ teams: roster, state: 'PUBLISHED', sealedResult: result });
    if (roster) {
      progress(lanes[4], 1);
      progress(lanes[5], .25);
    }
    for (const lane of lanes.slice(0, roster ? 4 : 6)) {
      progress(lane, 0);
      assert.equal(lane.row.classes.has('champion'), false);
      assert.equal(lane.metric.textContent, '人均 0.00');
      assert.equal(lane.badge.textContent, '');
    }
  }
  update({ mode: 'charge', state: 'LOBBY', teams: null });
  for (const lane of lanes) {
    assert.equal(lane.target.textContent, '目標 100');
    assert.equal(lane.badge.textContent, '0 人就緒');
  }
});

test('countdown abort and publication replace all overlay and award state synchronously', () => {
  const { update, get, lanes, tick } = fixture();
  function overlay(title, caption, style) {
    assert.equal(get('strong').textContent, title);
    assert.equal(get('span').textContent, caption);
    assert.equal(get('raceOverlay').className, style);
    assert.equal(get('raceOverlay').hidden, !title);
  }
  function noAwards() {
    assert.equal(get('celebration').textContent, '');
    for (const lane of lanes) {
      assert.equal(lane.row.classes.has('champion'), false);
      assert.equal(lane.badge.textContent, '');
    }
  }
  update({ state: 'COUNTDOWN' });
  overlay('5', '', 'count');
  update({ state: 'ABORTED', sealedResult: result });
  tick(5000);
  overlay('本回合已中止', '', '');
  assert.equal(get('clock').textContent, '已中止');
  noAwards();
  update({ state: 'SEALED', sealedResult: result, coopUnlocked: true });
  overlay('結算中…', '正在核對六隊成績', '');
  noAwards();
  update({ state: 'PUBLISHED', sealedResult: result });
  overlay('', '', '');
  assert.equal(get('clock').textContent, '最終結果');
  assert.ok(lanes[0].row.classes.has('champion'));
  assert.equal(lanes[0].badge.textContent, '🥇');
  assert.equal(lanes[1].badge.textContent, '#2');
  assert.equal(get('celebration').textContent, '恭喜冠軍！');
  update({ state: 'PUBLISHED', sealedResult: result, coopUnlocked: true, coopTotal: 30 });
  assert.equal(get('celebration').textContent, '全場彩蛋解鎖！');
  assert.ok(get('coopFill').tween.duration > 0);
  update({ state: 'LOBBY', roundId: 2, coopTotal: 30 });
  assert.equal(get('coopFill').tween.duration, 0);
  assert.equal(get('celebration').textContent, '');
  for (const lane of lanes) {
    assert.equal(lane.row.classes.has('champion'), false);
    assert.equal(lane.fill.tween.duration, 0);
    assert.equal(lane.badge.textContent, '2 人就緒');
  }
});

test('single VM-compatible export and no HTML or code execution sinks', () => {
  assert.equal(source.match(/\bexport\b/g)?.length, 1);
  assert.match(source, /export function createRaceRenderer\(stage\)/);
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\s*\.\s*write|\beval\b|new\s+Function|\.on\w+\s*=|setAttribute\(['"]on/i);
});

test('untrusted strings only reach literal display text', () => {
  const { update, nodes, get, lanes } = fixture();
  const payload = '<img src=x onerror=alert(1)>';
  const roster = [{ ...teams[0], avgDisplay: payload }, { teamId: payload }];
  update({ mode: payload, state: payload, teams: roster, sealedResult: payload });
  assert.equal(get('raceMode').textContent, '');
  update({ mode: 'constructor', state: 'PUBLISHED', teams: roster,
    sealedResult: { ranking: [{ teamId: 'red', rank: payload }, { teamId: payload, rank: 1 }] } });
  assert.equal(get('raceMode').textContent, '');
  assert.equal(get('celebration').textContent, '多謝全場參與！');
  assert.equal(lanes[0].badge.textContent, '');
  assert.equal(lanes[0].metric.textContent, '人均 ' + payload);
  for (const node of nodes) {
    assert.ok(!node.className.includes(payload) && !node.classes.has(payload));
    if (node !== lanes[0].metric) assert.ok(!node.textContent.includes(payload));
  }
});
