import { createRaceRenderer } from './raceRenderer.js';
import { createGameAudioController } from './gameAudio.js';

const $ = id => document.getElementById(id);
function label(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function leaderboard({ top10, stats, settingsSummary }) {
  $('mode').textContent = settingsSummary.rankMode === 'weighted' ? '加權分數' : '按答對題數、原始分排名';
  $('leaders').replaceChildren(...top10.map(row => {
    const entry = document.createElement('div');
    entry.className = row.rank <= 3 ? 'entry leading' : 'entry';
    entry.append(label('b', row.rank), label('span', row.codeGrouped), label('strong', row.displayScore));
    return entry;
  }));
  $('cutoff').textContent = '入圍 ' + stats.qualifiedCount + ' 人　·　入圍分數 ' + (stats.cutoffScoreDisplay ?? '—');
}

let rotation;
function draw(winners) {
  let index = 0;
  const pages = Math.ceil(winners.length / 6);
  function showPage() {
    $('page').textContent = pages > 1 ? (index + 1) + ' / ' + pages : '飯糰知識王';
    $('cards').replaceChildren(...winners.slice(index * 6, index * 6 + 6).map(winner => {
      const card = document.createElement('div');
      card.className = 'card';
      card.append(label('b', 'No. ' + winner.order), label('strong', winner.codeGrouped),
        label('span', winner.claimed ? '✓ 已簽領' : '請領獎'));
      return card;
    }));
    index = (index + 1) % pages;
  }
  showPage();
  if (pages > 1) rotation = setInterval(showPage, 8000);
}

const race = createRaceRenderer($('raceStage'));
const audio = createGameAudioController();
let baseline = true;
let drawKey;
const stream = new EventSource('/api/interaction/events');
stream.onerror = () => {
  audio.stopNow();
  baseline = true;
  $('connection').textContent = '重新連線中';
};
stream.addEventListener('projection', event => {
  const state = JSON.parse(event.data);
  // A reconnect snapshot contains the last persisted cues, not new commands.
  audio.sync(state.audio, baseline, state.race?.lastCue?.seq);
  baseline = false;
  $('connection').textContent = '';
  let section = state.stageView === 'race' ? 'raceStage' : state.stageView;
  if (section === 'draw' && !state.winners.length) section = 'standby';
  for (const panel of document.querySelectorAll('section')) panel.hidden = panel.id !== section;
  race(state.race, section === 'raceStage');
  if (section === 'leaderboard') leaderboard(state);
  const key = section === 'draw' ? JSON.stringify(state.winners) : null;
  if (drawKey !== key) {
    clearInterval(rotation);
    if (key) draw(state.winners);
    drawKey = key;
  }
});
