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
