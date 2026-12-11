// The page's state and everything it does, as plain functions over one state object; the views only render it and
// call these actions. Views re-render through useModel().
//
// Rules:
// - Actions never reject. A failure becomes state: changes the user makes show a toast, a meeting that fails to load
//   shows its error in place of the document (opening it again retries), a failed first listing shows in the library,
//   a failed poll retries, and a failed upload shows on the upload.
// - open() resolves once the meeting's latest load has finished. A name passed to it must be listed.
// - The list is polled while a meeting is queued or transcribing. A poll that sees the open meeting's status or
//   documents change reloads it in place, on the same document while it still has it; that is not a navigation.
// - While a meeting reloads, the old one stays on screen.
// - Bookmark changes run one at a time, each deciding from the meeting the change before it left.
// - After a rename the speaker filter follows the renamed speaker.
// - onNavigated listeners hear of each navigation the user (or Relay) starts, once it has settled.

import { useSyncExternalStore } from 'react';
import * as api from './api';
import type { DocumentName, Meeting, MeetingEntry, Turn } from './api';
import { clock, documentLabel } from './format';
import * as player from './player';
import { markdownOf } from './turns';

export type Screen =
  | { view: 'library' }
  | { view: 'upload' }
  | {
      view: 'reader';
      name: string;
      /** The document shown, or null when the meeting has none yet. */
      document: DocumentName | null;
      /** The overview is selected instead of the document (a tab of its own only on narrow screens). */
      overview: boolean;
      /** The speaker the speaker transcript is filtered to, or null. */
      only: string | null;
      /** null while the meeting first loads. */
      meeting: Meeting | null;
      error: string | null;
    };

export type Reader = Extract<Screen, { view: 'reader' }>;

export interface Upload {
  language: string;
  /** Whether the next upload asks Claude to correct its transcripts and write its summary. Off until chosen, and
   * off again after each upload, so every recording needs its own tick; a failed upload keeps it for the retry. */
  claude: boolean;
  /** The recording being uploaded, or the last one that failed, or null. progress is null until the first report. */
  file: { name: string; size: number; progress: number | null; error: string | null } | null;
}

export interface State {
  /** null until the first listing. */
  meetings: MeetingEntry[] | null;
  /** Whether an upload can ask for Claude; false until the first listing. */
  claude: boolean;
  listError: string | null;
  screen: Screen;
  upload: Upload;
  toast: string | null;
}

const POLL_MS = 3000;
const TOAST_MS = 2000;

let state: State = {
  meetings: null,
  claude: false,
  listError: null,
  screen: { view: 'library' },
  upload: { language: 'auto', claude: false, file: null },
  toast: null,
};
const listeners = new Set<() => void>();
const navigated = new Set<() => void>();
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let loads = 0; // Counts meeting loads and changes, so only the latest one lands.
let loading: Promise<void> = Promise.resolve(); // The latest load.
let changes: Promise<unknown> = Promise.resolve();

function set(change: Partial<State>) {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

/** The open meeting's screen, or null outside the reader. */
function reader(): Reader | null {
  return state.screen.view === 'reader' ? state.screen : null;
}

function setReader(change: Partial<Reader>) {
  const screen = reader();
  if (screen) set({ screen: { ...screen, ...change } });
}

function settle() {
  for (const listener of navigated) listener();
}

export const getState = () => state;

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useModel(): State {
  return useSyncExternalStore(subscribe, getState);
}

export function onNavigated(listener: () => void) {
  navigated.add(listener);
}

// ---- Meeting list ----

export function start() {
  return refresh();
}

/** Lists the meetings again, reloads the open meeting when its status or documents changed, and polls while a
 * meeting is queued or transcribing. Resolves to why the meetings could not be listed, or null. */
export async function refresh(): Promise<string | null> {
  clearTimeout(pollTimer);
  let next: MeetingEntry[];
  let claude: boolean;
  try {
    ({ meetings: next, claude } = await api.list());
  } catch (error) {
    if (!state.meetings) set({ listError: message(error) });
    poll();
    return message(error);
  }
  const screen = reader();
  const before = screen && state.meetings?.find(m => m.name === screen.name);
  set({ meetings: next, claude, listError: null });
  const after = screen && next.find(m => m.name === screen.name);
  if (screen && before && after && (after.status !== before.status || `${after.documents}` !== `${before.documents}`)) {
    const document = screen.document && after.documents.includes(screen.document) ? screen.document : opening(after);
    setReader({ document });
    await load(screen.name, changes);
  }
  poll();
  return null;
}

function poll() {
  clearTimeout(pollTimer);
  if (state.meetings?.some(m => m.status === 'queued' || m.status === 'transcribing'))
    pollTimer = setTimeout(refresh, POLL_MS);
}

/** The document a meeting opens on. */
function opening(meeting: MeetingEntry): DocumentName | null {
  return (['transcript', 'speaker_transcript'] as const).find(doc => meeting.documents.includes(doc)) || null;
}

// ---- Navigation ----

/** Leaves any open meeting for the library or the upload view. */
export function go(view: 'library' | 'upload') {
  player.load(null);
  set({ screen: { view } });
  settle();
}

/** Opens a listed meeting on `document` (by default the one it opens on, null for none) with the document selected,
 * loading it unless it is already open and loaded. Resolves once its latest load has finished. */
export async function open(name: string, document?: DocumentName | null) {
  const entry = state.meetings!.find(m => m.name === name)!;
  const screen = reader();
  const shown = document === undefined ? opening(entry) : document;
  if (screen?.name === name) {
    setReader({ document: shown, overview: false, error: null });
    if (screen.error) load(name, changes);
  } else {
    player.load(name);
    set({ screen: { view: 'reader', name, document: shown, overview: false, only: null, meeting: null, error: null } });
    load(name);
  }
  // A load started meanwhile (a poll's reload) replaces the one awaited, so wait for the latest.
  for (let awaited = loading; ; awaited = loading) {
    await awaited;
    if (awaited === loading) break;
  }
  settle();
}

export function showOverview() {
  setReader({ overview: true });
  settle();
}

/** Shows the speaker transcript with only `speaker`'s turns, or all of them with null. */
export function showSpeaker(speaker: string | null) {
  setReader({ document: 'speaker_transcript', overview: false, only: speaker });
  settle();
}

/** Loads the open meeting `name` into state, unless something newer has replaced it by then. A reload of the open
 * meeting starts `after` the changes under way, so it cannot read the meeting from before them. */
function load(name: string, after: Promise<unknown> = Promise.resolve()): Promise<void> {
  loading = after.then(async () => {
    const ticket = ++loads;
    try {
      const meeting = await api.meeting(name);
      if (ticket === loads && reader()?.name === name) setReader({ meeting, error: null });
    } catch (error) {
      if (ticket === loads && reader()?.name === name) setReader({ error: message(error) });
    }
  });
  return loading;
}

// ---- Changes to the open meeting ----

/** Runs one change to the meeting `name` after the changes before it. decide() gets the meeting as the change before
 * left it (null when another meeting is open by then) and returns the request to make, or null for none. The meeting
 * the server answers with replaces the open one. Resolves to whether the change was made. */
function change(name: string, decide: (meeting: Meeting | null) => Promise<Meeting> | null): Promise<boolean> {
  const run = changes.then(async () => {
    const screen = reader();
    const request = decide(screen?.name === name ? screen.meeting : null);
    if (!request) return false;
    const ticket = ++loads;
    try {
      const meeting = await request;
      if (ticket === loads && reader()?.name === name) setReader({ meeting, error: null });
      return true;
    } catch (error) {
      toast(message(error));
      return false;
    }
  });
  changes = run;
  return run;
}

/** Names the speaker shown as `speaker`; a blank name restores the SPEAKER_xx label. */
export async function rename(speaker: string, to: string) {
  const screen = reader();
  if (!screen?.meeting) return;
  const { name } = screen;
  // Turn order does not change, so the renamed speaker's first line tells its new name, however the server wrote it.
  const first = screen.meeting.turns.findIndex(turn => turn.speaker === speaker);
  if (!(await change(name, () => api.nameSpeaker(name, speaker, to)))) return;
  const after = reader();
  if (after?.name === name && after.only === speaker && after.meeting)
    setReader({ only: after.meeting.turns[first]?.speaker ?? null });
}

/** Bookmarks a line of the speaker transcript, or removes its bookmark. */
export function star(turn: Turn) {
  const { name } = reader()!;
  change(name, meeting => {
    const now = meeting?.turns.find(t => t.start === turn.start && t.speaker === turn.speaker);
    if (!now) return null;
    return now.bookmark ? api.unbookmark(name, now.bookmark) : api.bookmark(name, turn.start, turn.speaker);
  });
}

/** Bookmarks the moment being played. */
export async function bookmarkMoment() {
  const { name } = reader()!;
  const at = Math.floor(player.position());
  if (await change(name, () => api.bookmark(name, at))) toast(`Bookmarked ${clock(at)}`);
}

/** Sets a bookmark's note; a blank note clears it. */
export function note(key: string, text: string) {
  const { name } = reader()!;
  change(name, () => api.note(name, key, text));
}

export function unbookmark(key: string) {
  const { name } = reader()!;
  change(name, () => api.unbookmark(name, key));
}

// ---- Upload ----

export function setLanguage(language: string) {
  set({ upload: { ...state.upload, language } });
}

export function setClaude(claude: boolean) {
  set({ upload: { ...state.upload, claude } });
}

/** Uploads a recording, unless one is uploading, and opens its meeting once it is listed. */
export async function upload(recording: File) {
  if (state.upload.file && !state.upload.file.error) return;
  const file = { name: recording.name, size: recording.size, progress: null, error: null };
  const update = (change: Partial<NonNullable<Upload['file']>>) =>
    set({ upload: { ...state.upload, file: { ...state.upload.file!, ...change } } });
  set({ upload: { ...state.upload, file } });
  let name: string;
  try {
    const claude = state.claude && state.upload.claude;
    name = await api.upload(recording, state.upload.language, claude, progress => update({ progress }));
  } catch (error) {
    return update({ error: message(error) });
  }
  set({ upload: { ...state.upload, claude: false, file: null } });
  await refresh();
  if (state.meetings?.some(m => m.name === name)) await open(name, null);
}

// ---- Copy, download, toast ----

export async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Over plain http from another device, or in a frame without clipboard permission, there is no clipboard API.
    const area = document.createElement('textarea');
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

/** Saves the shown document as text or Markdown. Markdown of the speaker transcript puts each speaker and time in bold
 * above the turn; other documents are saved as Relay reads them. */
export async function download(format: 'txt' | 'md') {
  const screen = reader();
  if (!screen?.document) return;
  const { name, document: shown, meeting } = screen;
  let text: string;
  try {
    text =
      format === 'md' && shown === 'speaker_transcript' && meeting
        ? markdownOf(meeting.turns)
        : await api.read(name, shown);
  } catch (error) {
    return toast(message(error));
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: format === 'md' ? 'text/markdown' : 'text/plain' }));
  link.download = `${name} - ${documentLabel(shown)}.${format}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href));
}

function toast(text: string) {
  clearTimeout(toastTimer);
  set({ toast: text });
  toastTimer = setTimeout(() => set({ toast: null }), TOAST_MS);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
