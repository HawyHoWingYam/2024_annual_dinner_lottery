import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const projection = await read('web/projection.css');
const renderer = await read('server/cardRenderer.mjs');

function cardCss() {
  const literal = renderer.match(/\bconst\s+css\s*=\s*\x60([^\x60]*)\x60\s*;/);
  assert.ok(literal, 'Missing static print stylesheet');
  assert.doesNotMatch(literal[1], /\$\{/);
  assert.match(renderer, /<style>'\s*\+\s*css\s*\+\s*'<\/style>/);
  return literal[1];
}

// Match complete selectors and declarations within one stylesheet or media block.
function checkRule(css, selector, ...expected) {
  const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, name]) => name.trim() === selector);
  assert.ok(rule, 'Missing rule ' + selector);
  const declarations = rule[2].split(';').map(value => value.trim());
  for (const value of expected) {
    assert.ok(declarations.includes(value), selector + ' needs ' + value);
  }
}

test('projection, console and print CSS stay offline and reject unsafe constructs', async () => {
  const styles = { projection, console: await read('web/console.css'), print: cardCss() };
  for (const [name, source] of Object.entries(styles)) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /https?:|\/\/|@import\b|fonts\.googleapis|cdn\.|unpkg\.|jsdelivr|cdnjs/i, name);
    assert.doesNotMatch(css, /url\s*\(\s*['"]?\s*(?:https?:|\/\/|javascript:|vbscript:|data:)/i, name);
    assert.doesNotMatch(css, /expression\s*\(|(?:^|[;{])\s*(?:-moz-binding|behavior)\s*:/i, name);
    if (name !== 'console') assert.doesNotMatch(css, /url\s*\(/i, name);
  }
});

for (const file of ['projection.html', 'index.html']) {
  test(file + ' loads styles and scripts from local root paths', async () => {
    const html = await read('web/' + file);
    for (const [tag, attr] of [['link', 'href'], ['script', 'src']]) {
      const pattern = new RegExp('<' + tag + '\\b[^>]*?\\s' + attr +
        '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'gi');
      const resources = [...html.matchAll(pattern)];
      assert.ok(resources.length, 'Missing ' + tag + ' resources');
      for (const [, double, single, bare] of resources) {
        assert.match(double ?? single ?? bare, /^\/(?![\/\\])[^\\\s]*$/);
      }
    }
  });
}

test('A4 portrait sheets fit inside 10 mm margins and preserve duplex page breaks', () => {
  const css = cardCss();
  assert.doesNotMatch(css, /hidden/, 'Reserve lowercase hidden for roster leak checks');
  checkRule(css, '@page', 'size:A4 portrait', 'margin:10mm');
  checkRule(css, '.sheet', 'width:190mm', 'height:276mm', 'break-inside:avoid',
    'page-break-inside:avoid', 'break-after:page', 'page-break-after:always',
    'print-color-adjust:exact', '-webkit-print-color-adjust:exact');
  const margin = Number(css.match(/@page\s*\{[^}]*margin:(\d+)mm/)[1]);
  const sheet = css.match(/\.sheet\s*\{([^}]*)\}/)[1];
  assert.ok(margin > 0);
  assert.ok(Number(sheet.match(/width:(\d+)mm/)[1]) <= 210 - 2 * margin);
  assert.ok(Number(sheet.match(/height:(\d+)mm/)[1]) < 297 - 2 * margin);
  checkRule(css, '.sheet:last-child', 'break-after:auto', 'page-break-after:auto');
  const print = css.match(/@media\s+print\s*\{((?:[^{}]|\{[^{}]*\})*)\}/);
  assert.ok(print, 'Missing print overrides');
  checkRule(print[1], 'body', 'background:#fff');
  checkRule(print[1], '.sheet', 'margin:0');
});

test('projection CSS and race animations honor reduced motion', async () => {
  const media = projection.match(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{([^{}]+\{[^{}]*\})\s*\}/);
  assert.ok(media, 'Missing reduced motion overrides');
  checkRule(media[1].replace(/\s+/g, ''), '*,*::before,*::after',
    'animation-duration:.01ms!important', 'animation-iteration-count:1!important',
    'transition-duration:.01ms!important', 'scroll-behavior:auto!important');
  assert.match(await read('web/raceRenderer.js'),
    /matchMedia(?:\?\.)?\(\s*['"]\(prefers-reduced-motion:\s*reduce\)['"]\s*\)\??\.matches/);
});

test('audio unlock shows a visible keyboard focus outline', () => {
  checkRule(projection, '#audioUnlockBtn:focus-visible', 'outline:.25cqw solid #fffaf0', 'outline-offset:.2cqw');
});

test('leaderboard, cards and race grids can shrink below content size', () => {
  const rule = (selector, ...values) => checkRule(projection, selector, ...values);
  rule('#leaders', 'grid-template:repeat(5,minmax(0,1fr))/repeat(2,minmax(0,1fr))');
  rule('#cards', 'grid-template-columns:repeat(3,minmax(0,1fr))', 'grid-auto-rows:minmax(0,1fr)');
  rule('#cards:has(>:only-child)', 'grid-template-columns:minmax(0,1fr)');
  rule('#cards:has(>:nth-child(2):last-child)', 'grid-template-columns:repeat(2,minmax(0,1fr))');
  rule('#lanes', 'grid-template-rows:repeat(6,minmax(0,1fr))', 'min-height:0', 'min-width:0');
  rule('.entry,.card', 'min-width:0', 'overflow:hidden');
  rule('#raceOverlay', 'overflow-wrap:anywhere');
});

test('16:9 projection fits 1280x720 and 1920x1080 with room for the fluid lane track', () => {
  checkRule(projection, '*', 'box-sizing:border-box');
  checkRule(projection, 'body,h1,h2,p', 'margin:0');
  checkRule(projection, 'body', 'overflow:hidden');
  checkRule(projection, 'main', 'width:min(100vw,177.778dvh)', 'max-width:100%', 'max-height:100dvh',
    'aspect-ratio:16/9', 'container-type:inline-size', 'overflow:hidden');
  checkRule(projection, '#raceStage', 'padding:2.4cqw 4cqw 3cqw');
  checkRule(projection, '.lane', 'grid-template-columns:16cqw minmax(0,1fr) 16cqw 10cqw',
    'padding:0 1cqw', 'border-left:.55cqw solid');
  for (const [w, h] of [[1280, 720], [1920, 1080]]) {
    const width = Math.min(w, h * 177.778 / 100);
    assert.ok(width <= w && width <= h * (16 / 9) + 0.01);
    const cqw = width / 100;
    const inner = (100 - 2 * 4) * cqw;
    const fixed = (16 + 16 + 10) * cqw;
    const fluid = inner - fixed - (2 + 0.55) * cqw;
    assert.ok(fluid > 40 * cqw, 'Insufficient lane width at ' + w);
  }
});
