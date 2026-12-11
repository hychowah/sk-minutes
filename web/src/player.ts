// The player: the page's only <audio> element, made here, and what the page shows of it. The model points it at the
// open meeting's recording; views read its state through usePlayer() and steer it with the functions below.

import { useSyncExternalStore } from 'react';
import { recordingUrl } from './api';

export interface PlayerState {
  /** The meeting whose recording is loaded, or null. */
  name: string | null;
  /** Position and length in seconds; duration is 0 until known. */
  time: number;
  duration: number;
  paused: boolean;
  rate: number;
  /** The loaded meeting has no playable recording. */
  failed: boolean;
}

const RATES = [1, 1.25, 1.5, 2];
const audio = document.createElement('audio');
audio.preload = 'metadata';
document.body.append(audio);

let state: PlayerState = { name: null, time: 0, duration: 0, paused: true, rate: 1, failed: false };
const listeners = new Set<() => void>();

function set(change: Partial<PlayerState>) {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

function update() {
  set({ time: audio.currentTime, duration: isFinite(audio.duration) ? audio.duration : 0, paused: audio.paused });
}

for (const type of ['timeupdate', 'seeked', 'durationchange', 'play', 'pause']) audio.addEventListener(type, update);
audio.addEventListener('error', () => {
  if (state.name) set({ failed: true });
});

/** Points the player at a meeting's recording. The same meeting keeps playing; null stops and unloads. */
export function load(name: string | null) {
  if (name === state.name) return;
  audio.pause();
  if (name) {
    audio.src = recordingUrl(name);
  } else {
    audio.removeAttribute('src');
    audio.load();
  }
  set({ name, failed: false });
  update();
}

// Setting currentTime reads back at once, so the seeking functions update the state at once: a controlled seek bar
// would otherwise jump back until the seek completes.

export function playFrom(seconds: number) {
  audio.currentTime = seconds;
  update();
  audio.play().catch(() => {});
}

export function toggle() {
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();
}

/** Moves the playhead by `seconds`, within the recording. */
export function skip(seconds: number) {
  audio.currentTime = Math.min(audio.duration || 0, Math.max(0, audio.currentTime + seconds));
  update();
}

export function seek(seconds: number) {
  audio.currentTime = seconds;
  update();
}

/** Steps through the playback speeds; the speed carries over to the next recording. */
export function cycleRate() {
  const rate = RATES[(RATES.indexOf(audio.playbackRate) + 1) % RATES.length];
  audio.playbackRate = audio.defaultPlaybackRate = rate;
  set({ rate });
}

/** The playhead now, more current than the state's time, which follows timeupdate events. */
export const position = () => audio.currentTime;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders the caller when `select(state)` changes; select must return a primitive, so the comparison is by value. */
export function usePlayer<T extends string | number | boolean | null>(select: (state: PlayerState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}
