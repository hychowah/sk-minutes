// How the page writes times, sizes and names of things.

import type { DocumentName, Status } from './api';

/** The documents a meeting shows as tabs, by their tab names. The summary is not one: it is in the overview. */
export const TABS: Partial<Record<DocumentName, string>> = {
  transcript: 'Transcript',
  speaker_transcript: 'Speakers',
  highlights: 'Highlights',
};

export const STATUS: Record<Status, string> = {
  queued: 'Queued',
  transcribing: 'Transcribing…',
  failed: 'Failed',
  ready: 'Ready',
  untranscribed: 'No transcript',
};

/** The spoken languages an upload can be transcribed in, as the server names them. */
export const LANGUAGES: [string, string][] = [
  ['auto', 'Detect'],
  ['zh', 'Mandarin'],
  ['yue', 'Cantonese'],
  ['en', 'English'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
];

/** A document's name for people: its tab name, else as the server names it. */
export const documentLabel = (document: DocumentName) => TABS[document] || document;

/** A position in a recording: m:ss, or h:mm:ss from an hour. */
export function clock(seconds: number): string {
  const whole = Math.floor(seconds);
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
  const pad = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function date(iso: string): string {
  const value = new Date(iso);
  return isNaN(value.getTime()) ? iso : value.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

export function size(bytes: number): string {
  return bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}
