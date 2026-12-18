import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { defaults } from '../server/store.mjs';
import { renderPortal, renderPrintSheetHtml, renderSingleCardHtml } from '../server/cardRenderer.mjs';
import { computeDammDigit, formatGroupedCode } from '../src/scoring/codeCheck.js';
import { createProjectionController } from '../web/projection.js';

const secret = 'card-layout-test';
const people = Array.from({ length: 6 }, (_, i) => {
  const digits = String(12345 + i);
  return {
    name: '姓名' + i, department: 'Sales', tableNo: '12', teamId: 'red',
    gameCode: digits + computeDammDigit(digits), seatNonce: 'seat_0' + i, tokenVersion: 1,
  };
});

function slots(html) {
  return html.split('<section class="sheet">').slice(1).map(sheet =>
    [...sheet.split('</section>')[0].matchAll(/<article class="(front|back)"[^>]*>[\s\S]*?<strong>(.*?)<\/strong>[\s\S]*?<\/article>|<div(?: class="blank" aria-hidden="true")?><\/div>/g)]
      .map(match => match[1] ? match[1] + ' ' + match[2] : null));
}

for (const count of [1, 2, 3, 4, 5, 6]) {
  test('long-edge duplex slots for ' + count + ' participants', async () => {
    const batch = people.slice(0, count);
    const expected = [];
    for (let i = 0; i < count; i += 4) {
      const codes = batch.slice(i, i + 4).map(p => formatGroupedCode(p.gameCode));
      const [a, b, c, d] = codes;
      expected.push(codes.map(code => 'front ' + code),
        [b, a, d, c].map(code => code ? 'back ' + code : null));
    }
    assert.deepEqual(slots(await renderPrintSheetHtml(batch, defaults, secret)), expected);
    if (count === 1) {
      assert.deepEqual(slots(await renderSingleCardHtml(batch[0], defaults, secret)), expected);
    }
  });
}

function checkRule(css, selector, ...declarations) {
  const rule = css.split('}').find(part => part.trim().startsWith(selector + '{'));
  assert.ok(rule, selector);
  const values = rule.split('{')[1].toLowerCase().split(';');
  for (const declaration of declarations) {
    assert.ok(values.includes(declaration), selector + ' needs ' + declaration);
  }
}

test('long bilingual fields, fixed A4 cells and QR quiet zones', async () => {
  const person = { ...people[0], name: '陳'.repeat(50) + 'W'.repeat(50),
    department: 'Development'.repeat(6) + '部'.repeat(34) };
  const config = { ...defaults, eventTitle: '宴'.repeat(100), picsContact: '聯'.repeat(100),
    picsAddress: '址'.repeat(100), purgeDate: '期'.repeat(100) };
  const html = await renderSingleCardHtml(person, config, secret);
  assert.ok(html.includes('<article class="front" data-compact>'));
  assert.ok(html.includes('<div class="pics" data-compact>'));
  for (const field of [person.name, person.department, config.eventTitle, config.picsContact,
    config.picsAddress, config.purgeDate]) assert.ok(html.includes(field));
  const css = html.match(/<style>([\s\S]+?)<\/style>/)[1];
  checkRule(css, '@page', 'size:a4 portrait', 'margin:10mm');
  const exact = ['print-color-adjust:exact', '-webkit-print-color-adjust:exact'];
  checkRule(css, '.sheet', 'width:190mm', 'height:276mm',
    'grid-template:repeat(2,minmax(0,1fr))/repeat(2,minmax(0,1fr))',
    'break-after:page', 'page-break-after:always', 'break-inside:avoid', 'page-break-inside:avoid', ...exact);
  checkRule(css, '.sheet:last-child', 'break-after:auto', 'page-break-after:auto');
  assert.ok(css.includes('@media print{body{background:#fff}.sheet{margin:0}}'));
  const wrap = ['overflow-wrap:anywhere', 'word-break:break-word'];
  checkRule(css, 'article', 'min-width:0', 'min-height:0', 'overflow:hidden',
    'padding:4mm 4.5mm', 'gap:1.5mm', ...wrap);
  checkRule(css, 'h1,h2,p,.team,.pics', 'max-width:100%', ...wrap);
  checkRule(css, 'h1', 'font-size:14pt', 'line-height:1.2');
  checkRule(css, 'h2', 'font-size:16pt', 'line-height:1.2');
  checkRule(css, '.pics', 'font-size:8.5pt', 'line-height:1.3', 'padding-top:1.5mm');
  checkRule(css, 'strong', 'white-space:nowrap');
  checkRule(css, '.team', ...exact);
  checkRule(css, 'svg', 'width:44mm', 'height:44mm', 'flex:none', 'padding:3.5mm',
    'background:#fff', 'display:block', ...exact);
  checkRule(css, '.back svg', 'width:34mm', 'height:34mm', 'padding:3.5mm');
  const sizes = [...html.matchAll(/<svg[^>]+viewBox="0 0 (\d+) \d+"/g)].map(m => Number(m[1]));
  assert.equal(sizes.length, 2);
  sizes.forEach((size, i) => assert.ok(1 + 3.5 * size / (i ? 27 : 37) >= 4));
});

const attack = '<img src=x onerror="alert(1)">\'&';
test('all untrusted print fields escape tags, quotes and ampersands', async () => {
  const person = { ...people[0] }, config = { ...defaults };
  const fields = ['name', 'department', 'tableNo', 'eventTitle', 'picsContact', 'picsAddress', 'purgeDate'];
  for (const field of fields) (field in person ? person : config)[field] = field + attack;
  const html = await renderSingleCardHtml(person, config, secret);
  for (const field of fields) {
    assert.ok(html.includes(field + '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;'));
  }
  assert.doesNotMatch(html, /<img|<[^>]*\sonerror=/i);
});

test('portal accepts normalized codes only', async () => {
  const person = people[0];
  for (const gameCode of [attack, '', '123', '000000', person.gameCode + '&x=1',
    person.gameCode.slice(0, 5) + ((Number(person.gameCode[5]) + 1) % 10)]) {
    await assert.rejects(renderPortal({ ...person, gameCode }, defaults, secret),
      { code: 'INVALID_CODE', status: 400 });
  }
  const gameCode = formatGroupedCode(person.gameCode).replace('123 ', '１２３　');
  const { portalUrl } = await renderPortal({ ...person, gameCode }, defaults, secret);
  assert.ok(portalUrl.endsWith('&c=' + person.gameCode));
});

test('projection avoids HTML injection and dynamic code execution', async () => {
  const js = await readFile(new URL('../web/projection.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\s*\.\s*write|eval|new\s+Function/);
});

function fixture() {
  const node = id => ({
    id, dataset: {}, children: [], textContent: '',
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
  });
  const panels = ['standby', 'leaderboard', 'draw', 'raceStage'].map(node);
  const nodes = Object.fromEntries([...panels, ...['mode', 'leaders', 'cutoff', 'cards', 'page', 'connection']
    .map(node)].map(item => [item.id, item]));
  const doc = { createElement: node, getElementById: id => nodes[id], querySelectorAll: () => panels };
  const stream = {
    addEventListener(type, fn) { this[type] = fn; },
    removeEventListener(type, fn) { assert.equal(this[type], fn); delete this[type]; },
    close() { this.closed = true; },
  };
  const races = [], syncs = [], timers = new Map();
  let nextId = 0;
  const audio = { stops: 0, stopNow() { this.stops++; }, sync(...args) { syncs.push(args); } };
  const controller = createProjectionController({
    doc, stream, audio, race: (...args) => races.push(args),
    setIntervalFn(fn, delay) {
      assert.equal(delay, 8000);
      timers.set(nextId, fn);
      return nextId++;
    },
    clearIntervalFn(id) { assert.ok(timers.delete(id)); },
  });
  assert.equal(stream.projection, controller.handleEvent);
  assert.equal(stream.onerror, controller.handleError);
  return { nodes, stream, races, syncs, audio, timers, destroy: controller.destroy,
    send: state => stream.projection({ data: JSON.stringify(state) }),
    visible: id => assert.deepEqual(panels.filter(p => !p.hidden).map(p => p.id), [id]) };
}

test('leaderboard and winner values stay literal text', () => {
  const { send, visible, nodes } = fixture();
  send({ stageView: 'leaderboard', top10: [{ rank: attack, codeGrouped: attack, displayScore: attack }] });
  visible('leaderboard');
  const labels = parent => parent.children[0].children.map(child => child.textContent);
  assert.deepEqual(labels(nodes.leaders), [attack, attack, attack]);
  assert.equal(nodes.cutoff.textContent, '入圍 0 人　·　入圍分數 —');
  send({ stageView: 'leaderboard', top10: {} });
  assert.equal(nodes.leaders.children.length, 0);
  send({ stageView: 'draw', winners: [{ order: attack, codeGrouped: attack }] });
  visible('draw');
  assert.deepEqual(labels(nodes.cards), ['No. ' + attack, attack, '請領獎']);
});

test('ignore invalid frames and keep a visible section for unknown views and empty draws', () => {
  const { send, stream, visible, syncs, races } = fixture();
  send({ stageView: 'leaderboard' });
  for (const data of ['{', 'null', '[]', 'false', '12', '"race"']) stream.projection({ data });
  visible('leaderboard');
  assert.equal(syncs.length, 1);
  assert.equal(races.length, 1);
  for (const state of [{}, { stageView: attack }, { stageView: 'constructor' },
    ...[[], undefined, 'invalid', {}].map(winners => ({ stageView: 'draw', winners }))]) {
    send(state);
    visible('standby');
  }
});

for (const fallbackMode of [null, 'menti-100-points', 'offline-easter-egg']) {
  test('race disconnect and audio baseline with fallback ' + fallbackMode, () => {
    const { nodes: { connection }, stream, send, visible, races, syncs, audio } = fixture();
    const race = { connected: true, fallbackMode, lastCue: { seq: 11 } };
    const state = { stageView: 'race', race, audio: { enabled: true } };
    send(state);
    send(state);
    visible('raceStage');
    stream.onerror();
    stream.projection({ data: '{' });
    assert.equal(audio.stops, 1);
    assert.equal(connection.textContent, '重新連線中');
    assert.equal(connection.dataset.state, 'reconnecting');
    assert.deepEqual(races.at(-1), [{ ...race, connected: false }, true]);
    assert.deepEqual(races.at(-2), [race, true]);
    send(state);
    assert.equal(connection.textContent, '');
    assert.ok(!('state' in connection.dataset));
    send(state);
    assert.deepEqual(syncs, [true, false, true, false].map(baseline => [state.audio, baseline, 11]));
    send({ stageView: 'standby' });
    stream.onerror();
    assert.equal(races.length, 6);
  });
}

test('draw rotates once per page, replaces stale timers and releases resources', () => {
  const { send, nodes, timers, stream, destroy } = fixture();
  const winners = Array.from({ length: 7 }, (_, i) => ({ order: i + 1 }));
  const state = { stageView: 'draw', winners };
  send(state);
  assert.equal(nodes.cards.children.length, 6);
  timers.get(0)();
  assert.equal(nodes.page.textContent, '2 / 2');
  assert.equal(nodes.cards.children.length, 1);
  send(state);
  assert.equal(nodes.page.textContent, '2 / 2');
  timers.get(0)();
  assert.equal(nodes.page.textContent, '1 / 2');
  winners[0].claimed = true;
  send(state);
  assert.deepEqual([...timers.keys()], [1]);
  send({ stageView: 'draw', winners: winners.slice(0, 1) });
  assert.equal(timers.size, 0);
  send(state);
  send({ stageView: 'leaderboard' });
  assert.equal(timers.size, 0);
  send(state);
  destroy();
  assert.equal(timers.size, 0);
  assert.equal(stream.projection, undefined);
  assert.equal(stream.onerror, null);
  assert.equal(stream.closed, true);
});

test('projection keeps reconnect badge above controls and centered race overlay', async () => {
  const css = await readFile(new URL('../web/projection.css', import.meta.url), 'utf8');
  checkRule(css, 'main', 'aspect-ratio:16/9', 'container-type:inline-size');
  checkRule(css, '#connection:empty', 'display:none');
  checkRule(css, '#connection', 'z-index:4', 'background:#071f24d9', 'font-weight:700');
  checkRule(css, '#connection[data-state="reconnecting"]', 'background:#6b2314eb',
    'border-color:#ff9b82', 'color:#fffaf0');
  checkRule(css, '.audioControls', 'z-index:3');
  checkRule(css, '#raceOverlay', 'padding:0 5cqw', 'text-align:center', 'z-index:2', 'overflow-wrap:anywhere');
  checkRule(css, '.entry,.card', 'min-width:0', 'overflow:hidden');
  checkRule(css, '.entry span', 'white-space:nowrap');
  checkRule(css, '.lane', 'grid-template-columns:16cqw minmax(0,1fr) 16cqw 10cqw');
});
