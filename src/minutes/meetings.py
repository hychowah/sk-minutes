"""The meetings folder as a collection: list meetings, read their documents, name their speakers, keep their
bookmarks, and add uploaded recordings."""

from __future__ import annotations

import json
import multiprocessing
import os
import queue
import re
import shutil
import tempfile
import threading
import traceback
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import BinaryIO

from minutes.pipeline import (
    SPEAKER_HEADER,
    SPEAKER_NAMES_FILE,
    SPEAKER_TRANSCRIPT_FILE,
    SUMMARY_FILE,
    TRANSCRIPT_FILE,
    speaker_turns,
    timestamp,
    transcribe_recording,
)
from minutes.transcriber import LANGUAGES

_FILES = {"transcript": TRANSCRIPT_FILE, "speaker_transcript": SPEAKER_TRANSCRIPT_FILE, "summary": SUMMARY_FILE}
# highlights is built from bookmarks.json; every meeting has it, empty until something is bookmarked.
DOCUMENTS = (*_FILES, "highlights")
_BOOKMARKS_FILE = "bookmarks.json"
_SUFFIX = re.compile(r"\.[A-Za-z0-9]{1,10}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_WRITTEN_SUFFIXES = {".txt", ".json", ".md"}
_SPACES = re.compile(r"\s+")
_NAME_LENGTH = 60
_NOTE_LENGTH = 200


class MeetingError(Exception):
    """A request the meetings folder cannot satisfy; the message is meant for the user."""


class Meetings:
    """The meetings folder (one folder per recording, see docs/usage.md). Lists and reads meetings and adds uploaded
    recordings. Uploads are transcribed, with speaker labels, one at a time, each in a fresh process that loads the
    speech and pyannote models and exits when the job ends. Keeping the models loaded would hold about 2 GB of RAM
    while idle (PyTorch and CUDA keep it even with the weights on the GPU), so each job pays the model loading instead.
    The transcriber, diarizer and editor are pickled into that process. Speaker labels need the Hugging Face login
    described in docs/setup.md. With an editor (minutes.claude), an upload that asks for Claude then has it correct
    the transcripts and write the summary; other uploads send nothing.
    Names passed to read(), meeting(), recording(), name_speaker(), bookmark(), note() and unbookmark() come from
    untrusted requests: _folder() looks them up among the folders, never joining them into a path.
    A bookmark is a second of the recording with a note: a moment, or a line of the speaker transcript (stored with
    its speaker id, because about one line in six starts in the same second as another). Its speaker and line are
    looked up when it is read, so speaker names carry over; after a new speaker transcript a line bookmark that no
    longer matches a line becomes a moment.
    The page's changes (speaker names, bookmarks) never change a folder's modified time, which dates the meeting.
    A meeting's recording is the file named <meeting name><suffix> in its folder, as add() and transcribe_recording
    store it.

    A meeting's status is queued, transcribing or failed while this process holds a job for it, otherwise ready when
    it has a transcript and untranscribed when it has none (an upload lost to a restart, or a folder made by hand)."""

    def __init__(self, root: Path, transcriber=None, diarizer=None, editor=None) -> None:
        if transcriber is None:
            from minutes.transcriber import QwenTranscriber

            transcriber = QwenTranscriber()
        if diarizer is None:
            from minutes.diarizer import PyannoteDiarizer

            diarizer = PyannoteDiarizer()
        self._root = root
        self._transcriber = transcriber
        self._diarizer = diarizer
        self._editor = editor
        self._lock = threading.Lock()
        # Serialises read-modify-write of the files the page changes in a meeting folder.
        self._write_lock = threading.Lock()
        self._jobs: dict[str, dict[str, str]] = {}
        self._queue: queue.Queue[tuple[str, Path, str, bool]] = queue.Queue()
        root.mkdir(parents=True, exist_ok=True)
        threading.Thread(target=self._work, name="transcribe", daemon=True).start()

    @property
    def claude(self) -> bool:
        """Whether an upload can ask for Claude: whether this server was given an editor."""
        return self._editor is not None

    def list(self) -> list[dict]:
        """Every meeting, newest first: {name, status, error?, documents, modified}. documents are what read() can
        return for it."""
        folders = sorted(self._folders(), key=lambda folder: folder.stat().st_mtime, reverse=True)
        with self._lock:
            jobs = {name: dict(job) for name, job in self._jobs.items()}
        meetings = []
        for folder in folders:
            documents = [document for document, file in _FILES.items() if (folder / file).is_file()] + ["highlights"]
            meeting = jobs.get(folder.name) or {"status": "ready" if "transcript" in documents else "untranscribed"}
            meeting.update(
                name=folder.name,
                documents=documents,
                modified=datetime.fromtimestamp(folder.stat().st_mtime).isoformat(timespec="minutes"),
            )
            meetings.append(meeting)
        return meetings

    def read(self, name: str, document: str) -> str:
        """A document's text. The speaker transcript shows the names given with name_speaker() in place of
        SPEAKER_xx. highlights has one block per bookmark: "HH:MM:SS · speaker", the line, and "Note: ..." (the speaker
        and line when the time falls in a turn, the note when there is one), or is empty."""
        if document not in DOCUMENTS:
            raise MeetingError(f"Unknown document {document!r}. Use one of: {', '.join(DOCUMENTS)}.")
        folder = self._folder(name)
        if document == "highlights":
            highlights = _highlights(folder, *_turns_and_names(folder))
            return "\n\n".join(_highlight_text(highlight) for highlight, _ in highlights)
        file = folder / _FILES[document]
        if not file.is_file():
            raise MeetingError(f"{name} has no {document.replace('_', ' ')} yet.")
        text = file.read_text(encoding="utf-8")
        if document == "speaker_transcript":
            names = _read_json(folder / SPEAKER_NAMES_FILE, {})
            text = SPEAKER_HEADER.sub(lambda match: f"[{names.get(match[1], match[1])} | ", text)
        return text

    def meeting(self, name: str) -> dict:
        """What the page shows of a meeting: {transcript, summary, turns, highlights}. transcript and summary are the
        files' text, or None. turns are the speaker transcript's lines in order as {speaker, start, end, text, bookmark}:
        speaker by the name given with name_speaker(), times in whole seconds, bookmark the key of that line's bookmark
        or None. highlights are the bookmarks in time order as {key, at, speaker, line, note}: key names the bookmark
        for note() and unbookmark(); speaker and line are those of the bookmarked line, or for a moment of the line
        running at that second (empty in a silence or without a speaker transcript)."""
        folder = self._folder(name)
        turns, names = _turns_and_names(folder)
        highlights = _highlights(folder, turns, names)
        bookmarks = {line: highlight["key"] for highlight, line in highlights if line is not None}
        texts = {
            document: file.read_text(encoding="utf-8") if (file := folder / _FILES[document]).is_file() else None
            for document in ("transcript", "summary")
        }
        shown = [
            {
                "speaker": names.get(id_, id_),
                "start": start,
                "end": end,
                "text": text,
                "bookmark": bookmarks.get(index),
            }
            for index, (id_, start, end, text) in enumerate(turns)
        ]
        return {**texts, "turns": shown, "highlights": [highlight for highlight, _ in highlights]}

    def bookmark(self, name: str, at: int, speaker: str = "") -> None:
        """Bookmark second `at` of the recording: the line that `speaker` (as shown) starts then, or without a speaker
        the moment. Bookmarking it again keeps the bookmark and its note."""
        folder = self._folder(name)
        with self._write_lock:
            id_ = ""
            if speaker:
                turns, names = _turns_and_names(folder)
                id_ = next((t[0] for t in turns if t[1] == at and names.get(t[0], t[0]) == speaker), None)
                if id_ is None:
                    raise MeetingError(f"{speaker} starts no line at {timestamp(at)} in {name}.")
            marks = _read_json(folder / _BOOKMARKS_FILE, [])
            if not any(mark["at"] == at and mark["speaker"] == id_ for mark in marks):
                marks = sorted([*marks, {"at": at, "speaker": id_, "note": ""}], key=lambda mark: mark["at"])
                _write_json(folder / _BOOKMARKS_FILE, marks)

    def note(self, name: str, key: str, note: str) -> None:
        """Set the note of the bookmark `key` (from meeting()); a blank note clears it."""
        folder = self._folder(name)
        with self._write_lock:
            marks = _read_json(folder / _BOOKMARKS_FILE, [])
            mark = next((mark for mark in marks if _key(mark) == key), None)
            if mark is None:
                raise MeetingError("That bookmark was removed.")
            mark["note"] = _one_line(note, _NOTE_LENGTH)
            _write_json(folder / _BOOKMARKS_FILE, marks)

    def unbookmark(self, name: str, key: str) -> None:
        """Remove the bookmark `key` (from meeting()), if it is still there."""
        folder = self._folder(name)
        with self._write_lock:
            marks = _read_json(folder / _BOOKMARKS_FILE, [])
            _write_json(folder / _BOOKMARKS_FILE, [mark for mark in marks if _key(mark) != key])

    def name_speaker(self, name: str, speaker: str, to: str) -> None:
        """Name the speaker shown as `speaker` in the meeting's speaker transcript. Every speaker shown under that
        label takes the name, so speakers given one name stay merged. A blank name restores the SPEAKER_xx label.
        speakers.json stores {id: name}; speaker_transcript.txt keeps the ids."""
        folder = self._folder(name)
        transcript = folder / SPEAKER_TRANSCRIPT_FILE
        to = _one_line(to, _NAME_LENGTH)
        with self._write_lock:
            if not transcript.is_file():
                raise MeetingError(f"{name} has no speaker transcript yet.")
            names = _read_json(folder / SPEAKER_NAMES_FILE, {})
            ids = set(SPEAKER_HEADER.findall(transcript.read_text(encoding="utf-8")))
            targets = [id_ for id_ in ids if names.get(id_, id_) == speaker]
            if not targets:
                raise MeetingError(f"No speaker {speaker!r} in {name}.")
            for id_ in targets:
                if to and to != id_:
                    names[id_] = to
                else:
                    names.pop(id_, None)
            _write_json(folder / SPEAKER_NAMES_FILE, names)

    def add(self, filename: str, body: BinaryIO, length: int, language: str, claude: bool = False) -> str:
        """Store an uploaded recording of `length` bytes as a new meeting and queue it for transcription, with Claude's
        corrections and summary when `claude`. Returns the meeting name: the file's name without its suffix, with -2,
        -3... when that name is taken."""
        if language not in LANGUAGES:
            raise MeetingError(f"Unknown language {language!r}. Use one of: {', '.join(LANGUAGES)}.")
        if claude and not self.claude:
            raise MeetingError("Claude is not set up on this computer, so it cannot correct this recording.")
        if length <= 0:
            raise MeetingError("The recording is empty.")
        stem, suffix = _name_parts(filename)

        # Stream into a hidden file first, so a meeting never appears without its whole recording,
        # and remove it on any failure (a dropped connection, a timeout) so nothing is left behind.
        handle, upload = tempfile.mkstemp(dir=self._root, prefix=".upload-")
        folder = None
        try:
            with open(handle, "wb") as file:
                remaining = length
                while remaining and (chunk := body.read(min(remaining, 1 << 20))):
                    file.write(chunk)
                    remaining -= len(chunk)
            if remaining:
                raise MeetingError("The upload was cut off. Try again.")
            name = stem
            for number in range(2, 10_000):
                try:
                    (self._root / name).mkdir()
                    folder = self._root / name
                    break
                except FileExistsError:
                    name = f"{stem}-{number}"
            # The stored file's stem is the folder name, so transcribe_recording uses it in place instead of copying it.
            recording = self._root / name / f"{name}{suffix}"
            shutil.move(upload, recording)
        except BaseException:
            Path(upload).unlink(missing_ok=True)
            if folder is not None and not any(folder.iterdir()):
                folder.rmdir()
            raise
        with self._lock:
            self._jobs[name] = {"status": "queued"}
        self._queue.put((name, recording, language, claude))
        return name

    def recording(self, name: str) -> Path:
        """The meeting's recording. Files Minutes writes (.txt, .json, .md) never count, so a meeting named
        'transcript' still finds transcript.m4a."""
        folder = self._folder(name)
        for file in sorted(folder.iterdir()):
            if file.stem == folder.name and file.suffix not in _WRITTEN_SUFFIXES and file.is_file():
                return file
        raise MeetingError(f"{name} has no recording.")

    def _folder(self, name: str) -> Path:
        folder = next((folder for folder in self._folders() if folder.name == name), None)
        if folder is None:
            raise MeetingError(f"No meeting named {name!r}.")
        return folder

    def _folders(self) -> list[Path]:
        return [path for path in self._root.iterdir() if path.is_dir() and not path.name.startswith(".")]

    def _work(self) -> None:
        while True:
            name, recording, language, claude = self._queue.get()
            with self._lock:
                self._jobs[name] = {"status": "transcribing"}
            try:
                # spawn, not fork: this process runs server threads, and the job must start without their state.
                with ProcessPoolExecutor(max_workers=1, mp_context=multiprocessing.get_context("spawn")) as job:
                    job.submit(
                        transcribe_recording,
                        recording,
                        self._root,
                        language=language,
                        speakers=True,
                        transcriber=self._transcriber,
                        diarizer=self._diarizer,
                        editor=self._editor if claude else None,
                    ).result()
            except Exception as exc:  # noqa: BLE001 - one bad recording must not stop the queue
                traceback.print_exc()
                with self._lock:
                    self._jobs[name] = {"status": "failed", "error": str(exc) or type(exc).__name__}
            else:
                with self._lock:
                    del self._jobs[name]


def _highlights(
    folder: Path, turns: list[tuple[str, int, int, str]], names: dict[str, str]
) -> list[tuple[dict, int | None]]:
    """The bookmarks as meeting() describes them, each with the index in `turns` of the line it bookmarks, given the
    folder's turns and names from _turns_and_names(). That is the line its speaker starts at its second, or None: for a
    moment (stored with no speaker), or a line that is gone."""
    highlights = []
    for mark in _read_json(folder / _BOOKMARKS_FILE, []):
        at = mark["at"]
        line = next((i for i, t in enumerate(turns) if t[1] == at and t[0] == mark["speaker"]), None)
        turn = None if line is None else turns[line]
        if turn is None:
            # The latest started line still running, as turnAt() in web/src/turns.ts marks the line being played.
            # Written end times are cut to the second, so a line runs until a second past its end.
            for candidate in turns:
                if candidate[1] <= at < candidate[2] + 1 and (turn is None or candidate[1] >= turn[1]):
                    turn = candidate
        speaker, text = (names.get(turn[0], turn[0]), turn[3]) if turn else ("", "")
        highlight = {"key": _key(mark), "at": at, "speaker": speaker, "line": text, "note": mark["note"]}
        highlights.append((highlight, line))
    return highlights


def _turns_and_names(folder: Path) -> tuple[list[tuple[str, int, int, str]], dict[str, str]]:
    """The speaker transcript's turns, with ids, and the names given to those ids."""
    transcript = folder / SPEAKER_TRANSCRIPT_FILE
    turns = speaker_turns(transcript.read_text(encoding="utf-8")) if transcript.is_file() else []
    return turns, _read_json(folder / SPEAKER_NAMES_FILE, {})


def _key(mark: dict) -> str:
    return f"{mark['at']}/{mark['speaker']}"


def _highlight_text(highlight: dict) -> str:
    lines = [timestamp(highlight["at"]) + (f" · {highlight['speaker']}" if highlight["speaker"] else "")]
    if highlight["line"]:
        lines.append(highlight["line"])
    if highlight["note"]:
        lines.append(f"Note: {highlight['note']}")
    return "\n".join(lines)


def _one_line(text: str, limit: int) -> str:
    """`text` as one trimmed line of at most `limit` characters: a line break would break the files readers parse."""
    return _SPACES.sub(" ", _CONTROL.sub(" ", text)).strip()[:limit].strip()


def _read_json(path: Path, empty):
    """A JSON file Minutes wrote (speakers.json, bookmarks.json), so read without checks; `empty` when missing."""
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return empty


def _write_json(path: Path, data) -> None:
    """Replace `path` with `data` as JSON in one step, so a reader never sees half a file, and keep the folder's
    times: its modified time dates the meeting in the list."""
    times = path.parent.stat()
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        with open(handle, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, indent=2)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    finally:
        os.utime(path.parent, ns=(times.st_atime_ns, times.st_mtime_ns))


def _name_parts(filename: str) -> tuple[str, str]:
    """Split an upload's file name into a safe meeting name and a file suffix (.audio when it has none)."""
    base = PurePosixPath(filename.replace("\\", "/")).name
    suffix = PurePosixPath(base).suffix
    if _SUFFIX.fullmatch(suffix):
        base = base[: -len(suffix)]
    else:
        suffix = ".audio"
    # At most 200 bytes, so the folder and file names stay within the usual 255-byte limit.
    stem = _CONTROL.sub("_", base).lstrip(". ").encode()[:200].decode(errors="ignore").rstrip()
    return stem or "recording", suffix
