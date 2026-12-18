const labels = { red: '紅隊 三文魚', orange: '橙隊 明太子', yellow: '黃隊 玉子',
  green: '綠隊 紫菜', blue: '藍隊 吞拿魚', purple: '紫隊 梅子' };
const modes = { race: '飯糰競速', charge: '飯糰集氣', coop: '全場合作' };
const phases = { IDLE: '準備入隊', LOBBY: '等候開賽', SETTLING: '結算中…',
  SEALED: '結算中…', PUBLISHED: '最終結果', ABORTED: '已中止' };
const $ = id => document.getElementById(id);
const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
function part(parent, className, label = '') {
  const node = document.createElement('div');
  node.className = className;
  node.textContent = label;
  parent.append(node);
  return node;
}
function lane(teamId) {
  const row = part($('lanes'), 'lane ' + teamId);
  const label = part(row, 'teamLabel', labels[teamId]);
  const track = part(row, 'track');
  const fill = part(track, 'fill');
  const runner = $('mascot').content.firstElementChild.cloneNode(true);
  track.append(runner);
  const target = part(track, 'target');
  const metric = part(row, 'metric');
  const badge = part(row, 'badge');
  return { row, label, fill, runner, metric, target, badge };
}
function move(node, property, value, immediate) {
  if (node.dataset.progress === String(value)) return;
  node.dataset.progress = String(value);
  const vars = { [property]: value };
  if (window.gsap) window.gsap.to(node, { ...vars, duration: immediate || reduced() ? 0 : .72,
    ease: 'power2.out', overwrite: 'auto' });
  else if (property === 'left') node.style.left = value;
  else node.style.transform = 'scaleX(' + value + ')';
}

export function createRaceRenderer(stage) {
  const lanes = new Map(Object.keys(labels).map(id => [id, lane(id)]));
  const overlay = $('raceOverlay');
  const title = overlay.querySelector('strong');
  const caption = overlay.querySelector('span');
  let lastSeq = 0, round, current, received, visible = false;
  function cover(text = '', detail = '', style = '') {
    if (title.textContent === text && caption.textContent === detail && overlay.className === style) return;
    overlay.hidden = !text;
    title.textContent = text;
    caption.textContent = detail;
    overlay.className = style;
    if (text && !reduced()) window.gsap?.fromTo(title, { scale: .8 }, { scale: 1, duration: .32,
      ease: 'back.out(1.7)', overwrite: true });
  }
  function clock() {
    if (!visible) return;
    const { startAt, endAt, state, serverNow, connected, fallbackMode } = current;
    if (fallbackMode === 'menti-100-points') {
      return cover('Menti 100 Points', '掃描卡背 QR Code，分配 100 分為六隊打氣！', 'backup');
    }
    if (fallbackMode === 'offline-easter-egg') {
      return cover('🍙 飯糰彩蛋', '全場一齊拍手，為六隊打氣！', 'backup egg');
    }
    if (!connected) return cover('正在重新連線', '請稍候');
    const time = serverNow + performance.now() - received;
    const seconds = deadline => Math.max(0, Math.ceil((deadline - time) / 1000));
    $('clock').textContent = phases[state] ?? (state === 'COUNTDOWN' ? '準備出發' : '餘下 ' + seconds(endAt) + ' 秒');
    if (state === 'ABORTED') return cover('本回合已中止');
    if (state === 'SETTLING' || state === 'SEALED' || (state === 'RUNNING' && time >= endAt)) {
      return cover('結算中…', '正在核對六隊成績');
    }
    if (state === 'COUNTDOWN') return cover(String(seconds(startAt) || '出發！'), '', 'count');
    if (state === 'RUNNING' && time - startAt < 850) return cover('出發！', '', 'count');
    cover();
  }
  setInterval(clock, 80);

  const validSeq = seq => Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
  function resetBaseline(seq = 0) {
    lastSeq = validSeq(seq);
  }
  window.addEventListener?.('interaction:race-baseline', event => resetBaseline(event?.detail?.seq));

  function render(race, show, baseline = false) {
    if (baseline) resetBaseline(race?.lastCue?.seq);
    if (!race) return;
    if (!race.lastCue) {
      lastSeq = 0;
    } else if (!baseline && race.lastCue.seq > lastSeq) {
      lastSeq = race.lastCue.seq;
      window.dispatchEvent(new CustomEvent('interaction:race-cue', { detail: race.lastCue }));
    }
    const immediate = round !== race.roundId || !visible;
    visible = show;
    if (!show) return;
    round = race.roundId;
    if (immediate || current?.serverNow !== race.serverNow) received = performance.now();
    current = race;
    clock();
    const published = race.state === 'PUBLISHED';
    const ranking = published ? race.sealedResult?.ranking ?? [] : [];
    const charge = race.mode === 'charge';
    const batchIntervalSec = Number.isFinite(race.batchIntervalMs) && race.batchIntervalMs > 0
      ? race.batchIntervalMs / 1000 : 5;
    stage.classList.toggle('charge', charge);
    $('raceMode').textContent = modes[race.mode];
    const winner = ranking.some(r => r.rank === 1);
    const celebration = $('celebration');
    const message = published && race.coopUnlocked ? '全場彩蛋解鎖！' :
      winner ? '恭喜冠軍！' : published ? '多謝全場參與！' : '';
    if (message !== celebration.textContent) {
      celebration.textContent = message;
      if (message && !reduced()) window.gsap?.fromTo(celebration, { yPercent: 25, scale: .6 },
        { yPercent: 0, scale: 1, ease: 'back.out(2)', duration: .75 });
    }
    // Six lanes stay in team order even when the confirmed lead changes.
    const scale = charge ? race.chargeTarget : Math.max(180, ...race.teams.map(t => t.totalTaps / t.denom));
    for (const team of race.teams) {
      const { row, fill, runner, badge, metric, target } = lanes.get(team.teamId);
      const fraction = Math.min(1, team.totalTaps / team.denom / scale);
      const rank = ranking.find(r => r.teamId === team.teamId)?.rank;
      row.classList.toggle('champion', rank === 1);
      move(fill, 'scaleX', fraction, immediate);
      move(runner, 'left', fraction * 100 + '%', immediate);
      metric.textContent = '人均 ' + team.avgDisplay;
      target.textContent = charge ? '目標 ' + race.chargeTarget : '';
      const elapsedSec = team.reachedSeq ? Math.round(team.reachedSeq * batchIntervalSec * 1000) / 1000 : 0;
      const checkpoint = charge && team.reachedSeq ? elapsedSec + 's' : '';
      badge.textContent = race.state === 'LOBBY' ? team.activeCount + ' 人就緒' :
        [rank === 1 ? '🥇' : rank ? '#' + rank : '', checkpoint].filter(Boolean).join(' ');
    }
    $('coopCount').textContent = race.coopTotal.toLocaleString() + ' / ' + race.coopTarget.toLocaleString();
    move($('coopFill'), 'scaleX', Math.min(1, race.coopTotal / race.coopTarget), immediate);
  }
  render.resetBaseline = resetBaseline;
  return render;
}
