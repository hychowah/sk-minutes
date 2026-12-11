// A meeting's documents drawn from its data: the speaker transcript, the highlights, and the overview of its summary
// and speakers.

import { type CSSProperties, memo, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import type { Highlight, Meeting, Turn } from '../api';
import { clock } from '../format';
import { Markdown } from '../markdown';
import * as model from '../model';
import * as player from '../player';
import { usePlayer } from '../player';
import { speakerColours, speakerTotals, turnAt } from '../turns';
import { CloseIcon, CopyIcon, PencilIcon, StarIcon } from './icons';

const speakerStyle = (value: string | undefined) => (value ? ({ '--c': value } as CSSProperties) : undefined);

// ---- Speaker transcript ----

/** One block per turn, only `only`'s when set, with the turn being played marked. While playing, the view follows
 * the marked turn only while the one played before it is in view, so it never pulls the reader back after they
 * scroll away, and a silence between turns does not stop it following. */
export function SpeakerTranscript({
  turns,
  only,
  scroller,
}: {
  turns: Turn[];
  only: string | null;
  scroller: RefObject<HTMLDivElement | null>;
}) {
  const colours = useMemo(() => speakerColours(turns), [turns]);
  const playing = usePlayer(state => turnAt(turns, state.time));
  const paused = usePlayer(state => state.paused);
  const lastPlayed = useRef(-1);

  useEffect(() => {
    if (playing < 0) return;
    const box = scroller.current;
    const row = (index: number) => box?.querySelector(`.turn[data-index="${index}"]`);
    const before = lastPlayed.current >= 0 ? row(lastPlayed.current) : null;
    const followed = before && box && inView(before, box);
    lastPlayed.current = playing;
    if (followed && !paused) row(playing)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [playing]);

  return turns.map((turn, index) =>
    only === null || turn.speaker === only ? (
      <TurnRow
        key={index}
        turn={turn}
        index={index}
        colour={colours.get(turn.speaker)!}
        playing={index === playing}
        filtered={only !== null}
      />
    ) : null,
  );
}

function inView(node: Element, box: Element): boolean {
  const rect = node.getBoundingClientRect();
  const bounds = box.getBoundingClientRect();
  return rect.bottom > bounds.top && rect.top < bounds.bottom;
}

/** A turn: its speaker shows only that speaker's turns (or all again while filtered), its time plays from there, its
 * star bookmarks it, and its copy button copies it. */
const TurnRow = memo(function TurnRow(props: {
  turn: Turn;
  index: number;
  colour: string;
  playing: boolean;
  filtered: boolean;
}) {
  const { turn, index, playing, filtered } = props;
  const { speaker, start, text, bookmark } = turn;
  return (
    <div className={playing ? 'turn playing' : 'turn'} data-index={index} style={speakerStyle(props.colour)}>
      <button
        className="who"
        type="button"
        title="Show only this speaker"
        onClick={() => model.showSpeaker(filtered ? null : speaker)}
      >
        {speaker}
      </button>
      <button className="when" type="button" aria-label={`Play from ${clock(start)}`} onClick={() => player.playFrom(start)}>
        {clock(start)}
      </button>
      <p>{text}</p>
      <button
        className="star"
        type="button"
        aria-label="Bookmark this line"
        aria-pressed={bookmark !== null}
        title="Bookmark"
        onClick={() => model.star(turn)}
      >
        <StarIcon />
      </button>
      <button
        className="copy"
        type="button"
        aria-label="Copy"
        title="Copy"
        onClick={() => model.copy(`${speaker} ${clock(start)}\n${text}`)}
      >
        <CopyIcon />
      </button>
    </div>
  );
});

// ---- Highlights ----

/** One row per bookmark: its time plays from there, then the speaker and line, a note box (Enter or leaving it saves)
 * and a remove button. Speakers take their colours from `turns`, as everywhere else. */
export function Highlights({ highlights, turns }: { highlights: Highlight[]; turns: Turn[] }) {
  const colours = useMemo(() => speakerColours(turns), [turns]);
  if (!highlights.length)
    return (
      <p className="note">
        Nothing bookmarked yet. Star a line in Speakers, or press the bookmark button in the player while listening.
      </p>
    );
  return highlights.map(highlight => (
    <HighlightRow key={highlight.key} highlight={highlight} colour={colours.get(highlight.speaker)} />
  ));
}

function HighlightRow({ highlight: { key, at, speaker, line, note }, colour: shade }: { highlight: Highlight; colour?: string }) {
  // The note box is the user's while it has the focus: it saves on leaving, when its text changed since it was entered.
  const entered = useRef(note);
  return (
    <div className="highlight" style={speakerStyle(shade)}>
      <button className="when" type="button" aria-label={`Play from ${clock(at)}`} onClick={() => player.playFrom(at)}>
        {clock(at)}
      </button>
      <span className="who">{speaker || 'Moment'}</span>
      {line && <p>{line}</p>}
      <input
        className="note-input"
        defaultValue={note}
        placeholder="Add a note"
        maxLength={200}
        aria-label={`Note for ${clock(at)}`}
        onFocus={event => {
          entered.current = event.currentTarget.value;
        }}
        onKeyDown={event => {
          if (event.key === 'Enter') event.currentTarget.blur();
        }}
        onBlur={event => {
          if (event.currentTarget.value !== entered.current) model.note(key, event.currentTarget.value);
        }}
      />
      <button
        className="remove"
        type="button"
        aria-label={`Remove the bookmark at ${clock(at)}`}
        title="Remove"
        onClick={() => model.unbookmark(key)}
      >
        <CloseIcon />
      </button>
    </div>
  );
}

// ---- Overview ----

/** The summary and each speaker's talk time, beside the document (a tab of its own on narrow screens); hidden while
 * the meeting has neither. */
export function Overview({ meeting }: { meeting: Meeting | null }) {
  const summary = meeting?.summary || null;
  const turns = meeting?.turns.length ? meeting.turns : null;
  const totals = useMemo(() => (turns ? speakerTotals(turns) : []), [turns]);
  return (
    <aside id="overview" className="scroll" aria-label="Overview" hidden={!summary && !turns}>
      <section id="summary-section" hidden={!summary}>
        <div className="label">Summary</div>
        <div id="summary">{summary && <Markdown text={summary} />}</div>
      </section>
      <section id="speakers-section" hidden={!turns}>
        <div className="label">Speakers</div>
        <ul id="speakers">
          {totals.map(total => (
            <Speaker key={total.speaker} {...total} />
          ))}
        </ul>
      </section>
    </aside>
  );
}

/** A speaker's row: their name shows only their turns, and the pencil renames them for this meeting. */
function Speaker({ speaker, colour: shade, seconds }: { speaker: string; colour: string; seconds: number }) {
  const [renaming, setRenaming] = useState(false);
  return (
    <li style={speakerStyle(shade)}>
      <span className="mark" />
      {renaming ? (
        <Rename speaker={speaker} done={() => setRenaming(false)} />
      ) : (
        <button className="who" type="button" title="Show only this speaker" onClick={() => model.showSpeaker(speaker)}>
          {speaker}
        </button>
      )}
      <span className="talk">{clock(seconds)}</span>
      <button
        className="rename"
        type="button"
        aria-label={`Rename ${speaker}`}
        title="Rename"
        onClick={() => setRenaming(true)}
      >
        <PencilIcon />
      </button>
    </li>
  );
}

/** The box that renames a speaker. Enter or leaving it saves, Escape cancels; a blank name restores the SPEAKER_xx
 * label. */
function Rename({ speaker, done }: { speaker: string; done: () => void }) {
  const finished = useRef(false); // Enter and Escape remove the box, which may also blur it.
  const finish = (to: string | null) => {
    if (finished.current) return;
    finished.current = true;
    done();
    if (to !== null && to.trim() !== speaker) model.rename(speaker, to.trim());
  };
  return (
    <input
      className="rename-input"
      defaultValue={speaker}
      maxLength={60}
      aria-label={`New name for ${speaker}`}
      autoFocus
      onFocus={event => event.currentTarget.select()}
      onKeyDown={event => {
        if (event.key === 'Enter') finish(event.currentTarget.value);
        else if (event.key === 'Escape') finish(null);
      }}
      onBlur={event => finish(event.currentTarget.value)}
    />
  );
}
