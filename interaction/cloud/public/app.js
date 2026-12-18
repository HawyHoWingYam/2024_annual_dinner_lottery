'use strict';

const $ = id => document.getElementById(id);
const teams = {
  red: ['紅隊', '三文魚飯糰', '#f45144'], orange: ['橙隊', '明太子飯糰', '#ff8f32'],
  yellow: ['黃隊', '玉子飯糰', '#ffd43a'], green: ['綠隊', '紫菜飯糰', '#50b86b'],
  blue: ['藍隊', '吞拿魚飯糰', '#4296fa'], purple: ['紫隊', '梅子飯糰', '#ac75ed'],
};

// Same Damm table as the offline code checker, without Node or a CDN.
function validCode(code) {
  if (typeof code !== 'string' || !/^[1-9]\d{5}$/.test(code)) return false;
  const rows = ['0317598642', '7092154863', '4206871359', '1750983426', '6123045978',
    '3674209581', '5869720134', '8945362017', '9438617205', '2581436790'];
  let state = '0';
  for (const digit of code) state = rows[state][digit];
  return state === '0';
}

function mentiLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port
        && /^(www\.)?(menti|mentimeter)\.com$/.test(url.hostname)) return url.href;
  } catch { /* Use the general entry point. */ }
  return 'https://www.menti.com/';
}

const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
const inAppBrowser = /MicroMessenger|WeChat/i.test(ua);

function readCard() {
  const key = 'onigiri.card.v1';
  let data;
  const fromHash = Boolean(location.hash);
  if (fromHash) {
    const params = new URLSearchParams(location.hash.slice(1));
    data = { token: params.get('t'), code: params.get('c'), menti: params.get('m') };
    try { sessionStorage.removeItem(key); } catch { /* Private browsing. */ }
  } else {
    try { data = JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
  }
  const match = /^([a-z]+)\.[\w-]{6,32}\.([1-9]\d{0,15})\.[\w-]{16}$/.exec(data?.token ?? '');
  if (!match || !Object.hasOwn(teams, match[1]) || !Number.isSafeInteger(Number(match[2]))
      || !validCode(data.code)) return null;
  data.menti = mentiLink(data.menti);
  let persisted = false;
  try {
    const serialized = JSON.stringify(data);
    sessionStorage.setItem(key, serialized);
    persisted = sessionStorage.getItem(key) === serialized;
  } catch { /* Keep the fragment for reload when storage is blocked. */ }
  // WeChat needs the fragment for handoff to an external browser.
  if (fromHash && !inAppBrowser && persisted) {
    try { history.replaceState(null, '', location.pathname); } catch { /* The card still works. */ }
  }
  return { ...data, teamId: match[1] };
}

async function copyCode(code) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(code);
      return true;
    }
  } catch { /* Fall back to selection-based copying. */ }

  const prevFocus = document.activeElement;
  const { scrollX, scrollY } = window;
  const field = document.createElement('textarea');
  try {
    field.className = 'clip';
    field.readOnly = true;
    field.tabIndex = -1;
    field.setAttribute?.('aria-hidden', 'true');
    field.value = code;
    document.body.append(field);
    field.focus?.({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, code.length);
    return Boolean(document.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    field.remove();
    if (typeof scrollX === 'number' && typeof scrollY === 'number' && typeof window.scrollTo === 'function') {
      window.scrollTo(scrollX, scrollY);
    }
    if (prevFocus && prevFocus !== field) prevFocus.focus?.({ preventScroll: true });
  }
}

const card = readCard();
if (!card) {
  $('invalid').hidden = false;
  $('copy').setAttribute('aria-disabled', 'true');
} else {
  const [team, mascot, color] = teams[card.teamId];
  $('team').textContent = team;
  $('mascot').textContent = mascot;
  document.documentElement.style.setProperty('--team', color);
  $('code').textContent = card.code.slice(0, 3) + ' ' + card.code.slice(3);
  $('copy').href = $('direct').href = card.menti;
  let copying = false;
  $('copy').addEventListener('click', async ev => {
    const plainClick = !ev?.metaKey && !ev?.ctrlKey && !ev?.shiftKey && !ev?.altKey
      && (ev?.button === undefined || ev.button === 0);
    // Keep the card in the foreground until the clipboard write finishes.
    if (plainClick) ev?.preventDefault?.();
    if (copying) return;
    copying = true;
    try {
      const ok = await copyCode(card.code);
      if (!ok) {
        $('toast').textContent = '未能自動複製，請照上方六位數代號輸入，再點右側連結前往 Menti。';
        return;
      }
      $('toast').textContent = '已複製六位數代號！若未自動開啟，請點右側連結。';
      if (plainClick && typeof window.open === 'function') {
        window.open(card.menti, '_blank', 'noopener,noreferrer');
      }
    } finally {
      copying = false;
    }
  });
  $('join').disabled = false;
  if (inAppBrowser && $('browserHint')) $('browserHint').hidden = false;
}

const finished = new Set(['SEALED', 'PUBLISHED', 'ABORTED']);
const ackErrors = {
  LATE_JOIN_SPECTATE: '本回合已鎖定席位，請看大屏幕。',
  TOKEN_REVOKED: '此卡已失效，請到接待處補發。',
  STALE_CONN: '此卡已在另一個瀏覽器入隊。',
  CUTOFF_PASSED: '已截數，最後批次未能計入。',
  CONFLICT_BATCH: '批次同步衝突，保留已確認次數。',
  RATE_LIMITED: '傳送過密，請稍候再試。',
  ROUND_MISMATCH: '回合已更新，請重新連線。',
  ROUND_CLOSED: '本回合已結束，請留意大屏幕。',
  INVALID_STATE: '回合狀態已更新，請稍候再試。',
  NOT_RUNNING: '現非作答時段。',
};
let socket, ticker, reconnect, round;
let resumeOnShow = false;
let blocked = false;
let lastAckNotice = null;
let offset = 0;
const PING_TIMEOUT_MS = 3000;
let socketOpened = false;
let countdownPingRoundId = null;
let countdownPingPending = false;
let pingSeq = 0;
let pendingPing = null;
let bestRtt = Infinity;
let hasRttOffset = false;
let retries = 0;
let nextHeartbeat = 0;
let local = 0;
let acked = new Set();
const deltas = new Map();
const frozen = new Map();
const monoNow = () => {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    const t = performance.now();
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
};
const now = () => monoNow() + offset;
const connected = () => socket?.readyState === WebSocket.OPEN;
const send = frame => socket.send(JSON.stringify(frame));
const inActiveRound = () => Boolean(
  round && !finished.has(round.state) && round.state !== 'LOBBY' &&
  round.sealAt !== null && now() < round.sealAt
);

function syncReceipt(msg) {
  acked = new Set(msg.ackedSeqs);
  $('confirmed').textContent = msg.confirmedTaps;
  local = Math.max(local, msg.confirmedTaps);
  $('local').textContent = local;
}

function syncRound(msg) {
  const prevState = round?.state;
  const oneWay = msg.serverNow - monoNow();
  // Delayed broadcasts must not pull a midpoint estimate backwards.
  if (!hasRttOffset || oneWay > offset) offset = oneWay;
  const newRound = round?.roundId !== msg.roundId;
  // A late sample from the previous countdown cannot satisfy the next one.
  if (prevState === 'COUNTDOWN' && (newRound || msg.state !== 'COUNTDOWN') && pendingPing) {
    pendingPing.forCountdown = false;
  }
  if (newRound) {
    countdownPingRoundId = null;
    countdownPingPending = false;
    frozen.clear();
    deltas.clear();
    acked.clear();
    lastAckNotice = null;
    local = 0;
    $('local').textContent = $('confirmed').textContent = '0';
  }
  round = msg;
  if (msg.state !== 'COUNTDOWN') {
    countdownPingPending = false;
  } else if (countdownPingRoundId !== msg.roundId) {
    countdownPingRoundId = msg.roundId;
    countdownPingPending = true;
    if (msg.type === 'hello' && pendingPing) pendingPing.forCountdown = true;
  }
  if (msg.type === 'hello') {
    retries = 0;
    nextHeartbeat = monoNow() + 8000;
    syncReceipt(msg);
  }
  const [title, goal] = {
    race: ['飯糰競速', '全隊合力，爭取最高人均點擊次數！'],
    charge: ['飯糰集氣', '全隊人均達 ' + msg.chargeTarget + ' 下，越早達標越好！'],
    coop: ['全場合作', '六隊一齊按，挑戰全場 ' + msg.coopTarget.toLocaleString('zh-HK') + ' 下！'],
  }[msg.mode];
  $('mode').textContent = title;
  $('goal').textContent = goal;
  tick();
  if (finished.has(msg.state)) {
    clearInterval(ticker);
    ticker = null;
  }
}

function flushBatches(t, m) {
  const { startAt, endAt, sealAt, batchIntervalMs, batchCount, roundId } = round;
  const complete = Math.min(batchCount, Math.floor((t - startAt) / batchIntervalMs));
  for (let seq = 1; seq <= complete; seq++) {
    if (acked.has(seq)) continue;
    const last = seq === batchCount;
    if (!frozen.has(seq)) {
      const maxJitter = last
        ? Math.min(2000, Math.max(0, (sealAt - endAt) * 0.5))
        : Math.min(2500, batchIntervalMs / 2);
      const jitter = Math.random() * maxJitter;
      frozen.set(seq, { delta: deltas.get(seq) ?? 0, due: startAt + seq * batchIntervalMs + jitter, retryAt: 0 });
    }
    const batch = frozen.get(seq);
    if (!connected() || t < batch.due || m < batch.retryAt || t >= sealAt) continue;
    const missedBatches = [];
    for (const [n, prior] of frozen) {
      if (n < seq && !acked.has(n)) missedBatches.push({ seq: n, delta: prior.delta });
    }
    send({ type: 'batch', roundId, seq, delta: batch.delta, missedBatches });
    // The next batch carries prior losses. The last one gets its own retry.
    batch.due = last ? 0 : Infinity;
    batch.retryAt = last ? m + 550 : Infinity;
  }
}

function renderTap(label, time, status, enabled = false) {
  $('tap').disabled = !enabled;
  if ($('tapLabel').textContent !== label) $('tapLabel').textContent = label;
  if ($('time').textContent !== String(time)) $('time').textContent = time;
  if ($('status').textContent !== status) $('status').textContent = status;
}

function tick() {
  if (!round) return;
  const m = monoNow();
  const t = m + offset;
  const { state, startAt, endAt, sealAt } = round;
  if (socketOpened && countdownPingPending && state === 'COUNTDOWN' && sendPing()) {
    pendingPing.forCountdown = true;
    countdownPingPending = false;
  }
  const notice = lastAckNotice && m < lastAckNotice.until ? lastAckNotice.text : null;
  if (finished.has(state)) {
    const status = state === 'ABORTED' ? '回合已中止，請留意主持人指示。'
      : state === 'PUBLISHED' ? '成績已公布，請看大屏幕！' : '已封盤，請留意大屏幕。';
    renderTap('多謝參與', '完場', status);
  } else if (state === 'LOBBY') {
    if (connected() && m >= nextHeartbeat) {
      send({ type: 'heartbeat' });
      nextHeartbeat = m + 8000;
    }
    renderTap('等候倒數', '就緒', notice ?? (connected() ? '已入隊，請保持畫面開啟。' : '正在重新連線…'));
  } else if (t < startAt) {
    renderTap('準備好！', Math.ceil((startAt - t) / 1000), notice ?? '倒數後，盡快連按大按鈕。');
  } else {
    flushBatches(t, m);
    if (t < endAt) {
      const status = notice ?? (connected() ? '不停連按，為隊伍打氣！' : '正在重新連線，可繼續點擊。');
      renderTap('按我！', Math.ceil((endAt - t) / 1000) + ' 秒', status, true);
    } else {
      renderTap('停止點擊', '完場', notice ?? (t < sealAt ? '同步最後一批點擊中…' : '結算中，請稍候。'));
    }
  }
}

$('tap').addEventListener('keydown', ev => {
  if (ev.repeat && (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar' || ev.code === 'Space')) {
    ev.preventDefault();
  }
});
$('tap').addEventListener('click', ev => {
  if (!ev.isTrusted) return;
  const t = now();
  if (!round || $('tap').disabled || t < round.startAt || t >= round.endAt) return;
  const seq = Math.floor((t - round.startAt) / round.batchIntervalMs) + 1;
  if (seq > round.batchCount || frozen.has(seq) || acked.has(seq)) return;
  deltas.set(seq, (deltas.get(seq) ?? 0) + 1);
  $('local').textContent = ++local;
});

function sendPing() {
  if (!connected()) return false;
  const m = monoNow();
  if (pendingPing && m - pendingPing.sentAt >= PING_TIMEOUT_MS) pendingPing = null;
  if (pendingPing) return false;
  pingSeq++;
  pendingPing = { seq: pingSeq, sentAt: m, forCountdown: false };
  send({ type: 'ping', seq: pingSeq });
  return true;
}

function closeSocket() {
  socketOpened = false;
  countdownPingRoundId = null;
  countdownPingPending = false;
  pendingPing = null;
  bestRtt = Infinity;
  hasRttOffset = false;
  clearTimeout(reconnect);
  reconnect = null;
  const previous = socket;
  socket = null;
  previous?.close(1000);
}

function stop() {
  closeSocket();
  clearInterval(ticker);
  ticker = null;
}

function connect(preserveActive = false) {
  closeSocket();
  $('retry').hidden = true;
  if (preserveActive && inActiveRound()) {
    if (!ticker) ticker = setInterval(tick, 80);
    tick();
  } else {
    clearInterval(ticker);
    ticker = null;
    renderTap('等候入隊', '準備', '正在連線…');
  }
  const url = new URL('/ws/player', location.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('token', card.token);
  const live = socket = new WebSocket(url);
  let joined = false;
  live.onopen = () => {
    if (socket !== live) return;
    socketOpened = true;
    sendPing();
  };
  live.onmessage = event => {
    if (socket !== live) return;
    const msg = JSON.parse(event.data);
    if (msg.type === 'pong') {
      if (!pendingPing || msg.seq !== pendingPing.seq || !Number.isFinite(msg.serverNow)) return;
      const t1 = monoNow();
      const rtt = Math.max(0, t1 - pendingPing.sentAt);
      const sample = msg.serverNow - (pendingPing.sentAt + t1) / 2;
      const wasCountdownPing = pendingPing.forCountdown;
      pendingPing = null;
      if (wasCountdownPing) countdownPingPending = false;
      if (!hasRttOffset) {
        offset = sample;
        bestRtt = rtt;
        hasRttOffset = true;
      } else if (rtt <= bestRtt + 80) {
        const alpha = rtt <= bestRtt ? 0.7 : 0.3;
        offset = offset * (1 - alpha) + sample * alpha;
        bestRtt = Math.min(bestRtt, rtt);
      }
      if (round) tick();
    } else if (msg.type === 'hello' || msg.type === 'state') {
      if (msg.type === 'hello') {
        joined = true;
        if (!ticker) ticker = setInterval(tick, 80);
      }
      syncRound(msg);
    } else if (msg.type === 'ack' && (msg.roundId === round?.roundId || msg.ok === false)) {
      if (msg.ackedSeqs && msg.roundId === round?.roundId) syncReceipt(msg);
      if (msg.ok === false) {
        if (msg.code === 'RATE_LIMITED') pendingPing = null;
        if (msg.code === 'EARLY_BATCH') {
          if (frozen.has(msg.seq)) {
            const b = frozen.get(msg.seq);
            b.due = round.startAt + msg.seq * round.batchIntervalMs;
            b.retryAt = monoNow() + 550;
          }
        } else if (msg.code === 'TOKEN_REVOKED' || msg.code === 'STALE_CONN' || msg.code === 'LATE_JOIN_SPECTATE') {
          blocked = msg.code === 'TOKEN_REVOKED' || msg.code === 'STALE_CONN';
          if (msg.code === 'TOKEN_REVOKED') $('join').disabled = true;
          stop();
          renderTap('暫停', '—', ackErrors[msg.code]);
          $('retry').hidden = blocked || msg.code === 'LATE_JOIN_SPECTATE';
        } else {
          const text = Object.hasOwn(ackErrors, msg.code)
            ? ackErrors[msg.code]
            : '同步暫時異常，系統會自動重試。';
          lastAckNotice = { text, until: monoNow() + 4000 };
          if ($('status')) $('status').textContent = text;
        }
      }
    }
  };
  live.onclose = event => {
    if (socket !== live) return;
    socket = null;
    if (joined && finished.has(round?.state)) return;
    const reason = {
      4009: '此卡已在另一個瀏覽器入隊。',
      4003: '此卡已失效，請到接待處補發。',
      4004: event.reason === 'LATE_JOIN_SPECTATE' ? '本回合已鎖定席位，請看大屏幕。' : '未開放入隊，請等候主持人指示。',
      1008: '連線已被系統中斷，請稍候重試。',
    }[event.code];
    if (!reason) {
      if (inActiveRound()) {
        retries++;
        const delay = Math.min(2500, 500 * Math.pow(1.5, Math.min(retries - 1, 4))) + Math.random() * 400;
        reconnect = setTimeout(() => connect(true), delay);
        tick();
        return;
      }
      if (retries++ < 3) {
        reconnect = setTimeout(() => connect(false), Math.min(2500, 600 * retries) + Math.random() * 600);
        return;
      }
    }
    blocked = event.code === 4003 || event.code === 4009;
    stop();
    renderTap('暫停', '—', reason ?? '未能連線，請檢查網絡或重新掃卡。');
    $('retry').hidden = blocked;
    if (event.code === 4003) $('join').disabled = true;
  };
}

function showRace(play) {
  $('race').hidden = !play;
  $('menti').hidden = play;
  document.body.classList.toggle('playing', play);
  retries = 0;
  if (play) {
    if (!$('join').disabled) {
      blocked = false;
      connect(false);
    }
  } else {
    stop();
  }
}
function maybeReconnect() {
  if (blocked || $('race').hidden || connected() || socket?.readyState === 0) return;
  if (finished.has(round?.state)) return;
  if (resumeOnShow || inActiveRound() || !$('retry').hidden || reconnect) {
    resumeOnShow = false;
    connect(inActiveRound());
  }
}
$('join').addEventListener('click', () => showRace(true));
$('retry').addEventListener('click', () => showRace(true));
$('back').addEventListener('click', () => showRace(false));
window.addEventListener('pagehide', () => {
  resumeOnShow = !blocked && (!!socket || inActiveRound()) && !finished.has(round?.state);
  stop();
});
window.addEventListener('pageshow', event => {
  if (event.persisted && resumeOnShow && !$('race').hidden && !blocked) {
    resumeOnShow = false;
    connect(inActiveRound());
  }
});
document.addEventListener?.('visibilitychange', () => {
  if (document.visibilityState === 'visible') maybeReconnect();
});
window.addEventListener('online', () => {
  maybeReconnect();
});
