// The Minutes page: upload recordings, list meetings, read their documents. Inside Relay it also
// reports which meeting is open and opens the one the agent presents.
'use strict';

const LABELS = { transcript: 'Transcript', speaker_transcript: 'Speakers', summary: 'Summary' };
const STATUS = { queued: 'Queued', transcribing: 'Transcribing…', failed: 'Failed', ready: 'Ready', untranscribed: 'No transcript' };
const RECENT = 6;
const $ = id => document.getElementById(id);

let meetings = [];
let open = { name: null, document: null };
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
  open = { name: null, document: null };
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
  open = { name, document: doc };
  const seq = ++readSeq;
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
  if (!doc) { text.replaceChildren(); return; }
  text.replaceChildren(element('p', 'note', 'Loading…'));
  try {
    const body = await api(`/api/read?name=${encodeURIComponent(name)}&document=${encodeURIComponent(doc)}`);
    if (seq === readSeq) text.replaceChildren(...(doc === 'speaker_transcript' && renderTurns(body.text) || [element('pre', '', body.text)]));
  } catch (error) {
    if (seq === readSeq) text.replaceChildren(element('p', 'error', error.message));
    throw error;
  }
}

// The speaker transcript as one block per turn, each speaker in its own colour, or null when the text is not in
// the "[SPEAKER_00 | 00:00:01 -> 00:00:04]\ntext" form the pipeline writes.
function renderTurns(text) {
  const colours = new Map();
  const turns = [];
  for (const block of text.trim().split(/\n\n(?=\[)/)) {
    const match = block.match(/^\[(.+?) \| (\d+:\d\d:\d\d) -> [\d:]+\]\n([\s\S]*)$/);
    if (!match) return null;
    const [, speaker, start, words] = match;
    if (!colours.has(speaker)) colours.set(speaker, `var(--spk-${colours.size % 4 + 1})`);
    const turn = element('div', 'turn');
    turn.style.setProperty('--c', colours.get(speaker));
    turn.append(element('span', 'who', speaker), element('span', 'when', start.replace(/^00:/, '')), element('p', '', words));
    turns.push(turn);
  }
  return turns.length ? turns : null;
}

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
