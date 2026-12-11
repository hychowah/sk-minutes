// The page: the sidebar beside the library, the upload view or a meeting, and the toast.

import { useState } from 'react';
import { date, LANGUAGES, size, STATUS } from '../format';
import * as model from '../model';
import type { State } from '../model';
import { PlusIcon, UploadIcon } from './icons';
import { Reader } from './Reader';

const RECENT = 6;

export function App() {
  const state = model.useModel();
  const { screen } = state;
  return (
    <>
      <Sidebar state={state} />
      <main>
        {screen.view === 'library' && <Library state={state} />}
        {screen.view === 'upload' && <Upload upload={state.upload} claude={state.claude} />}
        {screen.view === 'reader' && <Reader key={screen.name} screen={screen} meetings={state.meetings} />}
        {/* Always in the document, so screen readers announce what appears in it. */}
        <div id="toast" role="status" hidden={!state.toast}>
          {state.toast}
        </div>
      </main>
    </>
  );
}

function Sidebar({ state: { meetings, screen } }: { state: State }) {
  const openName = screen.view === 'reader' ? screen.name : null;
  return (
    <aside id="side">
      <div id="brand">Minutes</div>
      <button id="to-upload" className="primary" type="button" onClick={() => model.go('upload')}>
        <UploadIcon />
        Upload audio
      </button>
      <nav>
        <button id="to-library" type="button" aria-current={screen.view === 'library'} onClick={() => model.go('library')}>
          All meetings
        </button>
      </nav>
      <div>
        <div className="label">Recent</div>
        <ul id="recent" aria-label="Recent meetings">
          {(meetings || []).slice(0, RECENT).map(meeting => (
            <li key={meeting.name}>
              <button type="button" aria-current={meeting.name === openName} onClick={() => model.open(meeting.name)}>
                {meeting.name}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </aside>
  );
}

function Library({ state: { meetings, listError } }: { state: State }) {
  return (
    <section id="library" aria-label="Meetings">
      <header className="page-head">
        <div className="kicker">Library</div>
        <h1>Meetings</h1>
      </header>
      <div className="scroll">
        <div id="table-head" className="row label" aria-hidden="true">
          <span>Title</span>
          <span>Date</span>
          <span>Status</span>
        </div>
        <ul id="list">
          {(meetings || []).map(meeting => (
            <li key={meeting.name}>
              <button className="row" type="button" onClick={() => model.open(meeting.name)}>
                <span className="name">{meeting.name}</span>
                <span className="time">{date(meeting.modified)}</span>
                <span>
                  <span className={`tag ${meeting.status}`}>{STATUS[meeting.status] || meeting.status}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {(listError || meetings?.length === 0) && (
          <p id="empty" className="note">
            {listError || 'No meetings yet. Upload a recording to start.'}
          </p>
        )}
      </div>
      <button id="fab" className="primary" type="button" aria-label="Upload audio" onClick={() => model.go('upload')}>
        <PlusIcon />
      </button>
    </section>
  );
}

/** claude: whether the server can send a transcript to Claude; without it the Claude box is not offered. */
function Upload({ upload: { language, claude: ask, file }, claude }: { upload: State['upload']; claude: boolean }) {
  const [over, setOver] = useState(false);
  const busy = !!file && !file.error;
  const progress = file?.progress ?? 0;
  const pick = (picked: File | undefined) => {
    if (picked && !busy) model.upload(picked);
  };
  return (
    <section id="upload" aria-label="Upload a recording">
      <header className="page-head">
        <button className="link to-meetings" type="button" onClick={() => model.go('library')}>
          ← Meetings
        </button>
        <div className="kicker">New</div>
        <h1>Upload audio</h1>
      </header>
      <div className="scroll">
        <div id="drop-side">
          <label
            id="drop"
            className={[over && 'over', busy && 'busy'].filter(Boolean).join(' ')}
            onDragOver={() => setOver(true)}
            onDragLeave={() => setOver(false)}
            onDrop={event => {
              setOver(false);
              pick(event.dataTransfer.files[0]);
            }}
          >
            <input
              id="file"
              type="file"
              accept="audio/*,video/*"
              disabled={busy}
              onChange={event => {
                const picked = event.target.files?.[0];
                event.target.value = '';
                pick(picked);
              }}
            />
            <UploadIcon />
            <strong>Drop a recording here</strong>
            <span className="note">Any audio or video file · or click to browse</span>
          </label>
          {file && (
            <div id="queue">
              <div className="label">Uploading</div>
              <div id="queue-item">
                <div className="top">
                  <span id="queue-name">{file.name}</span>
                  <span id="queue-size" className="note">
                    {size(file.size)}
                  </span>
                </div>
                <div className="bar">
                  <div id="progress" style={{ width: `${(100 * progress).toFixed(1)}%` }} />
                </div>
                <div id="queue-stage" role="status" className={file.error ? 'error' : 'note'}>
                  {file.error ||
                    (file.progress === null ? 'Uploading…' : `Uploading ${Math.floor(100 * file.progress)}%`)}
                </div>
              </div>
            </div>
          )}
        </div>
        <div id="options">
          <div className="label">Options</div>
          <div>
            <div id="language-label" className="note field-label">
              Spoken language
            </div>
            <div id="languages" role="radiogroup" aria-labelledby="language-label">
              {LANGUAGES.map(([value, label]) => (
                <label key={value}>
                  <input
                    type="radio"
                    name="language"
                    value={value}
                    checked={value === language}
                    onChange={() => model.setLanguage(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </div>
          {claude && (
            <label id="claude">
              <input type="checkbox" checked={ask} onChange={event => model.setClaude(event.target.checked)} />
              <span>
                Correct and summarise with Claude
                <span className="note">Sends the transcript, not the recording, to Anthropic.</span>
              </span>
            </label>
          )}
        </div>
      </div>
    </section>
  );
}
