// The server's page API (server.py). A failed request rejects with Error(the server's message); response shapes are
// trusted. Requests that change the meetings folder carry X-Minutes: 1, which the server takes only from its own page.

export type Status = 'queued' | 'transcribing' | 'failed' | 'ready' | 'untranscribed';
export type DocumentName = 'transcript' | 'speaker_transcript' | 'summary' | 'highlights';

/** A meeting as the list shows it, newest first. documents are what read() can return for it; modified is the
 * meeting's date as an ISO time; error is set when status is failed. */
export interface MeetingEntry {
  name: string;
  status: Status;
  error?: string;
  documents: DocumentName[];
  modified: string;
}

/** What the page shows of a meeting: {transcript, summary, turns, highlights}. transcript and summary are the files'
 * text, or null. turns are the speaker transcript's lines in order as {speaker, start, end, text, bookmark}: speaker by
 * the name given with nameSpeaker(), times in whole seconds, bookmark the key of that line's bookmark or null.
 * highlights are the bookmarks in time order as {key, at, speaker, line, note}. */
export interface Meeting {
  transcript: string | null;
  summary: string | null;
  turns: Turn[];
  highlights: Highlight[];
}

export interface Turn {
  speaker: string;
  start: number;
  end: number;
  text: string;
  bookmark: string | null;
}

export interface Highlight {
  key: string;
  at: number;
  speaker: string;
  line: string;
  note: string;
}

type Query = Record<string, string | number>;

async function request<T>(path: string, query: Query = {}, method = 'GET'): Promise<T> {
  const init: RequestInit = { method, cache: 'no-store', headers: method === 'GET' ? {} : { 'X-Minutes': '1' } };
  const response = await fetch(url(path, query), init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

function url(path: string, query: Query): string {
  const search = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)])).toString();
  return search ? `${path}?${search}` : path;
}

/** The meetings, and whether an upload can ask for Claude (the server has a Claude key). */
export const list = () => request<{ meetings: MeetingEntry[]; claude: boolean }>('/api/meetings');
export const meeting = (name: string) => request<Meeting>('/api/meeting', { name });
/** A document's text as Relay reads it: the speaker transcript with the given names, the highlights as text. */
export const read = (name: string, document: DocumentName) =>
  request<{ text: string }>('/api/read', { name, document }).then(body => body.text);
export const recordingUrl = (name: string) => url('/api/recording', { name });

/** Names the speaker shown as `speaker`; a blank name restores the SPEAKER_xx label. */
export const nameSpeaker = (name: string, speaker: string, to: string) =>
  request<Meeting>('/api/speakers', { name, speaker, to }, 'POST');
/** Bookmarks second `at`: the line `speaker` starts then or, without a speaker, the moment. */
export const bookmark = (name: string, at: number, speaker?: string) =>
  request<Meeting>('/api/highlights', { name, at, ...(speaker && { speaker }) }, 'POST');
export const note = (name: string, key: string, note: string) =>
  request<Meeting>('/api/highlights', { name, key, note }, 'PATCH');
export const unbookmark = (name: string, key: string) =>
  request<Meeting>('/api/highlights', { name, key }, 'DELETE');

/** Uploads a recording to be transcribed in `language`, then corrected and summarised by Claude when `claude`, and
 * resolves to the new meeting's name. onProgress gets the fraction sent so far. XMLHttpRequest, because fetch reports
 * no upload progress. */
export function upload(
  file: File,
  language: string,
  claude: boolean,
  onProgress: (fraction: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', url('/api/meetings', { filename: file.name, language, ...(claude && { claude: 1 }) }));
    request.setRequestHeader('X-Minutes', '1');
    request.upload.addEventListener('progress', event => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    request.addEventListener('load', () => {
      let body: { name?: string; error?: string } = {};
      try {
        body = JSON.parse(request.responseText);
      } catch {}
      if (request.status === 202 && body.name) resolve(body.name);
      else reject(new Error(body.error || `Upload failed (${request.status}).`));
    });
    request.addEventListener('error', () => reject(new Error('Upload failed. Check the connection and try again.')));
    request.send(file);
  });
}
