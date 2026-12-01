// The Minutes page: upload recordings, list meetings, read their documents. Inside Relay it also
// reports which meeting is open and opens the one the agent presents.
'use strict';

const LABELS = { transcript: 'Transcript', speaker_transcript: 'Speakers', summary: 'Summary' };
const STATUS = { queued: 'Queued', transcribing: 'Transcribing…', failed: 'Failed', ready: 'Ready', untranscribed: 'No transcript' };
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

function renderList() {
  const list = $('list');
  list.replaceChildren(...meetings.map(meeting => {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-current', String(meeting.name === open.name));
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = meeting.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const badge = document.createElement('span');
    badge.className = `badge ${meeting.status}`;
    badge.textContent = STATUS[meeting.status] || meeting.status;
    const time = document.createElement('span');
    time.textContent = formatTime(meeting.modified);
    meta.append(badge, time);
    button.append(name, meta);
    button.addEventListener('click', () => show(meeting.name, defaultDocument(meeting)).catch(() => {}).then(manualChange));
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
  $('empty').hidden = meetings.length > 0;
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
  showReader(true);
  $('name').textContent = name;
  $('tabs').replaceChildren(...meeting.documents.map(tabDoc => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(tabDoc === doc));
    tab.textContent = LABELS[tabDoc] || tabDoc;
    tab.addEventListener('click', () => show(name, tabDoc).catch(() => {}).then(manualChange));
    return tab;
  }));
  for (const button of $('list').querySelectorAll('button'))
    button.setAttribute('aria-current', String(button.querySelector('.name').textContent === name));
  document.body.classList.add('reading');

  const status = $('status');
  const note = meeting.status === 'failed' ? `Transcription failed: ${meeting.error || 'unknown error'}`
    : meeting.status === 'queued' ? 'Waiting to be transcribed…'
    : meeting.status === 'transcribing' ? 'Transcribing… this page updates when it is done.'
    : !meeting.documents.includes('transcript') ? 'This meeting has no transcript.' : '';
  status.textContent = note;
  status.hidden = !note || (doc && doc !== 'transcript');
  status.className = meeting.status === 'failed' ? 'error' : 'note';

  const text = $('text');
  if (!doc) { text.textContent = ''; return; }
  text.textContent = 'Loading…';
  try {
    const body = await api(`/api/read?name=${encodeURIComponent(name)}&document=${encodeURIComponent(doc)}`);
    if (seq === readSeq) text.textContent = body.text;
  } catch (error) {
    if (seq === readSeq) text.textContent = error.message;
    throw error;
  }
}

function showReader(visible) {
  $('head').hidden = !visible;
  $('body').hidden = !visible;
  $('placeholder').hidden = visible;
}

$('back').addEventListener('click', () => {
  document.body.classList.remove('reading');
});

// ---- Upload ----

const fileInput = $('file');
const sendButton = $('send');
fileInput.addEventListener('change', () => { sendButton.disabled = !fileInput.files.length; });

sendButton.addEventListener('click', () => {
  const file = fileInput.files[0];
  if (!file) return;
  const error = $('upload-error');
  const progress = $('progress');
  error.hidden = true;
  progress.hidden = false;
  progress.value = 0;
  sendButton.disabled = true;
  fileInput.disabled = true;

  const request = new XMLHttpRequest();
  const language = $('language').value;
  request.open('POST', `/api/meetings?filename=${encodeURIComponent(file.name)}&language=${encodeURIComponent(language)}`);
  request.setRequestHeader('X-Minutes', '1');
  request.upload.addEventListener('progress', event => {
    if (event.lengthComputable) progress.value = event.loaded / event.total;
  });
  const finish = async message => {
    progress.hidden = true;
    fileInput.disabled = false;
    if (message) {
      error.textContent = message;
      error.hidden = false;
      sendButton.disabled = !fileInput.files.length;
      return;
    }
    fileInput.value = '';
    sendButton.disabled = true;
  };
  request.addEventListener('load', async () => {
    let body = {};
    try { body = JSON.parse(request.responseText); } catch {}
    if (request.status !== 202) return finish(body.error || `Upload failed (${request.status}).`);
    await finish();
    await refresh();
    if (meetings.some(m => m.name === body.name)) await show(body.name, null).then(manualChange);
  });
  request.addEventListener('error', () => finish('Upload failed. Check the connection and try again.'));
  request.send(file);
});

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
    open = { name: null, document: null };
    showReader(false);
    document.body.classList.remove('reading');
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

showReader(false);
connectRelay();
refresh().catch(error => {
  $('empty').hidden = false;
  $('empty').textContent = error.message;
});
