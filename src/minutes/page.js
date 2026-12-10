// The Minutes page: upload recordings, list meetings, read their documents (find in, copy from and download them),
// see each meeting's summary and speakers beside them, name the speakers, play their recordings, and bookmark lines
// and moments into the meeting's highlights. Inside Relay it also reports which meeting is open and opens the one the
// agent presents.
'use strict';

const LABELS = { transcript: 'Transcript', speaker_transcript: 'Speakers', highlights: 'Highlights' };
const STATUS = { queued: 'Queued', transcribing: 'Transcribing…', failed: 'Failed', ready: 'Ready', untranscribed: 'No transcript' };
const RECENT = 6;
const $ = id => document.getElementById(id);

let meetings = [];
// The open meeting. turns is a promise of the parsed speaker transcript and summary one of summary.md's text, each
// null when the meeting has none; highlights is a promise of its bookmarks as /api/highlights lists them. They load
// once per meeting and documents list (loaded holds that key); turns is shared by the Speakers view, the overview and
// the player's seek bar. only is the speaker the Speakers view is filtered to, or null. overview is true while the
// overview, not the document, is selected (it is a tab only on narrow screens).
const closed = () => ({
  name: null, document: null, overview: false, loaded: null, only: null,
  turns: Promise.resolve(null), summary: Promise.resolve(null), highlights: Promise.resolve([]),
});
let open = closed();
let bridge = null;
let pollTimer = null;
let readSeq = 0;

async function api(path, init = {}) {
  const response = await fetch(path, { cache: 'no-store', ...init });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

// The summary lives in the overview, so the overview reports itself as the summary document Relay knows.
function context() {
  const summary = open.overview && meetings.find(m => m.name === open.name)?.documents.includes('summary');
  const doc = summary ? 'summary' : open.document;
  return { viewId: 'meeting', state: open.name ? { name: open.name, ...(doc && { document: doc }) } : {} };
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
    await show(after.name, doc, open.overview).catch(() => {});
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

// The document a meeting opens on. The summary is not one: it is always in the overview.
function defaultDocument(meeting) {
  return ['transcript', 'speaker_transcript'].find(doc => meeting.documents.includes(doc)) || null;
}

// ---- Reader ----

// Opens a meeting and one of its documents (or none when it has no documents yet), with the overview selected or not,
// and resolves once rendered.
async function show(name, doc, overview = false) {
  const meeting = meetings.find(m => m.name === name);
  const sameMeeting = open.name === name;
  open.name = name;
  open.document = doc;
  open.overview = overview;
  const seq = ++readSeq;
  const key = `${name}\n${meeting.documents.join()}`;
  if (open.loaded !== key) {
    open.loaded = key;
    open.only = null;
    playerOpen(name);
    open.turns = meeting.documents.includes('speaker_transcript')
      ? api(readPath(name, 'speaker_transcript')).then(body => parseTurns(body.text), () => null)
      : Promise.resolve(null);
    open.highlights = api(`/api/highlights?name=${encodeURIComponent(name)}`).then(body => body.highlights, () => []);
    open.summary = meeting.documents.includes('summary')
      ? api(readPath(name, 'summary')).then(body => body.text, () => null)
      : Promise.resolve(null);
    open.turns.then(turns => { if (open.loaded === key) playerTimeline(turns); });
    // Reloading the same meeting keeps the old overview until the new one is ready, so it does not jump.
    if (!sameMeeting) renderOverview(null, null);
    Promise.all([open.summary, open.turns]).then(([summary, turns]) => {
      if (open.loaded === key) renderOverview(summary, turns);
    });
  }
  setView('reader');
  markOpen();
  $('name').textContent = name;
  $('meta').textContent = `${formatTime(meeting.modified)} · ${STATUS[meeting.status] || meeting.status}`;
  const tabs = meeting.documents.filter(tabDoc => tabDoc in LABELS).map(tabDoc => {
    const tab = element('button', '', LABELS[tabDoc]);
    tab.setAttribute('aria-selected', String(tabDoc === doc));
    tab.addEventListener('click', () => show(name, tabDoc).catch(() => {}).then(manualChange));
    return tab;
  });
  if (meeting.documents.some(tabDoc => tabDoc === 'summary' || tabDoc === 'speaker_transcript')) {
    const tab = element('button', 'overview-tab', 'Overview');
    tab.setAttribute('aria-selected', String(overview));
    tab.addEventListener('click', () => show(name, doc, true).catch(() => {}).then(manualChange));
    tabs.push(tab);
  }
  for (const tab of tabs) {
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
  }
  $('tabs').replaceChildren(...tabs);
  $('reader').dataset.pane = overview ? 'overview' : 'document';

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
    if (doc === 'highlights') {
      const [highlights, turns] = await Promise.all([open.highlights, open.turns]);
      if (seq !== readSeq) return;
      text.replaceChildren(...renderHighlights(highlights, turns));
      applyFilter();
      return;
    }
    const turns = doc === 'speaker_transcript' && await open.turns;
    if (seq !== readSeq) return;
    if (turns) {
      text.replaceChildren(...renderTurns(turns));
      applyFilter();
      follow(audio.currentTime);
      open.highlights.then(highlights => { if (seq === readSeq) paintStars(highlights); });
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

// One block per turn. Its time plays the recording from there, its speaker shows only that speaker's turns, its star
// bookmarks it, and its copy button copies it.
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
    const star = element('button', 'star');
    star.type = 'button';
    star.setAttribute('aria-label', 'Bookmark this line');
    star.setAttribute('aria-pressed', 'false');
    star.title = 'Bookmark';
    star.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/></svg>';
    star.addEventListener('click', () => changeBookmarks(highlights => {
      const mark = highlights.find(h => starOf(h, start, speaker));
      return mark ? ['DELETE', { key: mark.key }] : ['POST', { at: start, speaker }];
    }));
    turn.append(who, when, element('p', '', text), star, copy);
    return turn;
  });
}

// ---- Overview: the summary and the speakers beside the document ----

// Fills the overview with the summary and each speaker's talk time; the overview hides when it has neither.
function renderOverview(summary, turns) {
  $('summary').replaceChildren(...(summary ? renderMarkdown(summary) : []));
  $('summary-section').hidden = !summary;
  $('speakers').replaceChildren(...(turns ? speakerTotals(turns).map(renderSpeaker) : []));
  $('speakers-section').hidden = !turns;
  $('overview').hidden = !summary && !turns;
}

// Each speaker once, in order of appearance, with their colour and the seconds of their turns added up.
function speakerTotals(turns) {
  const totals = new Map();
  for (const { speaker, colour, start, end } of turns) {
    const total = totals.get(speaker) || totals.set(speaker, { speaker, colour, seconds: 0 }).get(speaker);
    total.seconds += end - start;
  }
  return [...totals.values()];
}

// A speaker's row: their name shows only their turns, and the pencil renames them for this meeting.
function renderSpeaker({ speaker, colour, seconds }) {
  const row = element('li');
  row.style.setProperty('--c', colour);
  const name = element('button', 'who', speaker);
  name.type = 'button';
  name.title = 'Show only this speaker';
  name.addEventListener('click', async () => {
    await show(open.name, 'speaker_transcript').catch(() => {});
    filterSpeaker(speaker);
    manualChange();
  });
  const rename = element('button', 'rename');
  rename.type = 'button';
  rename.setAttribute('aria-label', `Rename ${speaker}`);
  rename.title = 'Rename';
  rename.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/></svg>';
  rename.addEventListener('click', () => renameSpeaker(name, speaker));
  row.append(element('span', 'mark'), name, element('span', 'talk', formatClock(seconds)), rename);
  return row;
}

// Swaps a speaker's name for a text box. Enter or leaving the box saves, Escape cancels; a blank name restores the
// SPEAKER_xx label. Saving reloads the meeting, so every view shows the new name.
function renameSpeaker(name, speaker) {
  const input = element('input', 'rename-input');
  input.value = speaker;
  input.maxLength = 60;
  input.setAttribute('aria-label', `New name for ${speaker}`);
  let done = false;
  const finish = async save => {
    if (done) return;
    done = true;
    const to = input.value.trim();
    input.replaceWith(name);
    if (!save || to === speaker) return;
    const meeting = open.name;
    const query = `name=${encodeURIComponent(meeting)}&speaker=${encodeURIComponent(speaker)}&to=${encodeURIComponent(to)}`;
    try {
      await api(`/api/speakers?${query}`, { method: 'POST', headers: { 'X-Minutes': '1' } });
    } catch (error) {
      return toast(error.message);
    }
    if (open.name !== meeting) return;
    // Reload, keeping the reader where it was and the speaker filter on the renamed speaker.
    const only = open.only === speaker ? to || null : open.only;
    const scrollTop = $('reader-scroll').scrollTop;
    open.loaded = null;
    await show(meeting, open.document, open.overview).catch(() => {});
    if (open.name !== meeting) return;
    filterSpeaker(only);
    $('reader-scroll').scrollTop = scrollTop;
  };
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') finish(true);
    else if (event.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  name.replaceWith(input);
  input.select();
}

// Markdown for the summary, as far as summaries use it: # to ###### headings (shown one size down, to fit the panel),
// flat - * + bullet and 1. 1) numbered lists, paragraphs that keep their line breaks, **bold**, and *italic* with no
// space inside the asterisks. Underscores are never markup, so SPEAKER_00 stays whole; everything else is plain text.
// Builds nodes from text only, never HTML.
function renderMarkdown(text) {
  const nodes = [];
  let list = null;
  let paragraph = null;
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const item = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/);
    if (!line.trim()) {
      list = paragraph = null;
    } else if (heading) {
      nodes.push(renderInline(element(`h${Math.min(heading[1].length + 2, 5)}`), heading[2]));
      list = paragraph = null;
    } else if (item) {
      const tag = item[1] ? 'UL' : 'OL';
      if (list?.tagName !== tag) {
        list = element(tag);
        if (item[2] && item[2] !== '1') list.start = Number(item[2]);
        nodes.push(list);
      }
      list.append(renderInline(element('li'), item[3]));
      paragraph = null;
    } else if (paragraph) {
      paragraph.append('\n');
      renderInline(paragraph, line);
    } else {
      paragraph = renderInline(element('p'), line);
      nodes.push(paragraph);
      list = null;
    }
  }
  return nodes;
}

function renderInline(node, text) {
  text.split(/(\*\*[^*]+\*\*|\*[^\s*](?:[^*]*[^\s*])?\*)/).forEach((part, index) => {
    if (index % 2 === 0) node.append(part);
    else if (part.startsWith('**')) node.append(element('strong', '', part.slice(2, -2)));
    else node.append(element('em', '', part.slice(1, -1)));
  });
  return node;
}

// ---- Highlights: bookmarked lines and moments ----

let bookmarkChanges = Promise.resolve();

// Makes one change to the bookmarks, after the changes before it, and shows the result. decide(highlights) gets the
// bookmarks as they are by then and returns the change: ['POST', {at, speaker?}] bookmarks a line (or without a
// speaker a moment), ['PATCH', {key, note}] sets a note, ['DELETE', {key}] removes one. Resolves to whether it worked.
function changeBookmarks(decide) {
  const name = open.name;
  let method;
  const change = bookmarkChanges
    .then(() => open.highlights)
    .then(highlights => {
      const [chosen, params] = decide(highlights);
      method = chosen;
      const query = new URLSearchParams({ name, ...params });
      return api(`/api/highlights?${query}`, { method, headers: { 'X-Minutes': '1' } });
    })
    .then(({ highlights }) => {
      if (open.name !== name) return true;
      open.highlights = Promise.resolve(highlights);
      // A new note is already in its box; redrawing would take the focus from the next one.
      if (method === 'PATCH') return true;
      if (open.document !== 'highlights') {
        paintStars(highlights);
        return true;
      }
      return open.turns.then(turns => {
        if (open.name !== name || open.document !== 'highlights') return true;
        $('text').replaceChildren(...renderHighlights(highlights, turns));
        applyFilter();
        return true;
      });
    }, error => { toast(error.message); return false; });
  bookmarkChanges = change;
  return change;
}

// Whether a highlight is the bookmark of the line `speaker` starts at `start`.
function starOf(highlight, start, speaker) {
  return highlight.starred && highlight.at === start && highlight.speaker === speaker;
}

function paintStars(highlights) {
  for (const turn of $('text').querySelectorAll('.turn')) {
    const starred = highlights.some(h => starOf(h, Number(turn.dataset.start), turn.dataset.speaker));
    turn.querySelector('.star').setAttribute('aria-pressed', String(starred));
  }
}

// One row per bookmark: its time plays from there, then the speaker and line, a note box (Enter or leaving it saves)
// and a remove button. turns, when given, colours the speakers as everywhere else.
function renderHighlights(highlights, turns) {
  if (!highlights.length)
    return [element('p', 'note', 'Nothing bookmarked yet. Star a line in Speakers, or press the bookmark button in the player while listening.')];
  const colours = new Map((turns || []).map(turn => [turn.speaker, turn.colour]));
  return highlights.map(({ key, at, speaker, line, note }) => {
    const row = element('div', 'highlight');
    if (colours.has(speaker)) row.style.setProperty('--c', colours.get(speaker));
    const when = element('button', 'when', formatClock(at));
    when.type = 'button';
    when.setAttribute('aria-label', `Play from ${formatClock(at)}`);
    when.addEventListener('click', () => playFrom(at));
    const input = element('input', 'note-input');
    input.value = note;
    input.placeholder = 'Add a note';
    input.maxLength = 200;
    input.setAttribute('aria-label', `Note for ${formatClock(at)}`);
    input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); });
    input.addEventListener('change', () => changeBookmarks(() => ['PATCH', { key, note: input.value }]));
    const remove = element('button', 'remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove the bookmark at ${formatClock(at)}`);
    remove.title = 'Remove';
    remove.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    remove.addEventListener('click', () => changeBookmarks(() => ['DELETE', { key }]));
    row.append(when, element('span', 'who', speaker || 'Moment'), ...(line ? [element('p', '', line)] : []), input, remove);
    return row;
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
$('mark').addEventListener('click', async () => {
  const at = Math.floor(audio.currentTime);
  if (await changeBookmarks(() => ['POST', { at }])) toast(`Bookmarked ${formatClock(at)}`);
});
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
  if (doc === 'summary') await show(name, defaultDocument(meeting), true);
  else await show(name, doc);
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
