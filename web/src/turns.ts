// Rules over a meeting's speaker turns, shared by the speaker transcript, the overview, the player and downloads.

import type { Turn } from './api';
import { clock } from './format';

/** Each speaker's colour, a --spk-N variable, given in order of first appearance and reused after four. */
export function speakerColours(turns: Turn[]): Map<string, string> {
  const colours = new Map<string, string>();
  for (const { speaker } of turns)
    if (!colours.has(speaker)) colours.set(speaker, `var(--spk-${(colours.size % 4) + 1})`);
  return colours;
}

/** Each speaker once, in order of appearance, with their colour and the seconds of their turns added up. */
export function speakerTotals(turns: Turn[]): { speaker: string; colour: string; seconds: number }[] {
  const colours = speakerColours(turns);
  const totals = new Map<string, number>();
  for (const { speaker, start, end } of turns) totals.set(speaker, (totals.get(speaker) || 0) + end - start);
  return [...totals].map(([speaker, seconds]) => ({ speaker, colour: colours.get(speaker)!, seconds }));
}

/** The index of the turn under the playhead, or -1: the latest started turn still running, since turns of different
 * speakers overlap. Written end times are cut to the second, so a turn runs until a second past its end; _highlights
 * in meetings.py finds the line running at a bookmarked moment by the same rule. */
export function turnAt(turns: Turn[], seconds: number): number {
  let current = -1;
  for (let index = 0; index < turns.length && turns[index].start <= seconds; index++)
    if (seconds < turns[index].end + 1) current = index;
  return current;
}

/** The seek bar's segments as [left, width, colour], left and width as fractions of the recording: one per turn in
 * its speaker's colour (at least a second wide, to stay visible), or one plain segment without turns or a duration. */
export function timeline(turns: Turn[], duration: number): [number, number, string][] {
  if (!turns.length || !(duration > 0)) return [[0, 1, 'var(--muted)']];
  const colours = speakerColours(turns);
  return turns.map(({ speaker, start, end }) => [
    start / duration,
    (Math.max(end, start + 1) - start) / duration,
    colours.get(speaker)!,
  ]);
}

/** The speaker transcript as Markdown: each speaker and time in bold above their turn. */
export function markdownOf(turns: Turn[]): string {
  return turns.map(turn => `**${turn.speaker}** · ${clock(turn.start)}\n\n${turn.text}\n`).join('\n');
}
