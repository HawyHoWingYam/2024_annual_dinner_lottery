import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { signSeatToken } from '../src/hmac.js';

const [app, html, css] = await Promise.all(['app.js', 'index.html', 'styles.css'].map(
  name => readFile(new URL('../public/' + name, import.meta.url), 'utf8')
));
const token = await signSeatToken({ teamId: 'red', seatNonce: 'mobile01', ver: 1 }, 'test-secret');
const menti = 'https://www.menti.com/abc';
const hash = '#' + new URLSearchParams({ t: token, c: '583723', m: menti });
const storageKey = 'onigiri.card.v1';

function portal({ fragment = hash, userAgent = '', storage = new Map(), session = {},
  clipboard, exec = () => true, historyBlocked = false } = {}) {
  const elements = {};
  for (const [, id] of html.matchAll(/\bid="(\w+)"/g)) {
    elements[id] = {
      addEventListener(name, fn) { this[name] = fn; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  const location = new URL('https://example.test/player' + fragment);
  const paths = [];
  const opened = [];
  const actions = [];
  const field = {
    setAttribute(name, value) { this[name] = value; },
    focus(options) { actions.push(['focus', options.preventScroll]); },
    select() { actions.push('select'); },
    setSelectionRange(start, end) { actions.push([start, end]); },
    remove() { actions.push('remove'); },
  };
  runInNewContext(app, {
    URL, URLSearchParams, location, navigator: { userAgent, clipboard },
    history: {
      replaceState(state, title, path) {
        paths.push(path);
        if (historyBlocked) throw new Error('blocked');
        location.href = new URL(path, location);
      },
    },
    sessionStorage: {
      removeItem: key => storage.delete(key),
      setItem: (key, value) => storage.set(key, value),
      getItem: key => storage.get(key) ?? null,
      ...session,
    },
    window: {
      addEventListener() {},
      open(...args) { opened.push(args); return null; },
      scrollX: 8, scrollY: 240,
      scrollTo(x, y) { actions.push(['scroll', x, y]); },
    },
    document: {
      getElementById: id => elements[id],
      documentElement: { style: { setProperty() {} } },
      activeElement: { focus(options) { actions.push(['restore', options.preventScroll]); } },
      createElement(tag) { field.tag = tag; return field; },
      body: { append(el) { actions.push(['append', el.tag]); } },
      execCommand(command) { actions.push(command); return exec(); },
    },
  });
  return { ...elements, paths, location, storage, opened, actions, field };
}

const running = {
  roundId: 'clock', state: 'RUNNING', mode: 'race', coopTarget: 100,
  startAt: 10000, endAt: 40000, sealAt: 45000, batchIntervalMs: 5000, batchCount: 6,
};

function raceClock(source = 'performance', autoHello = true) {
  const clock = { wallNow: 10000, perfNow: 1000 };
  const elements = {};
  for (const [, id] of html.matchAll(/\bid="(\w+)"/g)) {
    elements[id] = {
      addEventListener(name, fn) { this[name] = fn; },
      setAttribute(name, value) { this[name] = value; },
    };
  }
  let ws, ticker;
  const timers = new Set();
  class Socket {
    static OPEN = 1;
    readyState = 1;
    frames = [];
    constructor() { ws = this; }
    send(data) { this.frames.push(JSON.parse(data)); }
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  }
  const probe = runInNewContext(app + `
    ;({ sendPing, get offset() { return offset; }, get bestRtt() { return bestRtt; },
      get hasRttOffset() { return hasRttOffset; } })`, {
    URL, URLSearchParams, WebSocket: Socket, location: new URL('https://example.test/' + hash),
    Date: { now: () => clock.wallNow },
    ...(source === 'absent' ? {} : { performance: { now: () => source === 'NaN' ? NaN : clock.perfNow } }),
    Math: Object.assign(Object.create(Math), { random: () => 0.8 }),
    setInterval(fn) { ticker = fn; return 1; }, clearInterval() { ticker = null; },
    setTimeout(fn) { timers.add(fn); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    history: { replaceState() {} }, navigator: { userAgent: '' },
    sessionStorage: { getItem() {}, setItem() {}, removeItem() {} },
    window: { addEventListener() {} },
    document: {
      getElementById: id => elements[id], visibilityState: 'visible', addEventListener() {},
      documentElement: { style: { setProperty() {} } }, body: { classList: { toggle() {} } },
    },
  });
  elements.join.click();
  const hello = (state = 'RUNNING') => ws.receive({
    ...running, state, type: 'hello', serverNow: 10000, confirmedTaps: 0, ackedSeqs: [],
  });
  if (autoHello) hello();
  return { clock, ws, hello, probe, status: elements.status, tick: () => ticker(), tap: elements.tap, local: elements.local,
    click: () => elements.tap.click({ isTrusted: true }) };
}

const countdown = { ...running, type: 'state', state: 'COUNTDOWN', serverNow: 10000, startAt: 20000 };
const limited = { type: 'ack', ok: false, code: 'RATE_LIMITED' };
const ping = seq => ({ type: 'ping', seq });

test('W-06 a new send expires a stuck ping at exactly 3000 ms', () => {
  const { clock, ws, probe } = raceClock('performance', false);
  ws.onopen();
  clock.perfNow = 3999;
  assert.equal(probe.sendPing(), false);
  assert.deepEqual(ws.frames, [ping(1)]);
  clock.perfNow = 4000;
  assert.equal(probe.sendPing(), true);
  assert.deepEqual(ws.frames, [ping(1), ping(2)]);
  ws.receive({ type: 'pong', seq: 1, serverNow: 12000 });
  assert.equal(probe.hasRttOffset, false);
  clock.perfNow = 4100;
  ws.receive({ type: 'pong', seq: 2, serverNow: 13050 });
  assert.equal(probe.offset, 9000);
});

test('W-06 RATE_LIMITED allows immediate calibration at countdown', () => {
  const { clock, ws, hello, probe, status, tick } = raceClock('performance', false);
  ws.onopen();
  hello('LOBBY');
  ws.receive(limited);
  assert.equal(status.textContent, '傳送過密，請稍候再試。');
  tick();
  assert.deepEqual(ws.frames, [ping(1)]);
  clock.perfNow = 1200;
  ws.receive(countdown);
  assert.deepEqual(ws.frames, [ping(1), ping(2)]);
  clock.perfNow = 1300;
  ws.receive({ type: 'pong', seq: 2, serverNow: 10250 });
  assert.equal(probe.hasRttOffset, true);
  assert.equal(probe.offset, 9000);
});

test('W-06 countdown refines a congested lobby sample once per round', () => {
  const { clock, ws, hello, probe, tick } = raceClock('performance', false);
  ws.onopen();
  hello('LOBBY');
  clock.perfNow = 4000;
  ws.receive({ type: 'pong', seq: 1, serverNow: 11500 });
  assert.equal(probe.bestRtt, 3000);
  assert.equal(probe.offset, 9000);
  ws.receive(countdown);
  assert.deepEqual(ws.frames, [ping(1), ping(2)]);
  ws.receive(countdown);
  tick();
  clock.perfNow = 4100;
  ws.receive({ type: 'pong', seq: 2, serverNow: 12050 });
  assert.equal(probe.bestRtt, 100);
  assert.equal(probe.offset, 8300); // 30% of 9000 + 70% of 8000
  ws.receive(countdown);
  tick();
  assert.deepEqual(ws.frames, [ping(1), ping(2)]);
  ws.receive({ ...countdown, roundId: 'next' });
  assert.deepEqual(ws.frames, [ping(1), ping(2), ping(3)]);
});

test('W-06 countdown waits for a dropped lobby ping and retries only once', () => {
  const { clock, ws, hello, tick } = raceClock('performance', false);
  ws.onopen();
  hello('LOBBY');
  clock.perfNow = 2000;
  ws.receive(countdown);
  clock.perfNow = 3999;
  tick();
  assert.deepEqual(ws.frames, [ping(1)]);
  clock.perfNow = 4000;
  tick();
  assert.deepEqual(ws.frames, [ping(1), ping(2)]);
  clock.perfNow = 7000;
  tick();
  assert.deepEqual(ws.frames, [ping(1), ping(2)]);
});

test('W-06 direct countdown joins reuse the opening ping or retry once on failure', () => {
  for (const outcome of ['pong', 'limited', 'timeout']) {
    const { clock, ws, hello, tick } = raceClock('performance', false);
    ws.onopen();
    hello('COUNTDOWN');
    assert.deepEqual(ws.frames, [ping(1)]);
    if (outcome === 'pong') ws.receive({ type: 'pong', seq: 1, serverNow: 10000 });
    if (outcome === 'limited') ws.receive(limited);
    if (outcome === 'timeout') clock.perfNow = 4000;
    tick();
    const expected = outcome === 'pong' ? [ping(1)] : [ping(1), ping(2)];
    assert.deepEqual(ws.frames, expected);
    if (outcome !== 'pong') ws.receive(limited);
    clock.perfNow = 7000;
    tick();
    assert.deepEqual(ws.frames, expected);
  }
});

test('C-05 midpoint calibration survives delayed state and sends batch six before seal', () => {
  const { clock, ws, hello, probe, tick, click } = raceClock('performance', false);
  ws.onopen();
  assert.deepEqual(ws.frames, [{ type: 'ping', seq: 1 }]);
  clock.perfNow = 4100;
  hello();
  assert.equal(probe.offset, 5900);
  clock.perfNow = 7200;
  ws.receive({ type: 'pong', seq: 1, serverNow: 13100 });
  assert.equal(probe.offset, 9000);
  clock.perfNow = 10500;
  ws.receive({ ...running, type: 'state', serverNow: 17000 });
  assert.equal(probe.offset, 9000);
  clock.perfNow = 27000;
  tick();
  click();
  const last = () => ws.frames.filter(f => f.type === 'batch' && f.seq === 6);
  clock.perfNow = 32599;
  tick();
  assert.equal(last().length, 0);
  clock.perfNow = 32600;
  tick();
  assert.equal(last().length, 1);
  assert.equal(last()[0].delta, 1);
  assert.ok(clock.perfNow + probe.offset < running.sealAt);
  ws.receive({ ...running, type: 'state', serverNow: 42000 });
  clock.perfNow += 549;
  tick();
  assert.equal(last().length, 1);
  clock.perfNow++;
  tick();
  assert.equal(last().length, 2);
});

test('C-05 smooths a faster midpoint sample and rejects a slow outlier', () => {
  const { clock, ws, probe } = raceClock();
  ws.onopen();
  clock.perfNow = 1200;
  ws.receive({ type: 'pong', seq: 1, serverNow: 10100 });
  assert.equal(probe.offset, 9000);
  probe.sendPing();
  clock.perfNow = 1300;
  ws.receive({ type: 'pong', seq: 2, serverNow: 10350 });
  assert.equal(probe.offset, 9070);
  probe.sendPing();
  clock.perfNow = 2300;
  ws.receive({ type: 'pong', seq: 3, serverNow: 15000 });
  assert.equal(probe.offset, 9070);
});

test('C-05 lobby heartbeat follows elapsed time across clock corrections', () => {
  const { clock, ws, hello, tick } = raceClock('performance', false);
  hello('LOBBY');
  clock.wallNow -= 60000;
  clock.perfNow = 8999;
  ws.receive({ ...running, state: 'LOBBY', type: 'state', serverNow: 16000 });
  assert.equal(ws.frames.length, 0);
  clock.perfNow++;
  tick();
  assert.deepEqual(ws.frames, [{ type: 'heartbeat' }]);
});

test('C-05 early batch retry waits exactly 550 ms across clock corrections', () => {
  const { clock, ws, click, tick } = raceClock();
  click();
  clock.perfNow = 8000;
  tick();
  const first = ws.frames[0];
  assert.equal(first.seq, 1);
  ws.receive({ type: 'ack', ok: false, code: 'EARLY_BATCH', seq: 1 });
  clock.wallNow -= 60000;
  ws.receive({ ...running, type: 'state', serverNow: 15500 });
  clock.perfNow += 549;
  tick();
  assert.equal(ws.frames.length, 1);
  clock.perfNow++;
  tick();
  assert.deepEqual(ws.frames, [first, first]);
});

test('P2-2 mapped ack notices use HK Traditional Chinese', () => {
  for (const [code, expected] of Object.entries({
    ROUND_CLOSED: '本回合已結束，請留意大屏幕。',
    INVALID_STATE: '回合狀態已更新，請稍候再試。',
    CUTOFF_PASSED: '已截數，最後批次未能計入。',
    CONFLICT_BATCH: '批次同步衝突，保留已確認次數。',
    RATE_LIMITED: '傳送過密，請稍候再試。',
    ROUND_MISMATCH: '回合已更新，請重新連線。',
    NOT_RUNNING: '現非作答時段。',
  })) {
    const { ws, status } = raceClock();
    ws.receive({ type: 'ack', ok: false, code });
    assert.equal(status.textContent, expected, code);
    assert.doesNotMatch(status.textContent, /[A-Za-z]/);
  }
});

test('P2-2 unknown, missing and inherited ack codes use the generic notice', () => {
  for (const code of [
    'INVALID_MESSAGE', 'INVALID_SEQ', 'INVALID_DELTA', 'INVALID_BATCH',
    'UNEXPECTED_SERVER_CODE', '', undefined, null, 'toString', 'constructor',
  ]) {
    const { ws, status } = raceClock();
    ws.receive({ type: 'ack', ok: false, code });
    assert.equal(status.textContent, '同步暫時異常，系統會自動重試。', JSON.stringify({ code }));
    assert.doesNotMatch(status.textContent, /[A-Za-z]/);
  }
});

test('C-05 ack notice expires after exactly four seconds across clock corrections', () => {
  const { clock, ws, status, tick } = raceClock();
  const normal = status.textContent;
  ws.receive({ type: 'ack', ok: false, code: 'TEST_ERROR' });
  clock.wallNow -= 60000;
  ws.receive({ ...running, type: 'state', serverNow: 11000 });
  clock.perfNow += 3999;
  tick();
  assert.equal(status.textContent, '同步暫時異常，系統會自動重試。');
  assert.doesNotMatch(status.textContent, /TEST_ERROR/);
  clock.perfNow++;
  tick();
  assert.equal(status.textContent, normal);
});

test('A-F13 keeps tap buckets on schedule across forward and backward wall clock jumps', () => {
  const { clock, ws, tick, tap, local, click } = raceClock();
  clock.wallNow = 11000;
  clock.perfNow = 2000;
  click();
  click();
  assert.equal(local.textContent, 2);
  clock.wallNow += 60000;
  clock.perfNow = 3000;
  tick();
  assert.equal(tap.disabled, false);
  assert.equal(ws.frames.length, 0);
  clock.perfNow = 3500;
  click();
  assert.equal(local.textContent, 3);
  clock.perfNow = 4000;
  ws.receive({ ...running, type: 'state', serverNow: 13000 });
  clock.perfNow = 4500;
  click();
  assert.equal(local.textContent, 4);
  clock.perfNow = 8000;
  tick();
  assert.deepEqual(ws.frames, [
    { type: 'batch', roundId: running.roundId, seq: 1, delta: 4, missedBatches: [] },
  ]);
  ws.receive({ type: 'ack', roundId: running.roundId, ok: true, ackedSeqs: [1], confirmedTaps: 4 });
  clock.perfNow = 9000;
  clock.wallNow -= 60000;
  tick();
  click();
  assert.equal(local.textContent, 5);
  clock.perfNow = 13000;
  tick();
  assert.deepEqual(ws.frames.filter(frame => frame.type === 'batch').slice(1), [
    { type: 'batch', roundId: running.roundId, seq: 2, delta: 1, missedBatches: [] },
  ]);
});

for (const source of ['absent', 'NaN']) {
  test(`A-F13 uses wall time when performance clock is ${source}`, () => {
    const { clock, ws, tick, local, click } = raceClock(source);
    clock.wallNow = 11000;
    click();
    click();
    assert.equal(local.textContent, 2);
    clock.wallNow = 16999;
    tick();
    assert.equal(ws.frames.length, 0);
    clock.wallNow = 17000;
    tick();
    assert.deepEqual(ws.frames, [
      { type: 'batch', roundId: running.roundId, seq: 1, delta: 2, missedBatches: [] },
    ]);
  });
}

function event(props) {
  return { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...props };
}

test('F01 only repeated activation keys are suppressed', () => {
  const { tap } = portal();
  for (const props of [{ key: 'Enter' }, { key: ' ' }, { key: 'Spacebar' }, { code: 'Space' },
    { key: 'Tab' }, { key: 'Escape' }]) {
    for (const repeat of [true, false]) {
      const ev = event({ ...props, repeat });
      tap.keydown(ev);
      assert.equal(ev.defaultPrevented, repeat && !['Tab', 'Escape'].includes(ev.key), JSON.stringify(ev));
    }
  }
});

function rule(selector, source = css) {
  const start = source.indexOf(selector + ' {');
  assert.ok(start >= 0, 'Missing ' + selector);
  return source.slice(start, source.indexOf('}', start) + 1).replace(/\s+/g, ' ');
}

test('F04 main respects each safe area across breakpoints', () => {
  const wide = rule('@media (min-width: 600px)');
  const compact = rule('@media (max-width: 360px), (max-height: 650px)');
  assert.match(rule('main', wide), /padding-top: max\(6svh, env\(safe-area-inset-top\)\)/);
  assert.doesNotMatch(compact, /padding:\s*14px\s*;/);
  for (const [source, sizes] of [[css, [20, 20, 26, 20]], [compact, [14, 14, 14, 14]]]) {
    const padding = ['top', 'right', 'bottom', 'left'].map((side, i) =>
      'max(' + sizes[i] + 'px, env(safe-area-inset-' + side + '))').join(' ');
    assert.ok(rule('main', source).includes('padding: ' + padding + ';'));
  }
});

test('F04 contain vertical overscroll and allow touch manipulation during play', () => {
  assert.match(rule('body'), /overscroll-behavior-y: contain/);
  assert.match(rule('body.playing'), /overscroll-behavior-y: contain/);
  assert.match(rule('body.playing'), /touch-action: manipulation/);
});

test('F05 a verified card survives reload without the fragment', () => {
  const ui = portal();
  assert.deepEqual(ui.paths, ['/player']);
  assert.equal(ui.location.hash, '');
  const reload = portal({ fragment: '', storage: ui.storage });
  assert.equal(reload.code.textContent, '583 723');
  assert.equal(reload.direct.href, menti);
  assert.deepEqual(reload.paths, []);
});

for (const [reason, options] of Object.entries({
  'write blocked': { session: { setItem() { throw new Error('private'); } } },
  'write dropped': { session: { setItem() {} } },
  'read blocked': { session: { getItem() { throw new Error('private'); } } },
  'read mismatch': { session: { getItem: () => 'stale' } },
  WeChat: { userAgent: 'MicroMessenger' },
})) {
  test('F05 preserve fragment on ' + reason, () => {
    const ui = portal(options);
    assert.deepEqual(ui.paths, []);
    assert.equal(ui.location.hash, hash);
    assert.equal(ui.code.textContent, '583 723');
  });
}

test('F05 history failure leaves the card usable', () => {
  const ui = portal({ historyBlocked: true });
  assert.equal(ui.location.hash, hash);
  assert.equal(ui.copy.href, menti);
});

test('F05 invalid fragment clears the previous card before validation', () => {
  const { storage } = portal();
  assert.ok(storage.has(storageKey));
  const ui = portal({ fragment: hash.replace('583723', '583726'), storage });
  assert.equal(storage.size, 0);
  assert.equal(ui.copy['aria-disabled'], 'true');
  assert.deepEqual(ui.paths, []);
});

test('F06 primary clicks wait for clipboard success and suppress duplicate navigation', async () => {
  const pending = Promise.withResolvers();
  const writes = [];
  const ui = portal({ clipboard: { writeText(code) { writes.push(code); return pending.promise; } } });
  const first = event({ button: 0 });
  const done = ui.copy.click(first);
  assert.ok(first.defaultPrevented);
  const second = event();
  await ui.copy.click(second);
  assert.ok(second.defaultPrevented);
  assert.deepEqual(writes, ['583723']);
  assert.deepEqual(ui.opened, []);
  pending.resolve();
  await done;
  assert.deepEqual(ui.opened, [[menti, '_blank', 'noopener,noreferrer']]);
  assert.equal(ui.toast.textContent, '已複製六位數代號！若未自動開啟，請點右側連結。');
  assert.deepEqual(ui.actions, []);
});

test('F06 failed copy keeps the code visible and allows retry', async () => {
  let success = false;
  const ui = portal({
    clipboard: { async writeText() { throw new Error('denied'); } },
    exec: () => success,
  });
  const ev = event();
  await ui.copy.click(ev);
  assert.ok(ev.defaultPrevented);
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.code.textContent, '583 723');
  assert.equal(ui.direct.href, menti);
  assert.equal(ui.toast.textContent, '未能自動複製，請照上方六位數代號輸入，再點右側連結前往 Menti。');
  success = true;
  await ui.copy.click(event());
  assert.equal(ui.opened.length, 1);
});

test('F06 selection fallback restores focus and scroll even if copying throws', async () => {
  const ui = portal({ exec() { throw new Error('unsupported'); } });
  await ui.copy.click(event());
  assert.equal(ui.field.className, 'clip');
  assert.equal(ui.field.readOnly, true);
  assert.equal(ui.field.tabIndex, -1);
  assert.equal(ui.field['aria-hidden'], 'true');
  assert.equal(ui.field.value, '583723');
  assert.deepEqual(ui.actions, [
    ['append', 'textarea'], ['focus', true], 'select', [0, 6], 'copy',
    'remove', ['scroll', 8, 240], ['restore', true],
  ]);
  assert.deepEqual(ui.opened, []);
  assert.match(ui.toast.textContent, /未能自動複製/);
});

test('F06 modified and non-primary clicks retain native navigation', async () => {
  const ui = portal({ clipboard: { async writeText() {} } });
  for (const props of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
    const ev = event(props);
    await ui.copy.click(ev);
    assert.equal(ev.defaultPrevented, false);
  }
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.copy.href, menti);
});

test('F06 fallback field avoids zoom and pointer interaction', () => {
  assert.match(rule('.clip'), /font-size: 16px/);
  assert.match(rule('.clip'), /pointer-events: none/);
});

test('F06 markup preserves links, announces status and uses external scripts and styles', () => {
  assert.doesNotMatch(html, /<style\b|\s(?:style|on\w+)\s*=|javascript\s*:/i);
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi);
  assert.equal(scripts.length, 1);
  assert.match(scripts[0], /^<script\b[^>]*\bsrc="\/app\.js"[^>]*>\s*<\/script>$/);
  const tags = [...html.matchAll(/<[^>]+\bid="(\w+)"[^>]*>/g)];
  const byId = Object.fromEntries(tags.map(([tag, id]) => [id, tag]));
  assert.match(byId.toast, /role="status"/);
  assert.match(byId.toast, /aria-atomic="true"/);
  for (const id of ['join', 'tap', 'retry', 'back']) {
    assert.match(byId[id], /^<button\b[^>]*\btype="button"/);
  }
  for (const id of ['copy', 'direct']) {
    assert.match(byId[id], /^<a\b[^>]*target="_blank"/);
    assert.match(byId[id], /rel="noopener noreferrer"/);
  }
});

test('F07 keyboard focus overrides the decorative tap outline', () => {
  const focus = rule('#tap:focus-visible');
  assert.ok(css.indexOf('#tap:focus-visible') > css.indexOf('#tap {'));
  assert.ok(css.indexOf('#tap:focus-visible') > css.indexOf('#tap:disabled'));
  assert.match(focus, /outline: 3px solid #ffa351/);
  assert.match(focus, /outline-offset: 6px/);
});
