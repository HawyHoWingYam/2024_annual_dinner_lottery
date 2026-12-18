import QRCode from 'qrcode';
import { signSeatToken, TEAMS } from '../cloud/src/hmac.js';
import { formatGroupedCode, normalizeGameCode } from '../src/scoring/codeCheck.js';
import { defaults, problem } from './store.mjs';
import { assertSafeCardOutput, checkParticipantCardSafety, escapeHtml as escape, forbidden } from './cardSafety.mjs';

export { assertSafeCardOutput, checkParticipantCardSafety };

const qr = url => QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });

export function validateConfig(config) {
  for (const key of Object.keys(defaults)) {
    const value = config[key];
    if (typeof value !== 'string' || (!value.trim() && key !== 'mentiPresentationId') ||
        value.length > (key.endsWith('Url') ? 512 : 100)) throw problem('INVALID_CONFIG');
    assertSafeCardOutput(value);
  }
  for (const key of ['portalBaseUrl', 'mentiJoinUrl']) {
    const value = config[key];
    if (!URL.canParse(value)) throw problem('INVALID_URL');
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password ||
        (key === 'portalBaseUrl' ? /[?#]/.test(value) :
          url.port || !/^(www\.)?(menti|mentimeter)\.com$/.test(url.hostname))) throw problem('INVALID_URL');
  }
}

export async function renderPortal(participant, config, playerHmacSecret) {
  const { teamId, seatNonce, tokenVersion: ver, gameCode } = participant;
  if (participant.pendingReissue) throw problem('PENDING_CLOUD_REVOKE', 409);
  if (!Object.hasOwn(TEAMS, teamId)) throw problem('INVALID_TEAM', 422);
  const code = normalizeGameCode(gameCode);
  if (!code.valid) throw problem('INVALID_CODE');
  const token = await signSeatToken({ teamId, seatNonce, ver }, playerHmacSecret);
  const menti = config.mentiJoinUrl === defaults.mentiJoinUrl ? '' : '&m=' + encodeURIComponent(config.mentiJoinUrl);
  // A random base64url MAC can itself contain e.g. "-FT-". Percent-escape only
  // that opaque component on collision. URLSearchParams restores the exact MAC.
  const mac = token.slice(-16);
  const encoded = forbidden.test(mac)
    ? encodeURIComponent(token.slice(0, -16)) + [...mac].map(c => '%' + c.charCodeAt(0).toString(16)).join('')
    : encodeURIComponent(token);
  const portalUrl = config.portalBaseUrl.replace(/\/+$/, '') + '/#t=' + encoded + '&c=' + code.normalized + menti;
  assertSafeCardOutput(portalUrl, participant);
  return { portalUrl, qrSvg: await qr(portalUrl) };
}

// CSS keywords are case-insensitive. Keep the lowercase roster sentinel "hidden"
// out of the print document so the existing data-leak check remains meaningful.
const css = `@page{size:A4 portrait;margin:10mm}
*{box-sizing:border-box}
body{margin:0;font:11pt/1.4 "Microsoft JhengHei",sans-serif;color:#172d31}
.sheet{width:190mm;height:276mm;margin:auto;display:grid;grid-template:repeat(2,minmax(0,1fr))/repeat(2,minmax(0,1fr));break-after:page;page-break-after:always;break-inside:avoid;page-break-inside:avoid;print-color-adjust:exact;-webkit-print-color-adjust:exact}
.sheet:last-child{break-after:auto;page-break-after:auto}
article{border:.2mm dashed #999;text-align:center;display:flex;flex-direction:column;justify-content:center;align-items:center;min-width:0;min-height:0;overflow:HIDDEN;overflow-wrap:anywhere;word-break:break-word;padding:4mm 4.5mm;gap:1.5mm}
h1,h2,p,.team,.pics{margin:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word}
h1{font-size:14pt;line-height:1.2}
h2{font-size:16pt;line-height:1.2}
strong{font:700 26pt/1.1 monospace;letter-spacing:1mm;white-space:nowrap}
.team{border-bottom:1mm solid;padding:1mm;font-weight:bold;print-color-adjust:exact;-webkit-print-color-adjust:exact}
svg{width:44mm;height:44mm;flex:none;padding:3.5mm;background:#fff;display:block;print-color-adjust:exact;-webkit-print-color-adjust:exact}
.back svg{width:34mm;height:34mm;padding:3.5mm}
.back strong{font-size:30pt}
.pics{text-align:left;font-size:8.5pt;line-height:1.3;padding-top:1.5mm;border-top:.3mm solid;width:100%}
.pics[data-compact]{font-size:8pt;line-height:1.2}
.front[data-compact] :is(h1,h2,p,.team){font-size:8pt;line-height:1.15}
.front :is(h1,h2,p,.team){overflow:HIDDEN}
@media screen{body{background:#e9eeed}.sheet{background:white;margin:1em auto}}
@media print{body{background:#fff}.sheet{margin:0}}`;

const colors = { red: '#cf3434', orange: '#ed841d', yellow: '#edc120', green: '#199357', blue: '#3681df', purple: '#915ac1' };

async function faces(p, config, secret, backup) {
  let details = '<h2>姓名 __________________</h2><p>部門 ____________</p><p>第 ____ 枱 · ____ 隊</p>';
  let code = '___ ___';
  let entry = '<p>請向接待處索取個人入口</p>';
  if (p) {
    const { qrSvg } = await renderPortal(p, config, secret);
    const team = TEAMS[p.teamId];
    details = '<h2>' + escape(p.name) + '</h2><p>' + escape(p.department) + '</p>' +
      '<div class="team" style="border-color:' + colors[p.teamId] + '">第 ' + escape(p.tableNo) + ' 枱 · ' +
      team.name + ' · ' + team.mascot + '</div>';
    code = formatGroupedCode(p.gameCode);
    entry = qrSvg + '<p>掃一次玩兩個遊戲，請留卡核獎</p>';
    assertSafeCardOutput(config.mentiJoinUrl, p);
  }
  // Reserve space for the fixed-size QR even when several fields wrap together.
  const compact = [config.eventTitle, p?.name, p?.department, p?.tableNo]
    .reduce((sum, field) => sum + (field?.length ?? 0), 0) > 100;
  const front = '<article class="front"' + (compact ? ' data-compact' : '') + '><h1>' + escape(config.eventTitle) + '</h1>' + details +
    '<p>遊戲代號</p><strong>' + code + '</strong>' + entry + '</article>';
  const compactPics = config.picsContact.length + config.picsAddress.length + config.purgeDate.length > 240;
  const back = '<article class="back"><h1>入口失效？直接參加 Menti</h1>' + backup +
    '<p>暱稱輸入以下代號（不留空格）</p><strong>' + code + '</strong>' +
    '<div class="pics"' + (compactPics ? ' data-compact' : '') + '><b>收集個人資料聲明（摘要）</b>' +
    '<p>1. 用於報到、分隊、計分、公布代號及核獎。</p>' +
    '<p>2. 自願提供，不參加不影響抽獎或僱傭。</p>' +
    '<p>3. 雲端處理商為 Mentimeter 及 Cloudflare。</p>' +
    '<p>4. 查閱及改正請聯絡 ' + escape(config.picsContact) + '（' + escape(config.picsAddress) +
    '）。於 ' + escape(config.purgeDate) + ' 清除本機、Menti 及 Cloudflare 的互動資料。</p></div></article>';
  assertSafeCardOutput(front + back, p || {});
  return { front, back };
}

export async function renderPrintSheetHtml(participants, config, secret, pageSize = 4) {
  validateConfig(config);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 4) throw problem('INVALID_PAGE_SIZE');
  if (!participants.length) throw problem('NO_CARDS', 404);
  const backup = await qr(config.mentiJoinUrl);
  let html = '<!doctype html><html lang="zh-HK"><meta charset="utf-8"><title>互動遊戲卡</title><style>' + css + '</style><body>';
  for (let i = 0; i < participants.length; i += pageSize) {
    const cards = await Promise.all(participants.slice(i, i + pageSize).map(p => faces(p, config, secret, backup)));
    html += '<section class="sheet">' + cards.map(c => c.front).join('') + '</section>';
    // Mirror even an incomplete final row for long-edge duplex printing.
    html += '<section class="sheet">' + [1, 0, 3, 2].map(j => cards[j]?.back ?? '<div></div>').join('') + '</section>';
  }
  return assertSafeCardOutput(html + '</body></html>');
}

export function renderSingleCardHtml(participant, config, secret) {
  return renderPrintSheetHtml([participant], config, secret, 1);
}

export async function renderBlankSparesHtml(count, config) {
  if (!Number.isInteger(count) || count < 1 || count > 500) throw problem('INVALID_COUNT');
  return renderPrintSheetHtml(Array(count).fill(null), config);
}
