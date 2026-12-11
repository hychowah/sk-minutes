// A meeting: its header with the player and tabs, the shown document with its tools, and the overview beside it.

import { type CSSProperties, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DocumentName, MeetingEntry, Turn } from '../api';
import { clock, date, STATUS, TABS } from '../format';
import * as model from '../model';
import * as player from '../player';
import { usePlayer } from '../player';
import { timeline } from '../turns';
import { Highlights, Overview, SpeakerTranscript } from './Documents';
import { BackIcon, BookmarkIcon, DownloadIcon, FindIcon, ForwardIcon, PlayGlyph } from './icons';

export function Reader({ screen, meetings }: { screen: model.Reader; meetings: MeetingEntry[] | null }) {
  const { name, document, overview, only, meeting, error } = screen;
  const entry = meetings?.find(m => m.name === name);
  const documents = entry?.documents || [];
  const failed = usePlayer(state => state.failed);
  const scroller = useRef<HTMLDivElement>(null);
  const note = statusNote(entry);
  const filtering = document === 'speaker_transcript' && only !== null && !!meeting?.turns.length;
  return (
    <section
      id="reader"
      aria-label="Meeting"
      data-pane={overview ? 'overview' : 'document'}
      data-audio={failed ? 'none' : 'ready'}
    >
      <header className="page-head">
        <button id="back" className="link to-meetings" type="button" onClick={() => model.go('library')}>
          ← Meetings
        </button>
        <h2 id="name">{name}</h2>
        <div id="meta">{entry && `${date(entry.modified)} · ${STATUS[entry.status] || entry.status}`}</div>
        <Player turns={meeting?.turns || []} />
        <p id="no-audio" className="note">
          No playable recording
        </p>
        <div id="tabs" role="tablist">
          {documents
            .filter(tab => tab in TABS)
            .map(tab => (
              <button key={tab} type="button" role="tab" aria-selected={tab === document} onClick={() => model.open(name, tab)}>
                {TABS[tab]}
              </button>
            ))}
          {documents.some(tab => tab === 'summary' || tab === 'speaker_transcript') && (
            <button className="overview-tab" type="button" role="tab" aria-selected={overview} onClick={model.showOverview}>
              Overview
            </button>
          )}
        </div>
      </header>
      <div id="reader-body">
        <div id="reader-scroll" className="scroll" ref={scroller}>
          {document && <Tools shown={document} only={only} filtering={filtering} scroller={scroller} />}
          {note && (!document || document === 'transcript') && (
            <p id="status" className={entry?.status === 'failed' ? 'error' : 'note'}>
              {note}
            </p>
          )}
          <div id="text">
            <ShownDocument screen={screen} scroller={scroller} />
          </div>
        </div>
        <Overview meeting={meeting} />
      </div>
    </section>
  );
}

function statusNote(entry: MeetingEntry | undefined): string {
  if (!entry) return '';
  if (entry.status === 'failed') return `Failed: ${entry.error || 'unknown error'}`;
  if (entry.status === 'queued') return 'Waiting to be transcribed…';
  if (entry.status === 'transcribing') return 'Transcribing… this page updates when it is done.';
  return entry.documents.includes('transcript') ? '' : 'This meeting has no transcript.';
}

function ShownDocument({ screen, scroller }: { screen: model.Reader; scroller: RefObject<HTMLDivElement | null> }) {
  const { document, meeting, error, only } = screen;
  if (!document) return null;
  if (error) return <p className="error">{error}</p>;
  if (!meeting) return <p className="note">Loading…</p>;
  if (document === 'speaker_transcript')
    return <SpeakerTranscript turns={meeting.turns} only={only} scroller={scroller} />;
  if (document === 'highlights') return <Highlights highlights={meeting.highlights} turns={meeting.turns} />;
  return <pre>{meeting.transcript}</pre>;
}

// ---- Player ----

function Player({ turns }: { turns: Turn[] }) {
  const time = usePlayer(state => state.time);
  const duration = usePlayer(state => state.duration);
  const paused = usePlayer(state => state.paused);
  const rate = usePlayer(state => state.rate);
  const spans = useMemo(() => timeline(turns, duration), [turns, duration]);
  const track = (className: string) => (
    <div className={className}>
      {spans.map(([left, width, colour], index) => (
        <span key={index} style={{ left: `${100 * left}%`, width: `${100 * width}%`, background: colour }} />
      ))}
    </div>
  );
  return (
    <div id="player">
      <button id="play" className="primary" type="button" aria-label={paused ? 'Play' : 'Pause'} onClick={player.toggle}>
        <PlayGlyph playing={!paused} />
      </button>
      <button
        id="back15"
        className="skip"
        type="button"
        aria-label="Back 15 seconds"
        title="Back 15 s"
        onClick={() => player.skip(-15)}
      >
        <BackIcon />
      </button>
      <button
        id="forward15"
        className="skip"
        type="button"
        aria-label="Forward 15 seconds"
        title="Forward 15 s"
        onClick={() => player.skip(15)}
      >
        <ForwardIcon />
      </button>
      <div id="seek" style={{ '--p': `${duration ? (100 * time) / duration : 0}%` } as CSSProperties}>
        {track('track')}
        {track('track played')}
        <input
          id="seek-input"
          type="range"
          min="0"
          max={duration}
          step="any"
          value={time}
          aria-label="Position"
          onChange={event => player.seek(Number(event.target.value))}
        />
      </div>
      <span id="clock">{`${clock(time)} / ${duration ? clock(duration) : '--:--'}`}</span>
      <button id="rate" type="button" aria-label="Playback speed" onClick={player.cycleRate}>
        {rate}×
      </button>
      <button
        id="mark"
        className="skip"
        type="button"
        aria-label="Bookmark this moment"
        title="Bookmark this moment"
        onClick={model.bookmarkMoment}
      >
        <BookmarkIcon />
      </button>
    </div>
  );
}

// ---- Tools: find, the speaker filter, download ----

function Tools({
  shown,
  only,
  filtering,
  scroller,
}: {
  shown: DocumentName;
  only: string | null;
  /** Whether the shown speaker transcript is filtered to `only`. */
  filtering: boolean;
  scroller: RefObject<HTMLDivElement | null>;
}) {
  const [query, setQuery] = useState('');
  const find = useFind(scroller, query);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => setMenu(false), [shown]);
  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(false);
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);
  const save = (format: 'txt' | 'md') => {
    setMenu(false);
    model.download(format);
  };
  return (
    <div id="tools">
      <label id="find">
        <FindIcon />
        <input
          id="find-input"
          type="search"
          placeholder="Find"
          aria-label="Find in this document"
          autoComplete="off"
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || !find.count) return;
            event.preventDefault();
            find.step(event.shiftKey ? -1 : 1);
          }}
        />
        <span id="find-count" role="status">
          {!query ? '' : find.index >= 0 ? `${find.index + 1} of ${find.count}` : 'No matches'}
        </span>
      </label>
      <button id="only" type="button" aria-label="Show all speakers" hidden={!filtering} onClick={() => model.showSpeaker(null)}>
        Only {only}
      </button>
      <details id="download" ref={menuRef} open={menu} onToggle={event => setMenu(event.currentTarget.open)}>
        <summary aria-label="Download">
          <DownloadIcon />
          <span>Download</span>
        </summary>
        <div className="menu">
          <button type="button" onClick={() => save('txt')}>
            Text <span className="note">.txt</span>
          </button>
          <button type="button" onClick={() => save('md')}>
            Markdown <span className="note">.md</span>
          </button>
        </div>
      </details>
    </div>
  );
}

/** Marks every match of `query` in the shown document (#text inside `scroller`): case-insensitive, skipping the time
 * and speaker buttons. Matches are CSS highlights, so the document is untouched. A new query scrolls to its first
 * match; when the document's text changes (another document, the speaker filter, a reload), it finds again in place.
 * step() moves to the next or previous match and scrolls to it. */
function useFind(scroller: RefObject<HTMLDivElement | null>, query: string) {
  const matches = useRef<Range[]>([]);
  const wanted = useRef(query);
  const [found, setFound] = useState({ count: 0, index: -1 });

  // show() and search() read only refs and setFound, so the observer below can keep the first render's search().
  const show = (index: number, jump: boolean) => {
    const match = matches.current[index];
    CSS.highlights?.set('find-current', new Highlight(...(match ? [match] : [])));
    setFound({ count: matches.current.length, index });
    const box = scroller.current;
    if (match && jump && box) {
      const top = match.getBoundingClientRect().top - box.getBoundingClientRect().top;
      box.scrollBy({ top: top - box.clientHeight / 3, behavior: 'smooth' });
    }
  };

  const search = (jump: boolean) => {
    matches.current = [];
    const text = scroller.current?.querySelector('#text');
    const query = wanted.current.toLowerCase();
    if (query && text) {
      const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
      for (let node: Node | null; (node = walker.nextNode()); ) {
        if (node.parentElement?.closest('button')) continue;
        const value = node.nodeValue!.toLowerCase();
        for (let at = value.indexOf(query); at >= 0; at = value.indexOf(query, at + query.length)) {
          const range = new Range();
          range.setStart(node, at);
          range.setEnd(node, at + query.length);
          matches.current.push(range);
        }
      }
    }
    CSS.highlights?.set('find', new Highlight(...matches.current));
    show(matches.current.length ? 0 : -1, jump);
  };

  useLayoutEffect(() => {
    wanted.current = query;
    search(true);
  }, [query]);

  useEffect(() => {
    const observer = new MutationObserver(() => search(false));
    observer.observe(scroller.current!.querySelector('#text')!, { childList: true, characterData: true, subtree: true });
    return () => {
      observer.disconnect();
      CSS.highlights?.delete('find');
      CSS.highlights?.delete('find-current');
    };
  }, []);

  const step = (by: number) => show((found.index + by + found.count) % found.count, true);
  return { ...found, step };
}
