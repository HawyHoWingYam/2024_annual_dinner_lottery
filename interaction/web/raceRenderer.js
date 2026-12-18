const labels = { red: '紅隊 三文魚', orange: '橙隊 明太子', yellow: '黃隊 玉子',
  green: '綠隊 紫菜', blue: '藍隊 吞拿魚', purple: '紫隊 梅子' };
const modes = { race: '飯糰競速', charge: '飯糰集氣', coop: '全場合作' };
const phases = { IDLE: '準備入隊', LOBBY: '等候開賽', SETTLING: '結算中…',
  SEALED: '結算中…', PUBLISHED: '最終結果', ABORTED: '已中止' };
const $ = id => document.getElementById(id);
const reduced = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
const now = () => globalThis.performance?.now?.() ?? 0;
const nonNegFinite = (value, fallback = 0) => Number.isFinite(value) && value >= 0 ? value : fallback;
const posFinite = (value, fallback = 0) => Number.isFinite(value) && value > 0 ? value : fallback;
const clampUnit = value => Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
const safePercent = fraction => clampUnit(fraction) * 100 + '%';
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
  if (!immediate && node.dataset.progress === String(value)) return;
  node.dataset.progress = String(value);
  const vars = { [property]: value };
  if (window.gsap?.to) window.gsap.to(node, { ...vars, duration: immediate || reduced() ? 0 : .72,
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
  let destroyed = false;
  function cover(text = '', detail = '', style = '') {
    if (overlay.hidden === !text && title.textContent === text &&
        caption.textContent === detail && overlay.className === style) return;
    overlay.hidden = !text;
    title.textContent = text;
    caption.textContent = detail;
    overlay.className = style;
    if (text && !reduced()) window.gsap?.fromTo?.(title, { scale: .8 }, { scale: 1, duration: .32,
      ease: 'back.out(1.7)', overwrite: true });
  }
  function clock() {
    if (destroyed || !visible || !current) return;
    const { startAt, endAt, state, serverNow, connected, fallbackMode } = current;
    if (fallbackMode === 'menti-100-points') {
      return cover('Menti 100 Points', '掃描卡背 QR Code，分配 100 分為六隊打氣！', 'backup');
    }
    if (fallbackMode === 'offline-easter-egg') {
      return cover('🍙 飯糰彩蛋', '全場一齊拍手，為六隊打氣！', 'backup egg');
    }
    if (!connected) return cover('正在重新連線', '請稍候');
    const time = Number.isFinite(serverNow) && Number.isFinite(received) ? serverNow + now() - received : NaN;
    const started = deadline => Number.isFinite(time) && Number.isFinite(deadline) && time >= deadline;
    const seconds = deadline => Number.isFinite(deadline) && Number.isFinite(time)
      ? nonNegFinite(Math.ceil((deadline - time) / 1000)) : 0;
    $('clock').textContent = Object.hasOwn(phases, state) ? phases[state] :
      (state === 'COUNTDOWN' ? '準備出發' : '餘下 ' + seconds(endAt) + ' 秒');
    if (state === 'ABORTED') return cover('本回合已中止');
    if (state === 'SETTLING' || state === 'SEALED' || (state === 'RUNNING' && started(endAt))) {
      return cover('結算中…', '正在核對六隊成績');
    }
    if (state === 'COUNTDOWN') return cover(String(seconds(startAt) || '出發！'), '', 'count');
    if (state === 'RUNNING' && started(startAt) && time - startAt < 850) return cover('出發！', '', 'count');
    cover();
  }
  let timerId = setInterval(clock, 80);

  const validSeq = seq => Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
  function resetBaseline(seq = 0) {
    if (!destroyed) lastSeq = validSeq(seq);
  }
  const onBaseline = event => resetBaseline(event?.detail?.seq);
  window.addEventListener?.('interaction:race-baseline', onBaseline);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    visible = false;
    current = null;
    if (timerId != null && typeof clearInterval === 'function') clearInterval(timerId);
    timerId = null;
    window.removeEventListener?.('interaction:race-baseline', onBaseline);
    window.gsap?.killTweensOf?.([title, $('celebration'), $('coopFill'),
      ...Array.from(lanes.values()).flatMap(({ fill, runner }) => [fill, runner])]);
  }

  function render(race, show, baseline = false) {
    if (destroyed) return;
    const seq = validSeq(race?.lastCue?.seq);
    if (baseline || (race && !race.lastCue)) resetBaseline(seq);
    if (!race) {
      visible = false;
      current = null;
      return;
    }
    if (!baseline && seq > lastSeq) {
      lastSeq = seq;
      window.dispatchEvent(new CustomEvent('interaction:race-cue', { detail: race.lastCue }));
      if (destroyed) return;
    }
    const immediate = round !== race.roundId || !visible;
    visible = show;
    if (!show) return;
    round = race.roundId;
    if (immediate || current?.serverNow !== race.serverNow) received = now();
    current = race;
    clock();
    const published = race.state === 'PUBLISHED';
    const ranking = published && Array.isArray(race.sealedResult?.ranking) ? race.sealedResult.ranking : [];
    const charge = race.mode === 'charge';
    const chargeTarget = posFinite(race.chargeTarget);
    const batchIntervalSec = posFinite(race.batchIntervalMs, 5000) / 1000;
    const teams = new Map();
    for (const team of Array.isArray(race.teams) ? race.teams : []) {
      if (!team || typeof team !== 'object' || !lanes.has(team.teamId)) continue;
      const denom = posFinite(team.denom);
      const avg = denom ? nonNegFinite(nonNegFinite(team.totalTaps) / denom) : 0;
      teams.set(team.teamId, { team, avg });
    }
    stage.classList.toggle('charge', charge);
    $('raceMode').textContent = Object.hasOwn(modes, race.mode) ? modes[race.mode] : '';
    const winner = ranking.some(r => r?.rank === 1 && teams.has(r.teamId));
    const celebration = $('celebration');
    const message = published && race.coopUnlocked ? '全場彩蛋解鎖！' :
      winner ? '恭喜冠軍！' : published ? '多謝全場參與！' : '';
    if (message !== celebration.textContent) {
      celebration.textContent = message;
      if (message && !reduced()) window.gsap?.fromTo?.(celebration, { yPercent: 25, scale: .6 },
        { yPercent: 0, scale: 1, ease: 'back.out(2)', duration: .75 });
    }
    // Six lanes stay in team order even when the confirmed lead changes.
    const scale = charge ? chargeTarget : Math.max(180, ...Array.from(teams.values(), entry => entry.avg));
    for (const [teamId, { row, fill, runner, badge, metric, target }] of lanes) {
      const { team, avg = 0 } = teams.get(teamId) ?? {};
      const fraction = scale > 0 ? clampUnit(avg / scale) : 0;
      const result = team && ranking.find(r => r?.teamId === teamId);
      const rank = Number.isSafeInteger(result?.rank) && result.rank > 0 ? result.rank : 0;
      row.classList.toggle('champion', rank === 1);
      move(fill, 'scaleX', fraction, immediate);
      move(runner, 'left', safePercent(fraction), immediate);
      metric.textContent = '人均 ' + (typeof team?.avgDisplay === 'string' && team.avgDisplay ? team.avgDisplay : '0.00');
      target.textContent = charge && chargeTarget ? '目標 ' + chargeTarget : '';
      const reachedSeq = posFinite(team?.reachedSeq);
      const elapsedSec = Math.round(reachedSeq * batchIntervalSec * 1000) / 1000;
      const checkpoint = charge && reachedSeq && Number.isFinite(elapsedSec) ? elapsedSec + 's' : '';
      badge.textContent = race.state === 'LOBBY' ? nonNegFinite(team?.activeCount) + ' 人就緒' :
        [rank === 1 ? '🥇' : rank ? '#' + rank : '', checkpoint].filter(Boolean).join(' ');
    }
    const total = nonNegFinite(race.coopTotal);
    const target = nonNegFinite(race.coopTarget);
    $('coopCount').textContent = total.toLocaleString() + ' / ' + target.toLocaleString();
    move($('coopFill'), 'scaleX', target ? clampUnit(total / target) : 0, immediate);
  }
  render.destroy = destroy;
  render.resetBaseline = resetBaseline;
  return render;
}
