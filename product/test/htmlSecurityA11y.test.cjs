const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function readHtml(file) {
  return fs.readFileSync(path.resolve(__dirname, '..', 'src', file), 'utf8');
}

for (const file of ['index.html', 'admin.html']) {
  const html = readHtml(file);

  test(file + ' declares Hong Kong Chinese and document metadata', () => {
    assert.match(html, /^<!doctype html>\s*<html lang="zh-HK">/);
    assert.doesNotMatch(html, /\slang\s*=\s*["']?zh-(?:Hant|CN)\b/i);
    assert.match(html, /<meta charset="utf-8"\s*\/?>/);
    assert.match(html, /<meta name="viewport" content="[^"]+"/);
    assert.match(html, /<meta name="referrer" content="no-referrer"/);
    assert.match(html, /<meta name="color-scheme" content="light"/);
  });

  test(file + ' embeds a self-contained SVG favicon', () => {
    const icons = html.match(/<link\b[^>]*\srel=["']icon["'][^>]*>/gi) || [];
    assert.equal(icons.length, 1);
    const data = icons[0].match(/\shref="data:image\/svg\+xml,([^"]+)"/);
    assert.ok(data, 'Expected an SVG data URI');
    const svg = decodeURIComponent(data[1]);
    assert.match(svg, /^<svg\b/);
    // The SVG namespace identifies the format and does not fetch a resource.
    assert.doesNotMatch(svg.replace(/xmlns=['"]http:\/\/www\.w3\.org\/2000\/svg['"]/, ''), /\/\/|https?:/i);
  });

  test(file + ' provides a nonempty alert when scripting is disabled', () => {
    assert.match(html, /<noscript>\s*<p role="alert">\s*[^<\s][^<]*<\/p>\s*<\/noscript>/);
  });

  test(file + ' avoids inline scripts, styles and event handlers', () => {
    assert.doesNotMatch(html, /<script\b(?![^>]*\ssrc\s*=)/i);
    assert.doesNotMatch(html, /<style\b/i);
    assert.doesNotMatch(html, /\s(?:style|on\w+)\s*=/i);
    assert.doesNotMatch(html, /javascript\s*:/i);
  });
}

test('ADR-0001 keeps draw classifications and ticket details out of Stage HTML', () => {
  const stage = readHtml('index.html');
  assert.doesNotMatch(stage, /tier|pool|ticket|guest|\b(?:FT|PT|Small|Medium|Large|Grand)\b/i);
  assert.doesNotMatch(stage, /頭獎|特等獎|[一二三]等獎|[大小]獎/);
});
