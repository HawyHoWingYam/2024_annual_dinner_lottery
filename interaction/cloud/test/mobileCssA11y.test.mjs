import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = file => readFileSync(new URL('../public/' + file, import.meta.url), 'utf8');
const html = read('index.html');
const css = read('styles.css');
const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');

// The stylesheet has flat rules and one level of media queries.
const media = new Map();
const base = clean.replace(/@media\s+([^{]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_, query, body) => {
  media.set(query.trim(), body);
  return '';
});

function rule(selector, source = base) {
  const match = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, name]) => name.trim() === selector);
  assert.ok(match, 'Missing rule ' + selector);
  return Object.fromEntries(match[2].split(';').filter(s => s.trim()).map(s => {
    const colon = s.indexOf(':');
    return [s.slice(0, colon).trim(), s.slice(colon + 1).trim()];
  }));
}

function query(name) {
  assert.ok(media.has(name), 'Missing media query ' + name);
  return media.get(name);
}

test('rapid taps avoid selection and callouts while manual copying and zoom remain available', () => {
  for (const selector of ['button, .action', '#tap', '#race', 'a', 'body.playing']) {
    assert.equal(rule(selector)['touch-action'], 'manipulation', selector);
  }
  for (const selector of ['button, .action', '#tap', '#race']) {
    for (const prop of ['user-select', '-webkit-user-select', '-webkit-touch-callout']) {
      assert.equal(rule(selector)[prop], 'none', selector + ' ' + prop);
    }
  }
  for (const prop of ['user-select', '-webkit-user-select']) {
    assert.equal(rule('.stub #code')[prop], 'text');
  }
  assert.equal(rule('#tap *')['pointer-events'], 'none');
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">/);
  assert.doesNotMatch(html, /user-scalable\s*=\s*(?:no|0)|maximum-scale\s*=\s*1\b/i);
});

test('safe areas and target dimensions survive compact and wide layouts', () => {
  const compact = query('(max-width: 360px), (max-height: 650px)');
  for (const source of [base, compact]) {
    const padding = rule('main', source).padding;
    assert.deepEqual([...padding.matchAll(/env\(safe-area-inset-(\w+)\)/g)].map(m => m[1]),
      ['top', 'right', 'bottom', 'left']);
  }
  assert.match(rule('main', query('(min-width: 600px)'))['padding-top'], /env\(safe-area-inset-top\)/);
  function minimum(selector, prop, px, source) {
    const value = rule(selector, source)[prop];
    assert.match(value, /^\d+(?:\.\d+)?px$/);
    assert.ok(parseFloat(value) >= px, selector + ' ' + prop + ' ' + value);
  }
  minimum('.action', 'min-height', 52);
  minimum('.action', 'min-height', 52, compact);
  minimum('#back', 'min-height', 48);
  minimum('.fallback a', 'min-height', 44);
  assert.equal(rule('.fallback a').display, 'inline-flex');
  minimum('#tap', 'min-width', 140);
  assert.equal(rule('#tap')['aspect-ratio'], '1');
});

function luminance(hex) {
  assert.match(hex, /^#[\da-f]{6}$/i);
  const [r, g, b] = hex.slice(1).match(/../g).map(pair => {
    const c = parseInt(pair, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('WCAG 2.1 contrast meets AA for text and AAA for all four banners', t => {
  const root = rule(':root');
  const resolve = value => value.replace(/^var\((--[\w-]+)\)$/, (_, key) => root[key]);
  function check(label, foreground, background, minimum = 4.5) {
    const a = luminance(resolve(foreground));
    const b = luminance(resolve(background));
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const message = label + ' ' + ratio.toFixed(2) + ':1';
    assert.ok(ratio >= minimum, message);
    if (minimum === 7) t.diagnostic(message);
  }
  const highlight = rule('body').background.match(/#[\da-f]{6}\b/i)[0];
  for (const surface of [root.background, highlight]) {
    for (const selector of [':root', 'p', 'header span', '.fallback', '.fallback a', '#mode', '.scores b']) {
      check(selector + ' on ' + surface, rule(selector).color, surface);
    }
  }
  for (const selector of ['.pass', '.action', '.outline', '#tap']) {
    const { color, background } = rule(selector);
    check(selector, color, background);
  }
  check('#tap:disabled', rule('#tap').color, rule('#tap:disabled').background);
  for (const selector of ['#invalid', '#browserHint', 'noscript', '#status']) {
    const { color, background } = rule(selector);
    check(selector, color, background, 7);
  }
});

test('reduced motion removes press travel and retains shadow feedback and visible focus', () => {
  const reduced = query('(prefers-reduced-motion: reduce)');
  const all = rule('*, *::before, *::after', reduced);
  assert.equal(all['animation-duration'], '0.01ms !important');
  assert.equal(all['animation-iteration-count'], '1 !important');
  assert.equal(all['transition-duration'], '0.01ms !important');
  assert.equal(all['scroll-behavior'], 'auto !important');
  const pressed = '.action:active, #tap:enabled:active';
  assert.equal(rule(pressed, reduced).transform, 'none');
  assert.equal(rule(pressed)['box-shadow'], 'none');
  for (const selector of [':focus-visible', '#tap:focus-visible']) {
    assert.match(rule(selector).outline, /^3px solid #[\da-f]{6}$/i);
    assert.match(rule(selector)['outline-offset'], /^[1-9]\d*px$/);
  }
});

test('named landmarks and atomic announcements keep score updates quiet', () => {
  assert.match(html, /<html lang="zh-HK">/);
  assert.match(html, /<main>\s*<header>/);
  const sections = html.match(/<section\b[^>]*>/g);
  assert.equal(sections.length, 3);
  for (const section of sections) assert.match(section, / aria-label="[^"]+"/);
  const tags = Object.fromEntries([...html.matchAll(/<[^>]+ id="(\w+)"[^>]*>/g)]
    .map(([tag, id]) => [id, tag]));
  assert.match(tags.menti, /^<section .*aria-label="Menti 互動卡"/);
  assert.match(tags.race, /^<section .*aria-label="飯糰大暴走".*hidden/);
  for (const id of ['invalid', 'browserHint', 'toast', 'status']) {
    assert.match(tags[id], id === 'invalid' ? / role="alert"/ : / role="status"/);
    assert.match(tags[id], id === 'invalid' ? / aria-live="assertive"/ : / aria-live="polite"/);
    assert.match(tags[id], / aria-atomic="true"/);
  }
  assert.match(tags.tap, /^<button .*aria-describedby="status".*disabled/);
  assert.match(html, /<div class="row scores" aria-live="off">/);
});

test('CSP permits only the local app script and stylesheet with no inline handlers', () => {
  assert.doesNotMatch(html, /<style\b|\s(?:style|on\w+)\s*=|javascript\s*:/i);
  assert.deepEqual(html.match(/<script\b[^>]*>/gi), ['<script src="/app.js" defer>']);
  assert.match(html, /<script src="\/app\.js" defer>\s*<\/script>/);
  assert.deepEqual(html.match(/<link\b[^>]*>/gi), [
    '<link rel="icon" href="data:,">',
    '<link rel="stylesheet" href="/styles.css">',
  ]);
  assert.doesNotMatch(clean, /@import\b|javascript\s*:|url\s*\(/i);
});
