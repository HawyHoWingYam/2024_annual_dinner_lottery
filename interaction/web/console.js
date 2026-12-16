const $ = id => document.getElementById(id);
const base = '/api/interaction';
const teams = {
  red: ['紅隊', '#cf4545'], orange: ['橙隊', '#ef8c32'], yellow: ['黃隊', '#f1c538'],
  green: ['綠隊', '#309c72'], blue: ['藍隊', '#418ad4'], purple: ['紫隊', '#905eca'],
};
const messages = {
  INVALID_CSV: 'CSV 格式有誤，請檢查欄數和引號。', INVALID_HEADERS: 'CSV 欄名不符，請核對檔案。',
  MISSING_ID_OR_NAME: '參加者編號或姓名漏填。', MISSING_CSV: '請選擇所需 CSV。',
  INVALID_URL: '請使用 HTTPS 入口及有效的 Mentimeter 參加網址。',
  TABLE_TEAM_CONFLICT: '此枱已有其他隊伍，請核對枱號。', ROSTER_LOCKED: '名單已鎖定。',
  INVALID_CONFIG: '設定不能留空，文字上限為 100 字。', UNSAFE_CARD_OUTPUT: '卡面包含內部資料，請檢查。',
  REISSUE_CONFLICT: '已有補發申請，請重新搜尋並重試。', BODY_TOO_LARGE: '檔案合計超過 5 MB。',
};
function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function notify(message, warn = false) {
  const box = $('notice');
  box.hidden = !message;
  box.textContent = message;
  box.className = warn ? 'warn' : '';
}
async function api(path, body, method = 'POST') {
  const response = await fetch(base + path, body ? {
    method, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, actor: $('actor').value || 'A3' }),
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(messages[data.error] || data.error);
  return data;
}
function action(fn) {
  return async event => {
    event?.preventDefault();
    const button = event?.submitter || event?.currentTarget;
    if (button) button.disabled = true;
    notify('');
    try { await fn(); }
    catch (err) {
      const message = '操作未完成，請核對後重試。' + err.message;
      if (document.querySelector('dialog[open]')) window.alert(message);
      else { notify(message, true); $('notice').scrollIntoView({ block: 'nearest' }); }
    } finally {
      if (button?.isConnected && button.dataset.locked !== 'true') button.disabled = false;
    }
  };
}
const fields = form => Object.fromEntries(new FormData(form));
const grouped = code => code.slice(0, 3) + ' ' + code.slice(3);
for (const select of document.querySelectorAll('select')) {
  for (const [id, [label]] of Object.entries(teams)) select.add(new Option(label, id));
}
for (const tab of $('tabs').children) {
  tab.onclick = () => {
    notify('');
    for (const other of $('tabs').children) {
      other.setAttribute('aria-pressed', String(other === tab));
      $(other.dataset.tab).hidden = other !== tab;
    }
    $('title').textContent = tab.textContent;
    if (tab.dataset.tab === 'desk') $('q').focus();
    action(refresh)();
  };
}
for (const button of document.querySelectorAll('.close')) {
  button.onclick = () => button.closest('dialog').close();
}
function showConfig(config) {
  for (const input of $('config').querySelectorAll('input')) input.value = config[input.name];
  $('event').textContent = config.eventTitle;
  $('cloud').textContent = config.hasCloudConfig ? '● 已設定雲端補發' : '○ 尚未設定雲端補發';
  $('warning').textContent = config.portalBaseUrl.includes('example.workers.dev') ||
    [config.picsContact, config.picsAddress, config.purgeDate].some(v => v.includes('[待填')) ?
    '試印用 · 正式印卡前請先在活動設定填妥入口及私隱聲明。' : '';
}
$('settings').onclick = () => $('configDialog').showModal();
$('config').onsubmit = action(async () => {
  showConfig(await api('/config', fields($('config')), 'PUT'));
  $('configDialog').close();
  notify('活動設定已儲存。');
});

async function refresh() {
  const { locked, validation: v, checkedInCount, pendingCount } = await api('/roster/summary');
  $('lockState').textContent = locked ? '已鎖定' : v.readyToLock ? '可鎖定' : '待核對';
  $('lockState').className = 'pill' + (!locked && !v.readyToLock ? ' warn' : '');
  $('stats').textContent = '共 ' + v.totalParticipants + ' 人　嘉賓 ' + v.guestCount +
    ' 人　不符合抽獎資格 ' + v.ineligibleCount + ' 人　最大隊際人數差 ' + v.balanceSpread + ' 人';
  $('checkStats').textContent = '已報到 ' + checkedInCount + ' / ' + v.totalParticipants + ' 人　待補發 ' + pendingCount;
  $('teams').replaceChildren();
  const issues = [];
  for (const [id, [label, color]] of Object.entries(teams)) {
    const team = element('div', label, 'team');
    const { count, tables } = v.teamCounts[id];
    team.style.setProperty('--color', color);
    team.append(element('strong', count), element('small', tables.length ? '枱號 ' + tables.join('、') : '尚未編枱'));
    $('teams').append(team);
    if (!count) issues.push(label + ' 尚未有參加者');
  }
  for (const [key, label] of Object.entries({
    duplicateParticipantIds: '重複參加者編號', duplicateSeatingIds: '重複編座', unknownSeatingParticipantIds: '未知參加者',
    unseatedParticipantIds: '未編座', unmappedTables: '未分隊枱號',
  })) if (v[key].length) issues.push(label + '　' + v[key].join('、'));
  for (const item of v.invalidTeamMappings) issues.push('分隊有誤　' + item.tableNo + ' → ' + item.teamId);
  for (const item of v.duplicateNames) issues.push('同名提醒　' + item.name + ' × ' + item.count + '　' + item.departments.join('、'));
  $('issuesLabel').textContent = issues.length ? '核對事項（' + issues.length + '）' : '名單檢查完成';
  $('issuesBody').replaceChildren(...issues.map(s => element('p', s)));
  $('issues').open = Boolean(v.totalParticipants && !v.readyToLock);
  for (const button of [$('lock'), $('import').querySelector('button')]) {
    button.dataset.locked = String(locked || (button.id === 'lock' && !v.readyToLock));
    button.disabled = button.dataset.locked === 'true';
  }
  $('openPrint').disabled = !locked || pendingCount > 0;
  $('openPrint').textContent = !locked ? '請先鎖定名單' : pendingCount ? '請先完成待處理補發' : '開啟列印頁 ↗';
}
$('snapshot').onchange = () => {
  $('csvLabel').hidden = $('snapshot').checked;
  $('participants').required = !$('snapshot').checked;
};
$('import').onsubmit = action(async () => {
  const csv = id => $(id).files[0].text();
  const useFormalSnapshot = $('snapshot').checked;
  await api('/roster/import', { useFormalSnapshot, participantsCsv: useFormalSnapshot ? undefined : await csv('participants'),
    seatingCsv: await csv('seats'), teamMapCsv: await csv('mapping') });
  await refresh();
  notify('名單已匯入，請核對人數及分隊。');
});
$('lock').onclick = action(async () => {
  if (!confirm('鎖定後無法重新匯入，確定名單及分隊無誤？')) return;
  await api('/roster/lock', {});
  await refresh();
});
function printLink(code) {
  const link = element('a', '開啟單卡列印 ↗');
  link.href = base + '/cards/reissue/' + code;
  link.target = '_blank';
  link.rel = 'noopener';
  return link;
}
function control(label, handler, style = 'light') {
  const button = element('button', label, style);
  button.onclick = action(handler);
  return button;
}
async function reissue(p, opId) {
  if (!opId && !confirm('已核實本人？補發將撤銷原有遊戲卡。')) return;
  // Keep the operation ID even if the local response gets lost after a cloud ACK.
  const operation = opId || crypto.randomUUID();
  let result;
  try {
    result = await api('/reissue', { gameCode: p.gameCode, opId: operation });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    result = { status: 'UNKNOWN', opId: operation };
  }
  const box = $('response');
  box.replaceChildren(element('strong', grouped(p.gameCode)));
  if (result.status === 'ACKED') {
    $('replaceTitle').textContent = '已撤銷舊卡 · 請掃描新入口';
    const svg = new DOMParser().parseFromString(result.qrSvg, 'image/svg+xml').documentElement;
    box.append(svg, printLink(p.gameCode));
  } else {
    $('replaceTitle').textContent = '等候雲端確認';
    box.append(element('p', '暫勿發出新卡。請先使用卡背 Menti 入口。', 'warn'),
      element('p', result.backupMentiUrl), element('p', '操作編號 ' + result.opId),
      control('重試撤銷並補發', () => reissue(p, result.opId), ''));
  }
  if (!$('replacement').open) $('replacement').showModal();
  await search();
}
$('replacement').onclose = () => $('response').replaceChildren();
async function search() {
  const { participants } = await api('/roster/search?q=' + encodeURIComponent($('q').value));
  $('results').replaceChildren(element('p', '找到 ' + participants.length + ' 人'));
  for (const p of participants) {
    const row = element('div', undefined, 'row result');
    const identity = element('div', undefined, 'grow');
    identity.append(element('b', p.name), element('span', p.department),
      element('div', (p.tableNo || '—') + ' 枱 · ' + (teams[p.teamId]?.[0] || '未分隊') + ' · ' + grouped(p.gameCode)));
    row.append(identity);
    if (p.checkedInAt) row.append(element('span', '已報到 ' + new Date(p.checkedInAt).toLocaleTimeString('zh-HK'), 'pill'));
    else row.append(control('確認報到', async () => { await api('/checkin', { gameCode: p.gameCode }); await search(); }, ''));
    if (!p.pendingReissue && (p.walkIn || p.tokenVersion > 1)) row.append(printLink(p.gameCode));
    row.append(control(p.pendingReissue ? '待確認 · 重試補發' : '遺失補發', () => reissue(p, p.pendingReissue?.opId)));
    $('results').append(row);
  }
  await refresh();
}
$('search').onsubmit = action(search);
$('addWalkIn').onclick = () => $('walkDialog').showModal();
$('walk').onsubmit = action(async () => {
  const { participant } = await api('/walkin', fields($('walk')));
  $('walkDialog').close();
  $('walk').reset();
  $('q').value = participant.gameCode;
  await search();
});
action(async () => { showConfig(await api('/config')); await refresh(); })();
