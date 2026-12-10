// The Minutes page: upload recordings, list meetings, read their documents (find in, copy from and download them) and
// play their recordings. Inside Relay it also reports which meeting is open and opens the one the agent presents.
'use strict';

const LABELS = { transcript: 'Transcript', speaker_transcript: 'Speakers', summary: 'Summary' };
const STATUS = { queued: 'Queued', transcribing: 'Transcribing…', failed: 'Failed', ready: 'Ready', untranscribed: 'No transcript' };
const RECENT = 6;
const $ = id => document.getElementById(id);

let meetings = [];
// The open meeting. turns is a promise of its parsed speaker transcript (null without one), loaded once per meeting
// and documents list (loaded holds that key) and shared by the Speakers view and the player's seek bar. only is the
// speaker the Speakers view is filtered to, or null.
const closed = () => ({ name: null, document: null, turns: Promise.resolve(null), loaded: null, only: null });
let open = closed();
let bridge = null;
let pollTimer = null;
let readSeq = 0;

async function api(path) {
  const response = await fetch(path, { cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

function context() {
  return { viewId: 'meeting', state: open.name ? { name: open.name, ...(open.document && { document: open.document }) } : {} };
}

function manualChange() {
  bridge?.updateContext(context());
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---- Views: library, upload, reader ----

function setView(view) {
  document.body.dataset.view = view;
  $('to-library').setAttribute('aria-current', String(view === 'library'));
}

// Leaves the open meeting for the library or the upload view.
function closeMeeting(view) {
  open = closed();
  playerOpen(null);
  setView(view);
  markOpen();
}

for (const button of document.querySelectorAll('.to-meetings, #to-library'))
  button.addEventListener('click', () => { closeMeeting('library'); manualChange(); });
for (const button of [$('to-upload'), $('fab')])
  button.addEventListener('click', () => { closeMeeting('upload'); manualChange(); });

// ---- Meeting list ----

async function refresh() {
  const { meetings: next } = await api('/api/meetings');
  const before = meetings.find(m => m.name === open.name);
  meetings = next;
  renderList();
  const after = meetings.find(m => m.name === open.name);
  if (after && before && (after.status !== before.status || after.documents.join() !== before.documents.join())) {
    // The open meeting changed under us, most often a transcription finishing.
    const doc = after.documents.includes(open.document) ? open.document : defaultDocument(after);
    await show(after.name, doc).catch(() => {});
  }
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  if (meetings.some(m => m.status === 'queued' || m.status === 'transcribing'))
    pollTimer = setTimeout(() => refresh().catch(() => schedulePoll()), 3000);
}

function formatTime(iso) {
  const date = new Date(iso);
  return isNaN(date) ? iso : date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function openMeeting(meeting) {
  show(meeting.name, defaultDocument(meeting)).catch(() => {}).then(manualChange);
}

function renderList() {
  $('list').replaceChildren(...meetings.map(meeting => {
    const button = element('button', 'row');
    button.type = 'button';
    const status = element('span');
    status.append(element('span', `tag ${meeting.status}`, STATUS[meeting.status] || meeting.status));
    button.append(element('span', 'name', meeting.name), element('span', 'time', formatTime(meeting.modified)), status);
    button.addEventListener('click', () => openMeeting(meeting));
    const item = element('li');
    item.append(button);
    return item;
  }));
  $('recent').replaceChildren(...meetings.slice(0, RECENT).map(meeting => {
    const button = element('button', '', meeting.name);
    button.type = 'button';
    button.dataset.name = meeting.name;
    button.addEventListener('click', () => openMeeting(meeting));
    const item = element('li');
    item.append(button);
    return item;
  }));
  $('empty').hidden = meetings.length > 0;
  markOpen();
}

function markOpen() {
  for (const button of document.querySelectorAll('#recent button'))
    button.setAttribute('aria-current', String(button.dataset.name === open.name));
}

function defaultDocument(meeting) {
  return meeting.documents.includes('transcript') ? 'transcript' : meeting.documents[0] || null;
}

// ---- Reader ----

// Opens a meeting and one of its documents (or none when it has no documents yet) and resolves once rendered.
async function show(name, doc) {
  const meeting = meetings.find(m => m.name === name);
  open.name = name;
  open.document = doc;
  const seq = ++readSeq;
  const key = `${name}\n${meeting.documents.join()}`;
  if (open.loaded !== key) {
    open.loaded = key;
    open.only = null;
    playerOpen(name);
    open.turns = meeting.documents.includes('speaker_transcript')
      ? api(readPath(name, 'speaker_transcript')).then(body => parseTurns(body.text), () => null)
      : Promise.resolve(null);
    open.turns.then(turns => { if (open.loaded === key) playerTimeline(turns); });
  }
  setView('reader');
  markOpen();
  $('name').textContent = name;
  $('meta').textContent = `${formatTime(meeting.modified)} · ${STATUS[meeting.status] || meeting.status}`;
  $('tabs').replaceChildren(...meeting.documents.map(tabDoc => {
    const tab = element('button', '', LABELS[tabDoc] || tabDoc);
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(tabDoc === doc));
    tab.addEventListener('click', () => show(name, tabDoc).catch(() => {}).then(manualChange));
    return tab;
  }));

  const status = $('status');
  const note = meeting.status === 'failed' ? `Failed: ${meeting.error || 'unknown error'}`
    : meeting.status === 'queued' ? 'Waiting to be transcribed…'
    : meeting.status === 'transcribing' ? 'Transcribing… this page updates when it is done.'
    : !meeting.documents.includes('transcript') ? 'This meeting has no transcript.' : '';
  status.textContent = note;
  status.hidden = !note || (doc && doc !== 'transcript');
  status.className = meeting.status === 'failed' ? 'error' : 'note';

  const text = $('text');
  $('tools').hidden = !doc;
  $('download').open = false;
  if (!doc) { text.replaceChildren(); return; }
  text.replaceChildren(element('p', 'note', 'Loading…'));
  try {
    const turns = doc === 'speaker_transcript' && await open.turns;
    if (seq !== readSeq) return;
    if (turns) {
      text.replaceChildren(...renderTurns(turns));
      applyFilter();
      follow(audio.currentTime);
      return;
    }
    const body = await api(readPath(name, doc));
    if (seq !== readSeq) return;
    text.replaceChildren(element('pre', '', body.text));
    applyFilter();
  } catch (error) {
    if (seq === readSeq) text.replaceChildren(element('p', 'error', error.message));
    throw error;
  }
}

function readPath(name, doc) {
  return `/api/read?name=${encodeURIComponent(name)}&document=${encodeURIComponent(doc)}`;
}

// The speaker transcript as [{speaker, start, end, text, colour}] with times in seconds and a colour per speaker in
// order of appearance, or null when the text is not in the "[SPEAKER_00 | 00:00:01 -> 00:00:04]\ntext" form the
// pipeline writes.
function parseTurns(text) {
  const colours = new Map();
  const seconds = clock => clock.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  const turns = [];
  for (const block of text.trim().split(/\n\n(?=\[)/)) {
    const match = block.match(/^\[(.+?) \| (\d+:\d\d:\d\d) -> (\d+:\d\d:\d\d)\]\n([\s\S]*)$/);
    if (!match) return null;
    const [, speaker, start, end, words] = match;
    if (!colours.has(speaker)) colours.set(speaker, `var(--spk-${colours.size % 4 + 1})`);
    turns.push({ speaker, start: seconds(start), end: seconds(end), text: words, colour: colours.get(speaker) });
  }
  return turns.length ? turns : null;
}

// One block per turn. Its time plays the recording from there, its speaker shows only that speaker's turns, and its
// copy button copies the turn.
function renderTurns(turns) {
  return turns.map(({ speaker, start, end, text, colour }) => {
    const turn = element('div', 'turn');
    turn.dataset.start = start;
    turn.dataset.end = end;
    turn.dataset.speaker = speaker;
    turn.style.setProperty('--c', colour);
    const who = element('button', 'who', speaker);
    who.type = 'button';
    who.title = 'Show only this speaker';
    who.addEventListener('click', () => filterSpeaker(open.only === speaker ? null : speaker));
    const when = element('button', 'when', formatClock(start));
    when.type = 'button';
    when.setAttribute('aria-label', `Play from ${formatClock(start)}`);
    when.addEventListener('click', () => playFrom(start));
    const copy = element('button', 'copy');
    copy.type = 'button';
    copy.setAttribute('aria-label', 'Copy');
    copy.title = 'Copy';
    copy.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect width="13" height="13" x="9" y="9"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
    copy.addEventListener('click', () => copyText(`${speaker} ${formatClock(start)}\n${text}`));
    turn.append(who, when, element('p', '', text), copy);
    return turn;
  });
}

function formatClock(seconds) {
  const whole = Math.floor(seconds);
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

let playingTurn = null;
let lastPlayedTurn = null;

// Marks the turn under the playhead: the latest started turn still running (turns of different speakers overlap).
// The written end times are cut to the second, so a turn runs until a second past its end. During playback the view
// moves to the next turn only while the last one played was in view, so it never pulls the reader back after they
// scroll away, and a silence between turns does not stop it following.
function follow(seconds) {
  let current = null;
  for (const turn of $('text').querySelectorAll('.turn')) {
    if (Number(turn.dataset.start) > seconds) break;
    if (seconds < Number(turn.dataset.end) + 1) current = turn;
  }
  if (current === playingTurn) return;
  const followed = lastPlayedTurn?.isConnected && inView(lastPlayedTurn);
  playingTurn?.classList.remove('playing');
  current?.classList.add('playing');
  if (current && followed && !audio.paused) current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  playingTurn = current;
  if (current) lastPlayedTurn = current;
}

function inView(node) {
  const box = $('reader-scroll').getBoundingClientRect();
  const rect = node.getBoundingClientRect();
  return rect.bottom > box.top && rect.top < box.bottom;
}

// ---- Tools: find, speaker filter, copy, download ----

const findInput = $('find-input');
let matches = [];
let matchIndex = -1;

// Shows only one speaker's turns in the Speakers view, or all of them with null.
function filterSpeaker(speaker) {
  open.only = speaker;
  applyFilter();
}

// Applies open.only to the shown document and finds again in what is left.
function applyFilter() {
  const turns = $('text').querySelectorAll('.turn');
  for (const turn of turns) turn.hidden = open.only !== null && turn.dataset.speaker !== open.only;
  $('only').hidden = open.only === null || !turns.length;
  $('only').textContent = `Only ${open.only}`;
  find(false);
}

// Marks every match of the find box in the shown document (case-insensitive, skipping hidden turns and the time and
// speaker buttons) and, with jump, scrolls to the first one. Matches are CSS highlights, so the document is untouched.
function find(jump) {
  const query = findInput.value.toLowerCase();
  matches = [];
  if (query) {
    const walker = document.createTreeWalker($('text'), NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (node.parentElement.closest('[hidden], button')) continue;
      const value = node.nodeValue.toLowerCase();
      for (let at = value.indexOf(query); at >= 0; at = value.indexOf(query, at + query.length)) {
        const range = new Range();
        range.setStart(node, at);
        range.setEnd(node, at + query.length);
        matches.push(range);
      }
    }
  }
  CSS.highlights?.set('find', new Highlight(...matches));
  showMatch(matches.length ? 0 : -1, jump);
}

function showMatch(index, jump) {
  matchIndex = index;
  const match = matches[index];
  CSS.highlights?.set('find-current', new Highlight(...(match ? [match] : [])));
  $('find-count').textContent = !findInput.value ? '' : match ? `${index + 1} of ${matches.length}` : 'No matches';
  if (match && jump) {
    const box = $('reader-scroll').getBoundingClientRect();
    const rect = match.getBoundingClientRect();
    $('reader-scroll').scrollBy({ top: rect.top - box.top - box.height / 3, behavior: 'smooth' });
  }
}

findInput.addEventListener('input', () => find(true));
findInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || !matches.length) return;
  event.preventDefault();
  showMatch((matchIndex + (event.shiftKey ? -1 : 1) + matches.length) % matches.length, true);
});
$('only').addEventListener('click', () => filterSpeaker(null));

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Over plain http from another device, or in a frame without clipboard permission, there is no clipboard API.
    const area = element('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    if (!copied) return toast('Could not copy.');
  }
  toast('Copied');
}

let toastTimer = null;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2000);
}

// Saves the shown document as text or Markdown. Markdown of the speaker transcript puts each speaker and time in bold
// above the turn; other documents are saved as they are.
async function download(format) {
  const { name, document: doc } = open;
  const turns = format === 'md' && doc === 'speaker_transcript' && await open.turns;
  const text = turns
    ? turns.map(turn => `**${turn.speaker}** · ${formatClock(turn.start)}\n\n${turn.text}\n`).join('\n')
    : (await api(readPath(name, doc))).text;
  const link = element('a');
  link.href = URL.createObjectURL(new Blob([text], { type: format === 'md' ? 'text/markdown' : 'text/plain' }));
  link.download = `${name} - ${LABELS[doc] || doc}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href));
}

for (const button of document.querySelectorAll('#download button'))
  button.addEventListener('click', () => {
    $('download').open = false;
    download(button.dataset.format).catch(error => toast(error.message));
  });
document.addEventListener('click', event => {
  if (!$('download').contains(event.target)) $('download').open = false;
});

// ---- Player: the only code that touches <audio> ----

const audio = $('audio');
const RATES = [1, 1.25, 1.5, 2];
const PLAY_ICON = 'M7 4l13 8-13 8z';
const PAUSE_ICON = 'M6 4h4v16H6zM14 4h4v16h-4z';
let playerName = null;
let timeline = null;

// Points the player at a meeting's recording; the same meeting keeps playing, null stops and unloads.
function playerOpen(name) {
  if (name === playerName) return;
  playerName = name;
  timeline = null;
  $('reader').dataset.audio = 'ready';
  audio.pause();
  if (name) {
    audio.src = `/api/recording?name=${encodeURIComponent(name)}`;
  } else {
    audio.removeAttribute('src');
    audio.load();
  }
  paintTimeline();
  update();
}

// Paints the seek bar: one segment per speaker turn in its speaker's colour, or one plain segment without turns.
function playerTimeline(turns) {
  timeline = turns;
  paintTimeline();
}

function playFrom(seconds) {
  audio.currentTime = seconds;
  audio.play().catch(() => {});
}

function paintTimeline() {
  const duration = audio.duration;
  const spans = timeline && isFinite(duration) && duration > 0
    ? timeline.map(turn => [turn.start / duration, (Math.max(turn.end, turn.start + 1) - turn.start) / duration, turn.colour])
    : [[0, 1, 'var(--muted)']];
  for (const track of document.querySelectorAll('#seek .track'))
    track.replaceChildren(...spans.map(([left, width, colour]) => {
      const span = element('span');
      span.style.left = `${100 * left}%`;
      span.style.width = `${100 * width}%`;
      span.style.background = colour;
      return span;
    }));
}

function update() {
  const duration = isFinite(audio.duration) ? audio.duration : 0;
  const position = audio.currentTime;
  $('clock').textContent = `${formatClock(position)} / ${duration ? formatClock(duration) : '--:--'}`;
  $('seek').style.setProperty('--p', `${duration ? 100 * position / duration : 0}%`);
  $('seek-input').max = duration;
  $('seek-input').value = position;
  follow(position);
}

function showPlaying() {
  $('play-icon').setAttribute('d', audio.paused ? PLAY_ICON : PAUSE_ICON);
  $('play').setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
}

audio.addEventListener('timeupdate', update);
audio.addEventListener('seeked', update);
audio.addEventListener('durationchange', () => { paintTimeline(); update(); });
audio.addEventListener('play', showPlaying);
audio.addEventListener('pause', showPlaying);
audio.addEventListener('error', () => { if (playerName) $('reader').dataset.audio = 'none'; });
$('play').addEventListener('click', () => audio.paused ? audio.play().catch(() => {}) : audio.pause());
$('back15').addEventListener('click', () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
$('forward15').addEventListener('click', () => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 15); });
$('seek-input').addEventListener('input', event => { audio.currentTime = Number(event.target.value); });
$('rate').addEventListener('click', () => {
  const rate = RATES[(RATES.indexOf(audio.playbackRate) + 1) % RATES.length];
  audio.playbackRate = audio.defaultPlaybackRate = rate;
  $('rate').textContent = `${rate}×`;
});

// ---- Upload ----

const fileInput = $('file');
const drop = $('drop');
fileInput.addEventListener('change', () => fileInput.files[0] && upload(fileInput.files[0]));
drop.addEventListener('dragover', () => drop.classList.add('over'));
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', event => {
  drop.classList.remove('over');
  const file = event.dataTransfer.files[0];
  if (file && !fileInput.disabled) upload(file);
});
// A file dropped anywhere else, or while an upload runs, would otherwise open in the tab and abort the upload.
for (const type of ['dragover', 'drop']) document.addEventListener(type, event => event.preventDefault());

function formatSize(bytes) {
  return bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

function upload(file) {
  const stage = $('queue-stage');
  const progress = $('progress');
  $('queue').hidden = false;
  $('queue-name').textContent = file.name;
  $('queue-size').textContent = formatSize(file.size);
  progress.style.width = '0';
  stage.className = 'note';
  stage.textContent = 'Uploading…';
  drop.classList.add('busy');
  fileInput.disabled = true;

  const request = new XMLHttpRequest();
  const language = document.querySelector('input[name="language"]:checked').value;
  request.open('POST', `/api/meetings?filename=${encodeURIComponent(file.name)}&language=${encodeURIComponent(language)}`);
  request.setRequestHeader('X-Minutes', '1');
  request.upload.addEventListener('progress', event => {
    if (!event.lengthComputable) return;
    progress.style.width = `${(100 * event.loaded / event.total).toFixed(1)}%`;
    stage.textContent = `Uploading ${Math.floor(100 * event.loaded / event.total)}%`;
  });
  const finish = message => {
    drop.classList.remove('busy');
    fileInput.disabled = false;
    fileInput.value = '';
    if (message) {
      stage.className = 'error';
      stage.textContent = message;
    } else {
      $('queue').hidden = true;
    }
  };
  request.addEventListener('load', async () => {
    let body = {};
    try { body = JSON.parse(request.responseText); } catch {}
    if (request.status !== 202) return finish(body.error || `Upload failed (${request.status}).`);
    finish();
    await refresh();
    if (meetings.some(m => m.name === body.name)) await show(body.name, null).then(manualChange);
  });
  request.addEventListener('error', () => finish('Upload failed. Check the connection and try again.'));
  request.send(file);
}

// ---- Relay ----

async function present(intent, { signal }) {
  if (intent.viewId !== 'meeting') throw new Error(`Unknown view ${intent.viewId}.`);
  const name = intent.state?.name;
  const { meetings: next } = await api('/api/meetings');
  signal.throwIfAborted();
  meetings = next;
  renderList();
  schedulePoll();
  if (!name) {
    closeMeeting('library');
    return context();
  }
  const meeting = meetings.find(m => m.name === name);
  if (!meeting) throw new Error(`No meeting named ${name}.`);
  const doc = intent.state.document || 'transcript';
  if (!meeting.documents.includes(doc)) throw new Error(`${name} has no ${LABELS[doc] || doc}.`);
  await show(name, doc);
  signal.throwIfAborted();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  signal.throwIfAborted();
  return context();
}

function connectRelay() {
  const params = new URLSearchParams(location.search);
  if (location.pathname !== '/_relay/view' || parent === window) return;
  const parentOrigin = params.get('parentOrigin');
  const script = document.createElement('script');
  script.src = `${parentOrigin}/app-bridge.js`;
  script.addEventListener('load', () => {
    bridge = RelayApp.connect({ token: params.get('token'), parentOrigin, getContext: context, present });
  });
  document.head.append(script);
}

closeMeeting('library');
connectRelay();
refresh().catch(error => {
  $('empty').hidden = false;
  $('empty').textContent = error.message;
});
