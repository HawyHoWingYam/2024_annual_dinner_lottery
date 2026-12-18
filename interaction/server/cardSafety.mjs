import { TEAMS } from '../cloud/src/hmac.js';
import { defaults, problem } from './store.mjs';

export const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

export const forbidden = /(?:FFT|FPT|SFT|SPT|OFT|OPT|GST|TKT)-|頭獎|特等獎|[一二三]等獎|大獎|小獎|\b(?:Grand|Large|Medium|Small|FT|PT|Guest|tier|pool|ticket_?no|participant_?id)\b/i;

const normalize = value => String(value ?? '').normalize('NFKC');
const shortNumber = id => /^\d{1,6}$/.test(id);

export function extractVisibleCardText(output) {
  return String(output)
    .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_, css) =>
      /\{[\s\S]*\}\s*$/.test(css) && !forbidden.test(normalize(css)) ? ' ' : css)
    .replace(/<svg\b[^>]*>([\s\S]*?)<\/svg>/gi, (_, svg) => forbidden.test(normalize(svg)) ? svg : ' ')
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^>]*)?>|<!doctype[^>]*>/gi, ' ');
}

function leaks(text, id) {
  if (!id) return false;
  if (shortNumber(id)) return new RegExp('(?<!\\d)' + id + '(?!\\d)').test(text);
  return [id, escapeHtml(id), encodeURIComponent(id)].some(value => text.includes(value));
}

function numericCardText(html, { tableNo, gameCode }) {
  if (tableNo != null && tableNo !== '') {
    const table = escapeHtml(tableNo).replace(/[.*+?^$()|[\]\\]/g, '\\$&');
    html = html.replace(new RegExp('<div class="team"[^>]*>\\s*第\\s*' + table + '\\s*枱', 'gi'), ' ');
  }
  if (gameCode) {
    const code = String(gameCode);
    const grouped = code.replace(/^(\d{3})(\d{3})$/, '$1 $2');
    html = html.replace(/<strong>\s*([^<]*?)\s*<\/strong>/gi, (match, value) =>
      value === code || value === grouped ? ' ' : match);
  }
  return normalize(extractVisibleCardText(html))
    .replace(/(?:^|[\s>])[1-4]\.\s*(?=用於報到|自願提供|雲端處理商|查閱及改正)/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
}

export function assertSafeCardOutput(output, participant = {}) {
  const raw = String(output);
  const rendered = !/^https?:\/\//i.test(raw) && /<!doctype html|<article\b[\s\S]*<\/article>/i.test(raw);
  let text = normalize(rendered ? extractVisibleCardText(raw) : raw);
  if (forbidden.test(text)) throw problem('UNSAFE_CARD_OUTPUT', 422);
  const id = normalize(participant?.participantId);
  if (shortNumber(id)) {
    if (rendered) text = numericCardText(raw, participant);
    else if (/^https?:\/\/[^\s]*#t=/i.test(text)) {
      text = text.replace(/#t=([a-z]+)\.[a-f0-9]{16}\.\d+\.[A-Za-z0-9_%-]+(?:&c=\d{6})?/, '#t=$1.TOKEN');
      // Check the original join URL without counting digits in percent escapes.
      text = text.replace(/(#t=[^&]*(?:&c=\d{6})?&m=)([^&]*)/i, (match, prefix, value) => {
        try { return prefix + normalize(decodeURIComponent(value)); }
        catch { return match; }
      });
    }
  }
  if (leaks(text, id)) throw problem('UNSAFE_CARD_OUTPUT', 422);
  return output;
}

// Mirror fixed text in cardRenderer.faces and renderPortal, excluding generated numbers.
const literals = [
  'https://', '/#t=', '&c=', '第 ', ' 枱 · ', '遊戲代號', '掃一次玩兩個遊戲，請留卡核獎',
  '入口失效？直接參加 Menti', '暱稱輸入以下代號（不留空格）', '收集個人資料聲明（摘要）',
  '1. 用於報到、分隊、計分、公布代號及核獎。', '2. 自願提供，不參加不影響抽獎或僱傭。',
  '3. 雲端處理商為 Mentimeter 及 Cloudflare。', '4. 查閱及改正請聯絡 ',
  '）。於 ', ' 清除本機、Menti 及 Cloudflare 的互動資料。',
].map(normalize);

function configuredUrlLeaks({ portalBaseUrl, mentiJoinUrl }, id) {
  if (typeof portalBaseUrl === 'string' && portalBaseUrl.trim() &&
      leaks(normalize(portalBaseUrl.replace(/\/+$/, '')), id)) return true;
  if (typeof mentiJoinUrl !== 'string' || !mentiJoinUrl.trim()) return false;
  return leaks(normalize(mentiJoinUrl), id) ||
    (mentiJoinUrl !== defaults.mentiJoinUrl && !shortNumber(id) &&
      leaks(normalize('&m=' + encodeURIComponent(mentiJoinUrl)), id));
}

export function checkParticipantCardSafety(participant, options = {}) {
  const issues = [];
  const id = normalize(participant?.participantId);
  for (const field of ['name', 'department', 'tableNo']) {
    const value = String(participant?.[field] ?? '');
    const checkId = field !== 'tableNo' || !shortNumber(id);
    if ([value, escapeHtml(value)].map(normalize).some(text => forbidden.test(text) || (checkId && leaks(text, id)))) {
      issues.push(field);
    }
  }
  const team = TEAMS[participant?.teamId];
  const fixed = team ? [...literals, '/#t=' + participant.teamId + '.', team.name + ' · ' + team.mascot] : literals;
  if (id && ((!shortNumber(id) && fixed.some(text => leaks(text, id))) || configuredUrlLeaks(options ?? {}, id))) {
    issues.push('participantId');
  }
  return issues;
}
