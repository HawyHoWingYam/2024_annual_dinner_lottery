const $ = id => document.getElementById(id);
const base = '/api/interaction';
const HKT = { timeZone: 'Asia/Hong_Kong' };
const teams = {
  red: ['紅隊', '#cf4545'], orange: ['橙隊', '#ef8c32'], yellow: ['黃隊', '#f1c538'],
  green: ['綠隊', '#309c72'], blue: ['藍隊', '#418ad4'], purple: ['紫隊', '#905eca'],
};
const messages = {
  INVALID_CREDENTIAL: '憑證無效，請重新核對。',
  INVALID_WALKIN: '即場登記資料有誤，請重新核對。',
  WALKIN_ID_CONFLICT: '此即場登記編號已有人使用。',
  INVALID_ROUND: '回合資料有誤，請重新核對。',
  INVALID_SNAPSHOT: '狀態快照無效，請重新整理。',
  QUIZ_IMPORT_REQUIRED: '請先匯入問答成績。',
  QUIZ_RANKING_NOT_LOCKED: '請先鎖定問答排名。',
  QUIZ_DRAW_COUNT_INVALID: '抽籤人數無效，請核對入圍人數。',
  REISSUE_NOT_ACKED: '補發尚未獲確認，請稍候重試。',
  OP_ID_CONFLICT: '操作編號與另一項操作重複，請重新整理。',
  PARTICIPANT_NOT_FOUND: '找不到參加者，請核對搜尋資料。',
  AMBIGUOUS_PARTICIPANT: '找到多名參加者，請提供更詳細的資料。',
  INVALID_CODE: '代號無效，請重新核對。',
  WINNER_NOT_FOUND: '找不到得獎者，請核對代號。',
  PATH_INSIDE_REPO: '請選擇專案以外的資料夾。',
  UNSAFE_LINK: '連結不安全，請核對連結目標。',
  NO_CARDS: '沒有可供列印的卡片。',
  UNKNOWN_CUE: '找不到指定的提示。',
  WATCH_READ_FAILED: '無法讀取監看中的檔案，請核對讀取權限。',
  WATCH_SCAN_FAILED: '無法掃描下載資料夾，請核對路徑及權限。',
  WATCH_NOT_RUNNING: '請先啟動資料夾監看。',
  EACCES: '存取遭拒，請核對檔案及資料夾權限。',
  EPERM: '系統不允許此操作，請核對權限。',
  EBUSY: '檔案或資料夾正在使用中，請稍候重試。',
  INTERNAL_ERROR: '伺服器內部錯誤，請稍候重試。',
  INVALID_REQUEST: '請求資料有誤，請核對輸入內容。',
  JSON_REQUIRED: '請使用符合規定的資料格式提交。',
  LOCAL_ONLY: '此操作只限在本機執行。',
  CLIP_NOT_RECORDED: '尚未錄製此語音片段。',
  CLIP_NOT_FOUND: '找不到指定的語音片段。',
  TOO_MANY_CLIENTS: '連線數目已達上限，請稍候重試。',
  QUIZ_POOL_CHANGED: '入圍名單或評分條件已變更，請重新核對成績後再鎖榜。',
  REISSUE_CONFIG_CHANGED: '雲端設定於補發期間已變更，請重新核對設定並重試。',
  CLOUD_REVOKE_FAILED: '雲端撤銷失敗，請檢查網絡連線後重試。',
  MISSING_IDENTIFIER: '請填寫識別資料。',
  INVALID_OP: '操作無效，請重新核對。',
  CODE_CAPACITY: '可用代號已用盡，請核對名單人數。',
  INVALID_TEAM: '隊伍無效，請重新選擇。',
  INVALID_COUNT: '數量有誤，請重新輸入。',
  INVALID_PAGE_SIZE: '每頁顯示數目無效，請重新設定。',
  INVALID_SOURCE_MODE: '資料來源模式無效，請重新選擇。',
  INVALID_FALLBACK: '後備畫面設定有誤，請重新選擇。',
  RACE_CLOSED: '比賽已關閉，暫時無法操作。',
  AUDIO_DISABLED: '請先開啟 B3 遊戲語音。', INVALID_AUDIO_SINK: '請核對 PA 裝置 ID。',
  ZERO_TEAM_BLOCKED: '有隊伍未就緒，請先核對人數。',
  INVALID_CLOUD_URL: '請填寫 HTTPS 網站根網址。本機測試可使用 http://localhost 或 http://127.0.0.1。',
  CLOUD_NOT_CONFIGURED: '請先設定 Worker 網址及管理密鑰。', UNAUTHORIZED: '請核對管理密鑰。',
  CLOUD_UNAVAILABLE: '雲端連線中斷或逾時，請稍候重試或啟用後備畫面。',
  CLOUD_REJECTED: '雲端拒絕此操作，請重新核對回合狀態。',
  INVALID_ACK: '雲端回傳確認異常，請稍候重新核對狀態。',
  OP_ID_REUSED: '操作編號重複，請重新整理後再試。',
  ROUND_MISMATCH: '回合編號不符，請重新核對現時回合。',
  ROUND_ID_REUSED: '回合編號已使用，請建立新回合。',
  ROUND_ACTIVE: '請先完成或中止現時回合。', INVALID_STATE: '回合狀態已變更，請重新核對。',
  INVALID_CSV: 'CSV 格式有誤，請檢查欄數和引號。', INVALID_HEADERS: 'CSV 欄名不符，請核對檔案。',
  MISSING_ID_OR_NAME: '參加者編號或姓名漏填。', MISSING_CSV: '請選擇所需 CSV。',
  INVALID_URL: '請使用 HTTPS 入口及有效的 Mentimeter 參加網址。',
  TABLE_TEAM_CONFLICT: '此枱已有其他隊伍，請核對枱號。', ROSTER_LOCKED: '名單已鎖定。',
  ROSTER_NOT_READY: '名單仍有未處理事項，暫時無法鎖定。',
  PENDING_CLOUD_REVOKE: '尚有待確認的雲端撤銷，請先完成補發。',
  INVALID_CONFIG: '設定不能留空，文字上限為 100 字。', UNSAFE_CARD_OUTPUT: '卡面包含內部資料，請檢查。',
  REISSUE_CONFLICT: '已有補發申請，請重新搜尋並重試。', BODY_TOO_LARGE: '上傳資料超過容量上限。',
  QUIZ_XLSX_INVALID: 'Excel 檔案無法解析，請核對欄名、答案及工作表配對。',
  WATCH_DIR_INVALID: '請選用專案以外已存在的下載資料夾。',
  QUIZ_SETTINGS_INVALID: '請檢查題數、權重、答對下限及欄位對照。',
  QUIZ_SETTINGS_LOCKED: '賽前規則已鎖定。', QUIZ_RANKING_LOCKED: '排名已鎖定。',
  ROSTER_NOT_LOCKED: '請先鎖定參加者名單，再列印卡片或鎖定問答排名。',
  PENDING_CLOUD_ABORT: '舊回合待中止，請先恢復雲端連線。',
  PENDING_CLOUD_ROUND: '雲端建房待確認，請先恢復雲端連線。',
  XLSX_UNSAFE_ARCHIVE: 'Excel 檔案壓縮結構異常或超出安全上限，已拒絕匯入。',
  QUIZ_ROSTER_CHANGED: '參加者名單資格已變更，請重新匯入成績並核對後再鎖榜。',
  QUIZ_IMPORT_CHANGED: '已匯入另一個檔案，請重新核對成績後再鎖榜。',
  QUIZ_ALREADY_DRAWN: '已完成抽籤。', ALREADY_CLAIMED: '得獎者已簽領。',
  NO_QUALIFIED_ENTRANTS: '沒有符合資格的入圍參加者，無法抽籤。',
};
const quarantineReasons = {
  EMPTY: '代號留空', NON_DIGITS: '包含非數字字元', BAD_LENGTH: '非六位數代號',
  LEADING_ZERO: '首位為 0', BAD_CHECK_DIGIT: '校驗碼錯誤', DUPLICATE_CODE: '重複提交代號',
  UNPAIRED_CODE: '代號不在名單內', GUEST_EXCLUDED: '嘉賓不設領獎',
  INELIGIBLE_EXCLUDED: '非抽獎資格人員', BELOW_MIN_CORRECT: '答對題數未達下限',
  OUT_OF_RANGE_SCORE: '分數超出有效範圍',
};
function translateCode(code) {
  return typeof code === 'string' && Object.hasOwn(messages, code) ? messages[code] : undefined;
}
function hasChinese(text) {
  return typeof text === 'string' && /\p{Script=Han}/u.test(text);
}
function formatImportWarning(warning) {
  if (typeof warning === 'string' && warning.includes('numericLeadingZeroRisk')) {
    return '部分數字暱稱少於六位，可能因缺少前導零而無法配對';
  }
  return translateCode(warning) || (hasChinese(warning) ? warning : '匯入過程出現提示，請核對成績紀錄');
}
function element(tag, text, className = '') {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}
function notify(message, warn = false) {
  const box = $('notice');
  box.hidden = !message;
  setText(box, message);
  box.className = warn ? 'warn' : '';
}
async function api(path, body, method = 'POST') {
  const options = body ? {
    method, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, actor: $('actor').value || 'A3' }),
  } : {};
  let response, data;
  try {
    response = await fetch(base + path, options);
  } catch (cause) {
    throw new Error('無法連線至本機工作站，請確認服務是否運作中。', { cause });
  }
  try {
    data = await response.json();
  } catch (cause) {
    throw new Error(response.ok ? '工作站回傳資料格式異常，請重新整理後再試。' :
      '本機工作站暫時無回應，請稍候重試。', { cause });
  }
  if (!response.ok) throw new Error(translateCode(data?.reason) || translateCode(data?.error) ||
    '伺服器拒絕此操作，請核對狀態後重試。');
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
      const message = hasChinese(err?.message) ? err.message : '系統發生未預期錯誤，請稍候重試。';
      if (document.querySelector('dialog[open]')) window.alert(message);
      else { notify(message, true); $('notice').scrollIntoView({ block: 'nearest' }); }
    } finally {
      if (button?.isConnected && button.dataset.locked !== 'true') button.disabled = false;
    }
  };
}
const fields = form => Object.fromEntries(new FormData(form));
const grouped = code => code.slice(0, 3) + ' ' + code.slice(3);
for (const select of document.querySelectorAll('select[name="team"], select[name="teamId"]')) {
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
    if (tab.dataset.tab === 'race') action(refreshAudio)();
    action(tab.dataset.tab === 'race' ? refreshRace : tab.dataset.tab === 'quiz' ? refreshQuiz : refresh)();
  };
}
for (const button of document.querySelectorAll('.close')) {
  button.onclick = () => button.closest('dialog').close();
}
let savedConfig = null;
function showConfig(config) {
  savedConfig = config;
  for (const input of $('config').querySelectorAll?.('input') ?? []) input.value = config[input.name];
  $('event').textContent = config.eventTitle;
  $('cloud').textContent = config.hasCloudConfig ? '● 已設定雲端補發' : '○ 尚未設定雲端補發';
  $('warning').textContent = config.portalBaseUrl.includes('example.workers.dev') ||
    [config.picsContact, config.picsAddress, config.purgeDate].some(v => v.includes('[待填')) ?
    '試印用 · 正式印卡前請先在活動設定填妥入口及私隱聲明。' : '';
}
$('settings').onclick = () => {
  if (savedConfig) showConfig(savedConfig);
  $('configDialog').showModal();
};
$('configDialog').onclose = () => {
  if (savedConfig) showConfig(savedConfig);
  else $('config').reset?.();
};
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
  for (const item of v.unsafeCardParticipants ?? []) {
    issues.push('卡面包含內部或禁用字眼　' + item.participantId + '（' + item.fields.join('、') + '）');
  }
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
    if (p.checkedInAt) row.append(element('span', '已報到 ' + new Date(p.checkedInAt).toLocaleTimeString('zh-HK', HKT), 'pill'));
    else row.append(control('確認報到', async () => { await api('/checkin', { gameCode: p.gameCode }); await search(); }, ''));
    if (!p.pendingReissue && (p.walkIn || p.tokenVersion > 1)) row.append(printLink(p.gameCode));
    row.append(control(p.pendingReissue ? '待確認 · 重試補發' : '遺失補發', () => reissue(p, p.pendingReissue?.opId)));
    $('results').append(row);
  }
  await refresh();
}
$('search').onsubmit = action(search);
$('addWalkIn').onclick = () => $('walkDialog').showModal();
$('walkDialog').onclose = () => $('walk').reset?.();
$('walk').onsubmit = action(async () => {
  const { participant } = await api('/walkin', fields($('walk')));
  $('walkDialog').close();
  $('walk').reset();
  $('q').value = participant.gameCode;
  await search();
});
action(async () => { showConfig(await api('/config')); await refresh(); })();

const rules = $('quizRules');
let quizState, dirty = false, refreshNumber = 0;
function disable(id, locked) {
  const button = $(id);
  button.disabled = locked;
  button.dataset.locked = String(locked);
}
function previewRules() {
  const inputs = rules.elements;
  const q = Number(inputs.questionCount.value);
  const w = Number(inputs.speedWeight.value);
  inputs.minCorrect.max = q;
  $('crossover').hidden = inputs.rankMode.value !== 'weighted' ||
    !Number.isFinite(w) || !Number.isFinite(q) || w * q < 100;
  setText($('crossover'), '加權模式下，少答對一題也可能' + (w * q === 100 ? '平手' : '反勝') +
    '。要確保答對較多者優先，請將 W 設為小於 ' + (100 / q).toFixed(2) + '，或選字典序。');
  $('rulesStatus').textContent = quizState?.settingsLocked ? '已鎖定' : dirty ? '尚未儲存' : '可修改';
}
function showWatcher(status) {
  $('watchStatus').textContent = status.running ? '● 監看中' : '○ 已停止';
  $('watchStatus').title = status.dirPath;
  setText($('watchError'), status.lastError ?
    translateCode(status.lastError) || '監看下載資料夾時發生異常，請確認資料夾狀態。' : '');
  disable('watchStart', status.running || quizState.rankingLocked);
  disable('watchStop', !status.running);
  disable('watchScan', !status.running);
}
function staffRow(...values) {
  const row = element('tr');
  for (const value of values) {
    const cell = element('td');
    cell.append(value ?? '—');
    row.append(cell);
  }
  return row;
}
function identity(row) { return [grouped(row.code), row.name, row.department, row.tableNo]; }
async function refreshQuiz() {
  const request = ++refreshNumber;
  const state = await api('/quiz/state');
  if (request !== refreshNumber) return;
  quizState = state;
  const { settingsLocked, rankingLocked, lastImport, settings, winners, ranked, quarantined, qualifiedTopN } = state;
  if (!dirty || settingsLocked) {
    dirty = false;
    for (const [key, value] of Object.entries(settings)) {
      const input = rules.elements.namedItem(key);
      if (input.type === 'checkbox') input.checked = value;
      else input.value = typeof value === 'object' ? (value ? JSON.stringify(value, null, 2) : '') : value;
    }
  }
  $('ruleFields').disabled = settingsLocked;
  $('downloadsDir').disabled = settingsLocked;
  previewRules();
  showWatcher(state.watcherStatus);
  $('receipt').textContent = lastImport ?
    lastImport.fileName + ' · ' + new Date(lastImport.importedAt).toLocaleString('zh-HK', HKT) +
    '\n解析 ' + lastImport.parseMs.toFixed(1) + ' ms · SHA-256\n' + lastImport.sha256 +
    (lastImport.warnings.length ? '\n' + lastImport.warnings.map(formatImportWarning).join('、') : '') : '尚未匯入成績';
  $('rankStatus').textContent = rankingLocked ? '已鎖榜' : '尚未鎖榜';
  $('quizStats').textContent = '有效 ' + ranked.length + ' 人　入圍 ' + qualifiedTopN.length +
    ' 人　截止名次 ' + (state.cutoffRank ?? '—') + '　入圍分數 ' + (state.cutoffScoreDisplay ?? '—');
  disable('uploadQuiz', rankingLocked);
  disable('lockRanking', rankingLocked || !lastImport);
  disable('drawQuiz', !rankingLocked || winners.length > 0 || !qualifiedTopN.length);
  $('quarantineTitle').textContent = '隔離紀錄（' + quarantined.length + '）';
  $('exceptions').replaceChildren(...quarantined.map(r => staffRow(r.rawCode,
    Object.hasOwn(quarantineReasons, r.reason) ? quarantineReasons[r.reason] : '格式或資格未符', r.sourceRow)));
  $('staffRanks').replaceChildren(...ranked.slice(0, 50).map(r =>
    staffRow(r.rank, ...identity(r), r.correctCount, r.rawScore, r.displayScore)));
  $('staffWinners').replaceChildren(...winners.map(w => staffRow(w.order, ...identity(w),
    w.claimedAt ? '已簽領 · ' + w.claimedBy : control('確認簽領', async () => {
      if (confirm('已核對 ' + grouped(w.code) + ' ' + (w.name || '') + ' 的身分並確認簽領？')) {
        await quizAction('claim', { gameCode: w.code });
      }
    }))));
  for (const button of document.querySelectorAll('[data-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.view === state.stageView));
    button.disabled = button.dataset.view === 'draw' && !winners.length ||
      button.dataset.view === 'leaderboard' && !lastImport;
  }
}
function editRules() { dirty = true; previewRules(); }
rules.oninput = editRules;
rules.elements.rankMode.onchange = editRules;
$('downloadsDir').oninput = editRules;
async function quizAction(route, body = {}) {
  const result = await api('/quiz/' + route, body);
  await refreshQuiz();
  return result;
}
rules.onsubmit = event => {
  const lock = event.submitter === $('lockRules');
  return action(async () => {
    if (lock && !confirm('已公布規則及核對下載路徑？鎖定後不能再更改。')) return;
    const patch = {};
    for (const key of Object.keys(quizState.settings)) {
      const input = rules.elements.namedItem(key);
      if (input.type === 'checkbox') patch[key] = input.checked;
      else if (input.type === 'textarea') {
        try {
          patch[key] = input.value.trim() ? JSON.parse(input.value) : null;
        } catch (cause) {
          if (!(cause instanceof SyntaxError)) throw cause;
          throw new Error(key === 'mapping' ? '欄位對照 JSON 格式有誤，請檢查括號及引號。' :
            '答案 JSON 格式有誤，請檢查括號及引號。', { cause });
        }
      } else if (input.type === 'number' || key === 'sessionBlocks') patch[key] = Number(input.value);
      else patch[key] = input.value.trim();
    }
    await api('/quiz/settings', patch, 'PUT');
    dirty = false;
    if (lock) await api('/quiz/settings/lock', {});
    await refreshQuiz();
    notify(lock ? '已鎖定賽前規則。' : '規則已儲存。');
  })(event);
};
function requireSaved() {
  if (dirty) throw new Error('請先儲存賽前規則及下載路徑。');
}
$('watchStart').onclick = action(async () => { requireSaved(); await quizAction('watcher/start'); });
$('watchStop').onclick = action(() => quizAction('watcher/stop'));
$('watchScan').onclick = action(() => quizAction('watcher/scan'));
$('quizUpload').onsubmit = action(async () => {
  requireSaved();
  const file = $('workbook').files[0];
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const result = await quizAction('import', { fileName: file.name, base64 });
  notify(result.duplicateFile ? '此檔已匯入，保留現有成績。' : '已匯入，請核對成績和隔離紀錄。');
});
$('lockRanking').onclick = action(async () => {
  requireSaved();
  const expectedSha256 = quizState.lastImport.sha256;
  const expectedPoolRevision = quizState.poolRevision;
  if (confirm('鎖定排名及規則後無法再次匯入。確定已核對成績？')) {
    const body = { expectedSha256 };
    if (expectedPoolRevision !== undefined) body.expectedPoolRevision = expectedPoolRevision;
    await quizAction('ranking/lock', body);
  }
});
$('drawQuiz').onclick = action(async () => {
  if (confirm('將抽出最多 ' + quizState.settings.prizeCount + ' 位得獎者，結果不可重抽。確定繼續？')) {
    await quizAction('draw');
  }
});
for (const button of document.querySelectorAll('[data-view]')) {
  button.onclick = action(() => quizAction('stage', { view: button.dataset.view }));
}
const updates = new EventSource(base + '/events');
updates.addEventListener('projection', async event => {
  if (audioState && !$('race').hidden) {
    let payload;
    try { payload = JSON.parse(event.data); }
    catch { /* Still refresh quiz data. */ }
    if (payload?.audio) syncAudio(payload.audio);
  }
  if ($('quiz').hidden) return;
  try { await refreshQuiz(); }
  catch { $('watchStatus').textContent = '成績更新失敗，請重新開啟此分頁。'; }
});
setInterval(async () => {
  if ($('quiz').hidden || !quizState) return;
  try { showWatcher(await api('/quiz/watcher/status')); }
  catch { $('watchStatus').textContent = '連線中斷'; }
}, 2000);

let audioState, audioRequest = 0;
let lastAudioRevision = -1, lastStopSeq = -1;
const hasValidAudioSeq = value => Number.isSafeInteger(value) && value >= 0;
function isStaleAudio(candidate, { allowEqualRevision = true } = {}) {
  if (!candidate || typeof candidate !== 'object') return true;
  const rev = hasValidAudioSeq(candidate.audioRevision) ? candidate.audioRevision : null;
  const stop = hasValidAudioSeq(candidate.stopSeq) ? candidate.stopSeq : null;
  if (stop !== null && lastStopSeq >= 0 && stop < lastStopSeq) return true;
  if (rev !== null && lastAudioRevision >= 0) {
    return allowEqualRevision ? rev < lastAudioRevision : rev <= lastAudioRevision;
  }
  if (rev === null && lastAudioRevision >= 0) {
    return !(stop !== null && stop > lastStopSeq);
  }
  return false;
}
let outputs = [];
function displayOutputs() {
  const { sinkId } = audioState;
  const select = $('audioSink');
  select.replaceChildren(new Option('系統預設', ''));
  for (const device of outputs) {
    select.add(new Option(device.label || '輸出裝置 ' + select.length, device.deviceId));
  }
  if (sinkId && !outputs.some(d => d.deviceId === sinkId)) {
    select.add(new Option('已儲存 ID · 請試聲', sinkId));
  }
  select.add(new Option('手動輸入裝置 ID…'));
  select.value = sinkId;
  select.disabled = false;
  $('customSink').hidden = true;
}
function displayAudio(state, { resetWatermark = false } = {}) {
  if (!state || typeof state !== 'object') return;
  if (!resetWatermark && isStaleAudio(state)) return;
  const rev = hasValidAudioSeq(state.audioRevision) ? state.audioRevision : null;
  const stop = hasValidAudioSeq(state.stopSeq) ? state.stopSeq : null;
  if (resetWatermark) {
    lastAudioRevision = rev ?? -1;
    lastStopSeq = stop ?? -1;
  } else {
    if (rev !== null) lastAudioRevision = Math.max(lastAudioRevision, rev);
    if (stop !== null) lastStopSeq = Math.max(lastStopSeq, stop);
  }
  const changed = state.sinkId !== audioState?.sinkId;
  audioState = state;
  $('audioToggle').setAttribute('aria-pressed', String(state.enabled));
  $('audioToggle').textContent = state.enabled ? '語音 On' : '語音 Off';
  $('audioToggle').disabled = false;
  $('audioVolume').disabled = false;
  $('audioVolume').value = Math.round(state.volume * 100);
  $('audioLevel').textContent = $('audioVolume').value + '%';
  setText($('clipCount'), '離線聲帶 ' + state.availableCount + ' / ' + state.totalCount);
  $('clipCount').classList.toggle('warn', state.availableCount < state.totalCount);
  disable('soundcheck', !state.enabled);
  disable('pollIntro', !state.enabled || !state.clips.some(c => c.id === 'prize_poll_intro' && c.available));
  if (changed) displayOutputs();
}
async function audioAction(route, body) {
  const request = ++audioRequest;
  try {
    const result = await api('/audio/' + route, body, route === 'settings' ? 'PUT' : 'POST');
    if (request === audioRequest) displayAudio(result, { resetWatermark: route === 'state' });
  } catch (error) {
    if (request === audioRequest && audioState) {
      displayAudio(audioState);
      displayOutputs();
    }
    throw error;
  }
}
function sinkSupported() {
  return typeof globalThis.HTMLMediaElement?.prototype?.setSinkId === 'function';
}
function updateSinkCapability() {
  const el = $('sinkCapability');
  if (!el) return;
  if (!sinkSupported()) {
    setText(el, '此瀏覽器不支援指定 PA 輸出（setSinkId），僅可使用「系統預設」輸出；如已儲存指定裝置 ID，B3 將顯示「PA 輸出未就緒」並暫停播放。');
    el.className = 'warn';
  } else if (!outputs.length) {
    setText(el, '支援 setSinkId · 尚未掃描到具名 PA 裝置，請按「授權掃描 PA 裝置」或手動輸入裝置 ID。');
    el.className = '';
  } else {
    setText(el, '支援 setSinkId · 已偵測 ' + outputs.length + ' 個音訊輸出裝置。');
    el.className = '';
  }
}
async function listOutputs() {
  try {
    outputs = (await globalThis.navigator?.mediaDevices?.enumerateDevices?.() ?? [])
      .filter(d => d.kind === 'audiooutput' && d.deviceId);
  } catch { outputs = []; }
  updateSinkCapability();
  if (audioState) displayOutputs();
}
async function authorizeOutputs() {
  const devices = globalThis.navigator?.mediaDevices;
  if (typeof devices?.getUserMedia !== 'function') throw new Error('此瀏覽器不支援掃描音訊裝置。');
  const stream = await devices.getUserMedia({ audio: true });
  try {
    for (const track of stream?.getTracks?.() ?? []) track.stop();
  } finally {
    await listOutputs();
  }
  notify(outputs.length ? '已授權並掃描到 ' + outputs.length + ' 個 PA 輸出裝置。' : '已授權，但未發現具名音訊輸出裝置。');
}
async function refreshAudio() {
  await audioAction('state');
  await listOutputs();
}
function syncAudio(audio) {
  if (!audioState || isStaleAudio(audio, { allowEqualRevision: false })) return;
  const next = { ...audioState, ...audio };
  if (!hasValidAudioSeq(audio.audioRevision) && hasValidAudioSeq(audioState.audioRevision)) {
    next.audioRevision = audioState.audioRevision;
  }
  if (['enabled', 'volume', 'sinkId', 'stopSeq', 'audioRevision'].some(k =>
    Object.hasOwn(audio, k) && audio[k] !== audioState[k])) {
    displayAudio(next);
  }
}
globalThis.navigator?.mediaDevices?.addEventListener?.('devicechange', listOutputs);
updateSinkCapability();
$('audioRefresh').onclick = action(refreshAudio);
if ($('audioAuthorize')) $('audioAuthorize').onclick = action(authorizeOutputs);
$('audioToggle').onclick = action(() => audioAction('settings', { enabled: !audioState.enabled }));
$('audioStop').onclick = action(() => audioAction('stop', { mute: true }));
$('audioVolume').oninput = () => { $('audioLevel').textContent = $('audioVolume').value + '%'; };
$('audioVolume').onchange = action(() => audioAction('settings', { volume: Number($('audioVolume').value) / 100 }));
$('audioSink').onchange = action(async () => {
  const select = $('audioSink');
  if (select.selectedIndex === select.length - 1) {
    $('customSink').hidden = false;
    $('sinkId').value = audioState.sinkId;
    $('sinkId').focus();
    return;
  }
  $('customSink').hidden = true;
  await audioAction('settings', { sinkId: select.value });
});
$('customSink').onsubmit = action(async () => {
  await audioAction('settings', { sinkId: $('sinkId').value.trim() });
  displayOutputs();
});
$('soundcheck').onclick = action(() => audioAction('cue', { cueId: 'soundcheck' }));
$('pollIntro').onclick = action(() => audioAction('cue', { cueId: 'prize_poll_intro' }));

const modes = { race: '飯糰競速', charge: '飯糰集氣', coop: '全場合作' };
const phases = { IDLE: '待機', LOBBY: '等候入隊', COUNTDOWN: '倒數', RUNNING: '比賽中',
  SETTLING: '結算中', SEALED: '已封盤，等待發布', PUBLISHED: '已發布', ABORTED: '已中止' };
const abortReasons = {
  RECOVERY_SCORE_SWING_UNSAFE: '雲端重啟期間資料未完整同步，為確保公平已自動中止',
};
function formatAbortReason(reason) {
  if (typeof reason !== 'string' || !reason) return '';
  return Object.hasOwn(abortReasons, reason) ? abortReasons[reason] : '系統安全保護已自動中止';
}
let raceState, raceBusy = false, raceRequest = 0;
let raceRefreshing = false;
function displayRace(state) {
  raceState = state;
  const { sourceMode, connected, telemetry, history, fallbackMode, allowEmptyTeams } = state;
  const local = sourceMode === 'local-sim';
  const lobby = state.state === 'LOBBY';
  const active = !['IDLE', 'PUBLISHED', 'ABORTED'].includes(state.state);
  const empty = state.teams.some(team => !team.activeCount);
  $('sourceMode').value = sourceMode;
  disable('sourceMode', active && !(sourceMode === 'cloud' && !connected));
  setText($('raceConnection'), local ? '綵排 · 不接收手機點擊' : connected ? '● 已連線' :
    '○ 雲端連線中斷' + (state.pendingCloudAbortRoundId ? '（待中止舊回合）' :
      state.pendingCloudRoundId ? '（待確認建房）' : ''));
  $('roundFields').disabled = active || !connected;
  if (active) {
    const form = $('roundForm').elements;
    for (const key of ['mode', 'chargeTarget', 'coopTarget', 'minTeamDenom']) form.namedItem(key).value = state[key];
    form.allowEmptyTeams.checked = allowEmptyTeams;
  }
  const deadline = state.state === 'RUNNING' ? state.endAt : state.state === 'COUNTDOWN' ? state.startAt : null;
  const abortText = state.state === 'ABORTED' ? formatAbortReason(state.abortReason) : '';
  $('raceState').textContent = modes[state.mode] + ' · ' + phases[state.state] +
    (deadline ? '　' + Math.ceil((deadline - state.serverNow) / 1000) + ' 秒' : '') +
    (abortText ? '（' + abortText + '）' : '');
  $('raceTotal').textContent = '全場合計　' + state.coopTotal.toLocaleString() + ' / ' + state.coopTarget.toLocaleString();
  $('readiness').replaceChildren(...state.teams.map(({ teamId, activeCount, avgDisplay }) => {
    const card = element('div', undefined, activeCount ? 'team' : 'team empty');
    card.style.setProperty('--color', teams[teamId][1]);
    card.append(element('b', teams[teamId][0]), element('strong', activeCount + ' 人就緒'),
      element('small', '人均 ' + avgDisplay));
    return card;
  }));
  setText($('guard'), lobby && empty ? allowEmptyTeams ? '已允許零人隊，請確認每隊人數。' :
    '有隊伍尚未就緒，暫時無法開賽。' :
    abortText ? '回合已自動中止：' + abortText + '。' : '');
  $('populate').hidden = !local;
  disable('populate', !lobby || !local);
  disable('countdown', !connected || !lobby || (empty && !allowEmptyTeams));
  disable('publish', !connected || state.state !== 'SEALED' ||
    Boolean(state.pendingCloudAbortRoundId && state.pendingCloudAbortRoundId === state.roundId));
  disable('abort', !active);
  disable('reset', active || state.state === 'IDLE');
  $('fallbackLabel').textContent = { none: '未啟用', 'menti-100-points': 'Menti 打氣中',
    'offline-easter-egg': '離線彩蛋播放中' }[fallbackMode];
  $('telemetry').replaceChildren(...Object.entries({ connectedSockets: '連線人數', wsMessagesIn: 'WS 收到訊息',
    sqliteWrites: 'SQLite 寫入', clampedBatches: '截頂批次', conflictBatches: '衝突批次' })
    .flatMap(([key, label]) => [element('dt', label), element('dd', telemetry[key].toLocaleString())]));
  $('raceHistory').replaceChildren(...history.slice(-5).reverse().map(row => {
    const rowAbort = row.state === 'ABORTED' ? formatAbortReason(row.abortReason) : '';
    return element('li',
      new Date(row.at).toLocaleTimeString('zh-HK', HKT) + ' · ' + (row.sourceMode === 'cloud' ? '正式' : '綵排') +
      ' · ' + modes[row.mode] + ' · ' + phases[row.state] + (rowAbort ? '（' + rowAbort + '）' : '') +
      '　' + row.coopTotal.toLocaleString() + ' 次 ' + row.winners.map(id => teams[id][0]).join('、'));
  }));
}
async function refreshRace() {
  if (raceBusy || raceRefreshing) return;
  raceRefreshing = true;
  const request = ++raceRequest;
  try {
    const state = await api('/race/state');
    if (request === raceRequest) displayRace(state);
  } finally {
    raceRefreshing = false;
  }
}
async function raceAction(route, body = {}, method) {
  if (raceBusy) return;
  raceBusy = true;
  raceRequest++;
  try {
    if (['round', 'countdown', 'publish', 'reset', 'abort'].includes(route)) {
      body.opId = crypto.randomUUID();
      if (route !== 'round') body.roundId = raceState.roundId;
    }
    const send = () => api('/race/' + route, body, method);
    const result = await send().catch(error => {
      if (body.opId && error instanceof TypeError) return send();
      throw error;
    });
    displayRace(result);
  } catch (error) {
    if (raceState) displayRace(raceState);
    throw error;
  } finally { raceBusy = false; }
}
$('cloudSetup').onclick = () => {
  $('cloudForm').elements.cloudBaseUrl.value = raceState?.cloudBaseUrl || '';
  $('cloudDialog').showModal();
};
$('cloudDialog').onclose = () => $('cloudForm').reset();
$('cloudForm').onsubmit = action(async () => {
  const values = Object.fromEntries(Object.entries(fields($('cloudForm'))).filter(([, value]) => value));
  await raceAction('cloud-config', values, 'PUT');
  $('cloudDialog').close();
  showConfig(await api('/config'));
});
$('sourceMode').onchange = action(() => {
  const nextMode = $('sourceMode').value;
  const hasPendingRound = Boolean(raceState?.pendingCloudRoundId);
  const force = Boolean(raceState && raceState.sourceMode === 'cloud' && nextMode === 'local-sim' &&
    !raceState.connected && (!['IDLE', 'PUBLISHED', 'ABORTED'].includes(raceState.state) || hasPendingRound));
  if (force && !confirm(hasPendingRound
    ? '雲端建房尚未確認，強制切至本機離線模擬會將該回合標記為待中止，不可發布。確定繼續？'
    : '雲端連線已中斷，確定強制切至本機離線模擬？原本未完成的雲端回合會標記為待中止，不可發布。')) {
    $('sourceMode').value = raceState.sourceMode;
    return;
  }
  return raceAction('source-mode', force ? { sourceMode: nextMode, force: true } : { sourceMode: nextMode });
});
$('roundForm').onkeydown = event => {
  if (event?.key === 'Enter' && event.target !== $('createRound')) event.preventDefault();
};
$('roundForm').onsubmit = action(() => {
  if (raceState?.sourceMode === 'cloud' && !confirm('目前為雲端正式模式，確定建立新的正式回合？')) return;
  const params = fields($('roundForm'));
  params.allowEmptyTeams = Boolean(params.allowEmptyTeams);
  for (const key of ['minTeamDenom', 'chargeTarget', 'coopTarget']) params[key] = Number(params[key]);
  return raceAction('round', params);
});
$('showRace').onclick = action(async () => {
  await api('/quiz/stage', { view: 'race' });
  notify('B3 已切至賽道。');
});
$('populate').onclick = action(() => raceAction('sim-populate'));
for (const id of ['countdown', 'publish', 'reset', 'abort']) {
  $(id).onclick = action(() => {
    if (id === 'abort' && !confirm('確定中止本回合？中止後不能發布結果。')) return;
    return raceAction(id);
  });
}
for (const button of document.querySelectorAll('[data-fallback]')) {
  button.onclick = action(() => {
    const fallbackMode = button.dataset.fallback;
    const hasPendingRound = Boolean(raceState?.pendingCloudRoundId);
    const unfinished = Boolean(raceState && (!['IDLE', 'PUBLISHED', 'ABORTED'].includes(raceState.state) || hasPendingRound));
    if (fallbackMode !== 'none' && unfinished && !confirm(hasPendingRound
      ? '雲端建房尚未確認，啟用後備畫面會將該回合標記為待中止，不可發布。確定繼續？'
      : '目前有未發布的回合，啟用後備畫面將中止本回合且不能發布結果。確定繼續？')) {
      return;
    }
    const body = { fallbackMode, abortActive: fallbackMode !== 'none' && unfinished };
    if (raceState) {
      body.expectedRoundId = raceState.roundId ?? null;
      body.expectedPendingRoundId = raceState.pendingCloudRoundId ?? null;
    }
    return raceAction('fallback', body);
  });
}
setInterval(async () => {
  if ($('race').hidden) return;
  try { await refreshRace(); }
  catch { setText($('raceConnection'), '工作站連線中斷'); }
}, 500);
