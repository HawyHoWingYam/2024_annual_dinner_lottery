const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const entries = {
  'admin.html': {
    theme: '#fbf8ef',
    title: '百農社 抽獎控台｜Annual Dinner Admin',
    mount: '<div id="admin-app" tabindex="-1"></div>',
    subject: '百農社抽獎控台',
  },
  'index.html': {
    theme: '#f3ead7',
    title: 'Hana 百農社抽獎',
    mount: '<div id="app"></div>',
    subject: 'Hana 百農社抽獎主投影',
  },
};
const sources = Object.fromEntries(
  [...Object.keys(entries), 'admin/index.js', 'admin/director.js'].map(file => [file, read(file)])
);

for (const [file, entry] of Object.entries(entries)) {
  const html = sources[file];
  test(file + ' preserves metadata, mount and accessible fallback', () => {
    assert.match(html, /<html lang="zh-HK">/);
    assert.match(html, /<meta charset="utf-8"\s*\/?>/i);
    for (const [name, content] of Object.entries({
      viewport: 'width=device-width, initial-scale=1',
      'theme-color': entry.theme,
      'color-scheme': 'light',
      referrer: 'no-referrer',
    })) {
      assert.ok(html.includes('<meta name="' + name + '" content="' + content + '"'), name);
    }
    const icon = html.match(/<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,([^"]+)"/);
    assert.ok(icon, 'Expected embedded SVG favicon');
    const svg = decodeURIComponent(icon[1]);
    assert.match(svg, /^<svg\b.*xmlns=['"]http:\/\/www\.w3\.org\/2000\/svg['"].*<\/svg>$/s);
    assert.doesNotMatch(svg.replace('http://www.w3.org/2000/svg', ''), /https?:\/\//i);
    assert.ok(html.includes('<title>' + entry.title + '</title>'));
    assert.ok(html.includes(entry.mount));
    const fallback = html.match(/<noscript>\s*<p role="alert">([^<]+)<\/p>\s*<\/noscript>/);
    assert.equal(fallback?.[1], entry.subject + '需要啟用 JavaScript 才能運作，請啟用後重新載入頁面。');
    assert.doesNotMatch(html, /skip-link|noscript-banner/);
  });

  test(file + ' has no inline scripts, styles or network URLs', () => {
    assert.doesNotMatch(html, /<(?:script|style)\b|\sstyle\s*=|https?:\/\//i);
  });
}

test('ADR-0001 keeps the projection entry free of tier, pool and ticket terminology', () => {
  assert.doesNotMatch(sources['index.html'],
    /tier|pool|ticket|\b(?:small|medium|large|grand|ft|pt|guest)\b|獎池|票號|抽獎券|特等|[一二三]等獎|[大中小]獎/i);
});

// Inspect literal HTML tags in the source templates, excluding JS assignments.
function tags(source) {
  return source.match(/<[a-z][\w-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi) || [];
}

function attr(tag, name) {
  return tag.match(new RegExp('\\s' + name + '\\s*=\\s*(["\'])(.*?)\\1', 'i'))?.[2];
}

test('Entries and Admin templates avoid inline handlers and JavaScript URIs', () => {
  for (const [file, source] of Object.entries(sources)) {
    assert.doesNotMatch(source, /javascript\s*:/i, file);
    for (const tag of tags(source)) {
      assert.doesNotMatch(tag, /\son[a-z][\w:-]*\s*=/i, file + ' ' + tag);
    }
  }
});

test('Only the ad hoc form submit button may submit', () => {
  let submits = 0;
  for (const [file, source] of Object.entries(sources)) {
    let inForm = false;
    for (const [tag] of source.matchAll(/<\/?form\b[^>]*>|<button\b[^>]*>/gi)) {
      if (/^<\/?form\b/i.test(tag)) {
        assert.equal(inForm, tag.startsWith('</'), file + ' ' + tag);
        inForm = !inForm;
        continue;
      }
      const submit = attr(tag, 'id') === 'aimc-adhoc-submit';
      if (submit) {
        assert.ok(inForm, tag);
        submits++;
      }
      assert.equal(attr(tag, 'type'), submit ? 'submit' : 'button', file + ' ' + tag);
    }
    assert.equal(inForm, false, file);
  }
  assert.equal(submits, 1);
});

const adminTags = [...tags(sources['admin/index.js']), ...tags(sources['admin/director.js'])];
function byId(id) {
  assert.ok(id, 'Expected a nonempty ID');
  const tag = adminTags.find(tag => attr(tag, 'id') === id);
  assert.ok(tag, 'Missing #' + id);
  return tag;
}

test('Admin dialogs reference headings and icon buttons have accessible names', () => {
  for (const id of ['void-modal', 'confirm-modal']) {
    const modal = byId(id);
    assert.equal(attr(modal, 'role'), 'dialog');
    assert.equal(attr(modal, 'aria-modal'), 'true');
    assert.match(byId(attr(modal, 'aria-labelledby')), /^<h[1-6]\b/i);
  }
  for (const id of ['btn-refresh', 'void-modal-close', 'confirm-modal-close']) {
    const button = byId(id);
    assert.match(button, /^<button\b/i);
    assert.ok(attr(button, 'aria-label')?.trim(), id);
  }
});

test('Critical Admin feedback is exposed to assistive technology', () => {
  for (const id of [
    'show-context', 'sync-live-status', 'alert-stack', 'stage-audio-unlock-banner', 'toast-stack',
    'mc-callout', 'mc-notice', 'mc-key-lock-status',
  ]) {
    const tag = byId(id);
    assert.ok(['status', 'alert'].includes(attr(tag, 'role')) || attr(tag, 'aria-live') === 'polite', id);
  }
});

const css = file => read(file).replace(/\/\*[\s\S]*?\*\//g, '');
const admin = css('admin/index.css');
const director = css('admin/director.css');

test('Admin and projection CSS balance braces and keep resources local', () => {
  for (const [file, sheet] of Object.entries({ admin, director, lottery: css('lottery/index.css') })) {
    let depth = 0;
    for (const brace of sheet.match(/[{}]/g) || []) {
      depth += brace === '{' ? 1 : -1;
      assert.ok(depth >= 0, file + ' has an unexpected closing brace');
    }
    assert.equal(depth, 0, file);
    assert.doesNotMatch(sheet, /(?:url\s*\(|@import)\s*['"]?\s*(?:https?:)?\/\//i, file);
  }
  assert.match(admin, /:focus-visible[^{}]*\{[^{}]*\S[^{}]*\}/);
});

function rule(sheet, selector) {
  const properties = {};
  for (const [, selectors, body] of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(',').some(s => s.trim() === selector)) continue;
    for (const [, name, value] of body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) {
      properties[name] = value.trim();
    }
  }
  assert.ok(Object.keys(properties).length, 'Missing ' + selector);
  return properties;
}

// WCAG relative luminance from linearized sRGB channels.
function luminance(color, tokens) {
  const seen = new Set();
  while (color.startsWith('var(')) {
    const key = color.slice(4, -1).trim();
    assert.ok(tokens[key] && !seen.has(key), 'Unresolved CSS variable ' + key);
    seen.add(key);
    color = tokens[key];
  }
  const hex = color === 'white' ? '#ffffff' : color;
  assert.match(hex, /^#[\da-f]{6}$/i);
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function checkContrast(label, style, tokens) {
  const fg = luminance(style.color, tokens);
  const bg = luminance(style.background, tokens);
  const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  assert.ok(ratio >= 4.5, label + ' has contrast ' + ratio.toFixed(2) + ':1');
}

test('Director styles have balanced braces and telemetry meets WCAG AA', () => {
  assert.equal(director.split('{').length, director.split('}').length);
  const tokens = rule(admin, ':root');
  for (const selector of ['.mc-bus', '.mc-summary', '.mc-notice', '.mc-mode', '.mc-mode[aria-pressed=true]',
    '#mc-sfx-mute[aria-pressed=true]', '#mc-key-lock-status', '.mc-telemetry > div']) {
    checkContrast(selector, rule(director, selector), tokens);
  }
  checkContrast('panic', { ...rule(director, '.mc-bus'), ...rule(director, '.mc-bus[data-state=panic]') }, tokens);
});

test('Camera region pills meet WCAG AA in every state', () => {
  const tokens = rule(admin, ':root');
  const base = rule(director, '#mc-camera-regions span');
  checkContrast('default', base, tokens);
  for (const state of ['ok', 'stale', 'latched']) {
    const pill = rule(director, '#mc-camera-regions [data-state=' + state + ']');
    checkContrast(state, { ...base, ...pill }, tokens);
  }
});

test('Monitor defaults to black and both live cue states and video warning meet AA', () => {
  assert.equal(rule(director, '#mc-camera-canvas').background, '#000000');
  for (const selector of ['#mc-camera-cues span', '#mc-camera-cues [data-active=true]', '#mc-camera-preview-mode[aria-pressed=true]']) {
    checkContrast(selector, rule(director, selector), rule(admin, ':root'));
  }
  assert.match(sources['admin/director.js'], /<summary>真人手勢與表情聯動對照表<\/summary>/);
  for (const id of ['aimc-left-eye', 'aimc-right-eye', 'aimc-mouth']) {
    assert.match(byId(id), /data-facial-channel=/);
  }
});

test('Face buttons preserve props and structural updates retain the original facial controls', () => {
  const source = sources['admin/index.js'];
  const start = source.indexOf('function syncFacialControls()');
  const end = source.indexOf('function renderLiveDock()', start);
  const { REACTIONS, SPEECH_KEYS } = require('./mcKeys.cjs');
  const ui = { state: { avatar: { enabled: true, leftEye: 'heart' } } };
  const parts = { '.aimc-header': {}, '.aimc-soundboard': {} };
  const deck = { classList: { toggle() {} }, querySelector: key => parts[key] };
  const container = { querySelector: () => container.innerHTML ? deck : null };
  const select = { dataset: { facialChannel: 'leftEye' }, value: '' };
  const document = { getElementById: () => container, querySelectorAll: () => [select], activeElement: select };
  const render = require('node:vm').runInNewContext(source.slice(start, end) +
    '\n() => { renderAimcSection(); syncFacialControls(); }', { document, ui, REACTIONS, SPEECH_KEYS, escapeHtml: String, URL });
  render();
  const buttons = [...container.innerHTML.matchAll(/<button [^>]*data-cmd="set-expression"[^>]*>[^<]*/g)].map(m => m[0]);
  assert.equal(buttons.filter(tag => tag.includes('data-clear-props')).length, 1);
  assert.match(buttons.find(tag => tag.includes('清空道具')), /data-clear-props="true"/);
  for (const expr of ['default', 'happy', 'wink', 'starry', 'pout', 'focused', 'smug', 'sleepy']) {
    assert.ok(buttons.some(tag => tag.includes('data-expression="' + expr + '"') && !/data-(prop|clear|motion)/.test(tag)), expr);
  }
  assert.equal(select.value, 'heart');
  Object.freeze(container);
  ui.state.avatar.leftEye = null;
  render();
  assert.equal(select.value, '');
  assert.equal(document.activeElement, select);
});
