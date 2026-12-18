import { createRaceRenderer } from './raceRenderer.js';
import { createGameAudioController } from './gameAudio.js';

const sections = new Set(['standby', 'leaderboard', 'draw', 'raceStage']);

export function createProjectionController({
  doc = document, stream = new EventSource('/api/interaction/events'),
  race = createRaceRenderer(doc.getElementById('raceStage')),
  audio = createGameAudioController({ documentObj: doc }),
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
} = {}) {
  const connection = doc.getElementById('connection');
  let baseline = true;
  let currentSection = 'standby';
  let lastRace = null;
  let drawKey = null;
  let rotation = null;

  const $ = id => doc.getElementById(id);
  function label(tag, text) {
    const node = doc.createElement(tag);
    node.textContent = text ?? '';
    return node;
  }

  function leaderboard({ top10, stats, settingsSummary }) {
    $('mode').textContent = settingsSummary?.rankMode === 'weighted' ? '加權分數' : '按答對題數、原始分排名';
    $('leaders').replaceChildren(...(Array.isArray(top10) ? top10 : []).filter(Boolean).map(row => {
      const entry = doc.createElement('div');
      entry.className = row.rank <= 3 ? 'entry leading' : 'entry';
      entry.append(label('b', row.rank), label('span', row.codeGrouped), label('strong', row.displayScore));
      return entry;
    }));
    $('cutoff').textContent = '入圍 ' + (stats?.qualifiedCount ?? 0) + ' 人　·　入圍分數 ' + (stats?.cutoffScoreDisplay ?? '—');
  }

  function stopRotation() {
    if (rotation !== null) clearIntervalFn(rotation);
    rotation = null;
  }

  function draw(winners) {
    stopRotation();
    let index = 0;
    const pages = Math.ceil(winners.length / 6);
    function showPage() {
      $('page').textContent = pages > 1 ? (index + 1) + ' / ' + pages : '飯糰知識王';
      $('cards').replaceChildren(...winners.slice(index * 6, index * 6 + 6).map(winner => {
        const card = doc.createElement('div');
        card.className = 'card';
        card.append(label('b', 'No. ' + (winner?.order ?? '')), label('strong', winner?.codeGrouped),
          label('span', winner?.claimed ? '✓ 已簽領' : '請領獎'));
        return card;
      }));
      index = (index + 1) % pages;
    }
    showPage();
    if (pages > 1) rotation = setIntervalFn(showPage, 8000);
  }

  function handleError() {
    audio.stopNow();
    baseline = true;
    connection.textContent = '重新連線中';
    connection.dataset.state = 'reconnecting';
    if (currentSection === 'raceStage' && lastRace) race({ ...lastRace, connected: false }, true);
  }

  function handleEvent(event) {
    let state;
    try {
      state = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!state || typeof state !== 'object' || Array.isArray(state)) return;

    // A reconnect snapshot contains persisted cues that must not replay.
    audio.sync(state.audio, baseline, state.race?.lastCue?.seq);
    baseline = false;
    connection.textContent = '';
    delete connection.dataset.state;

    let section = state.stageView === 'race' ? 'raceStage' : state.stageView;
    if (!sections.has(section) ||
        (section === 'draw' && (!Array.isArray(state.winners) || !state.winners.length))) {
      section = 'standby';
    }
    currentSection = section;
    lastRace = state.race ?? null;
    for (const panel of doc.querySelectorAll('section')) panel.hidden = panel.id !== section;
    race(state.race, section === 'raceStage');
    if (section === 'leaderboard') leaderboard(state);

    // Preserve the current page across unrelated stream updates.
    const key = section === 'draw' ? JSON.stringify(state.winners) : null;
    if (key !== drawKey) {
      if (key) draw(state.winners);
      else stopRotation();
      drawKey = key;
    }
  }

  function destroy() {
    stopRotation();
    stream.removeEventListener?.('projection', handleEvent);
    stream.onerror = null;
    stream.close?.();
    audio.stopNow();
  }

  stream.onerror = handleError;
  stream.addEventListener('projection', handleEvent);
  return { handleEvent, handleError, destroy };
}

if (typeof document !== 'undefined' && typeof EventSource !== 'undefined') {
  createProjectionController();
}
