import { expect, test } from 'bun:test';
import type { Turn } from './api';
import { speakerColours, speakerTotals, turnAt } from './turns';

const turn = (speaker: string, start: number, end: number): Turn => ({ speaker, start, end, text: '', bookmark: null });

test('the turn under the playhead is the latest started one still running, a second past its written end', () => {
  const turns = [turn('A', 0, 10), turn('B', 5, 6), turn('A', 20, 30)];
  expect([0, 5, 6.9, 7, 15, 20, 31.5].map(seconds => turnAt(turns, seconds))).toEqual([0, 1, 1, 0, -1, 2, -1]);
});

test('speakers keep one colour each in order of appearance, and their talk time adds up', () => {
  const turns = ['A', 'B', 'A', 'C', 'D', 'E'].map((speaker, index) => turn(speaker, index * 10, index * 10 + 4));
  expect([...speakerColours(turns).values()]).toEqual([1, 2, 3, 4, 1].map(n => `var(--spk-${n})`));
  expect(speakerTotals(turns).slice(0, 2)).toEqual([
    { speaker: 'A', colour: 'var(--spk-1)', seconds: 8 },
    { speaker: 'B', colour: 'var(--spk-2)', seconds: 4 },
  ]);
});
