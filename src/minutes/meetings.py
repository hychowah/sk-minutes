"""The meetings folder as a collection: list meetings, read their documents, name their speakers, and add uploaded
recordings."""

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
    TRANSCRIPT_FILE,
    transcribe_recording,
)
from minutes.transcriber import LANGUAGES

DOCUMENTS = {"transcript": TRANSCRIPT_FILE, "speaker_transcript": SPEAKER_TRANSCRIPT_FILE, "summary": "summary.md"}
_SUFFIX = re.compile(r"\.[A-Za-z0-9]{1,10}")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_WRITTEN_SUFFIXES = {".txt", ".json", ".md"}
_SPACES = re.compile(r"\s+")
_NAME_LENGTH = 60


class MeetingError(Exception):
    """A request the meetings folder cannot satisfy; the message is meant for the user."""


class Meetings:
    """The meetings folder (one folder per recording, see README). Lists and reads meetings and adds uploaded
    recordings. Uploads are transcribed, with speaker labels, one at a time, each in a fresh process that loads the
    SenseVoice and pyannote models and exits when the job ends. Keeping the models loaded would hold about 2 GB of RAM
    while idle (PyTorch and CUDA keep it even with the weights on the GPU), so each job pays the model loading instead.
    The transcriber and diarizer are pickled into that process. Speaker labels need the Hugging Face login described
    in the README.
    Names passed to read(), recording() and name_speaker() come from untrusted requests: _folder() looks them up among
    the folders, never joining them into a path.
    A meeting's recording is the file named <meeting name><suffix> in its folder, as add() and transcribe_recording
    store it.

    A meeting's status is queued, transcribing or failed while this process holds a job for it, otherwise ready when
    it has a transcript and untranscribed when it has none (an upload lost to a restart, or a folder made by hand)."""

    def __init__(self, root: Path, transcriber=None, diarizer=None) -> None:
        if transcriber is None:
            from minutes.transcriber import SenseVoiceTranscriber

            transcriber = SenseVoiceTranscriber()
        if diarizer is None:
            from minutes.diarizer import PyannoteDiarizer

            diarizer = PyannoteDiarizer()
        self._root = root
        self._transcriber = transcriber
        self._diarizer = diarizer
        self._lock = threading.Lock()
        # Serialises read-modify-write of the files the page changes in a meeting folder.
        self._write_lock = threading.Lock()
        self._jobs: dict[str, dict[str, str]] = {}
        self._queue: queue.Queue[tuple[str, Path, str]] = queue.Queue()
        root.mkdir(parents=True, exist_ok=True)
        threading.Thread(target=self._work, name="transcribe", daemon=True).start()

    def list(self) -> list[dict]:
        """Every meeting, newest first: {name, status, error?, documents, modified}."""
        folders = sorted(self._folders(), key=lambda folder: folder.stat().st_mtime, reverse=True)
        with self._lock:
            jobs = {name: dict(job) for name, job in self._jobs.items()}
        meetings = []
        for folder in folders:
            documents = [document for document, file in DOCUMENTS.items() if (folder / file).is_file()]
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
        SPEAKER_xx."""
        if document not in DOCUMENTS:
            raise MeetingError(f"Unknown document {document!r}. Use one of: {', '.join(DOCUMENTS)}.")
        folder = self._folder(name)
        file = folder / DOCUMENTS[document]
        if not file.is_file():
            raise MeetingError(f"{name} has no {document.replace('_', ' ')} yet.")
        text = file.read_text(encoding="utf-8")
        if document == "speaker_transcript":
            names = _speaker_names(folder)
            text = SPEAKER_HEADER.sub(lambda match: f"[{names.get(match[1], match[1])} | ", text)
        return text

    def name_speaker(self, name: str, speaker: str, to: str) -> None:
        """Name the speaker shown as `speaker` in the meeting's speaker transcript. Every speaker shown under that
        label takes the name, so speakers given one name stay merged. A blank name restores the SPEAKER_xx label.
        speakers.json stores {id: name}; speaker_transcript.txt keeps the ids."""
        folder = self._folder(name)
        transcript = folder / SPEAKER_TRANSCRIPT_FILE
        # A line break in a name would break the block headers that readers parse.
        to = _SPACES.sub(" ", _CONTROL.sub(" ", to)).strip()[:_NAME_LENGTH].strip()
        with self._write_lock:
            if not transcript.is_file():
                raise MeetingError(f"{name} has no speaker transcript yet.")
            names = _speaker_names(folder)
            ids = set(SPEAKER_HEADER.findall(transcript.read_text(encoding="utf-8")))
            targets = [id_ for id_ in ids if names.get(id_, id_) == speaker]
            if not targets:
                raise MeetingError(f"No speaker {speaker!r} in {name}.")
            for id_ in targets:
                if to and to != id_:
                    names[id_] = to
                else:
                    names.pop(id_, None)
            # The folder's modified time dates the meeting in the list, so naming a speaker must not change it.
            times = folder.stat()
            _write_json(folder / SPEAKER_NAMES_FILE, names)
            os.utime(folder, ns=(times.st_atime_ns, times.st_mtime_ns))

    def add(self, filename: str, body: BinaryIO, length: int, language: str) -> str:
        """Store an uploaded recording of `length` bytes as a new meeting and queue it for transcription.
        Returns the meeting name: the file's name without its suffix, with -2, -3... when that name is taken."""
        if language not in LANGUAGES:
            raise MeetingError(f"Unknown language {language!r}. Use one of: {', '.join(LANGUAGES)}.")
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
        self._queue.put((name, recording, language))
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
            name, recording, language = self._queue.get()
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
                    ).result()
            except Exception as exc:  # noqa: BLE001 - one bad recording must not stop the queue
                traceback.print_exc()
                with self._lock:
                    self._jobs[name] = {"status": "failed", "error": str(exc) or type(exc).__name__}
            else:
                with self._lock:
                    del self._jobs[name]


def _speaker_names(folder: Path) -> dict[str, str]:
    """{id: name} from speakers.json. Only Minutes writes it, so it is read without checks."""
    try:
        return json.loads((folder / SPEAKER_NAMES_FILE).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}


def _write_json(path: Path, data) -> None:
    """Replace `path` with `data` as JSON in one step, so a reader never sees half a file."""
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}-")
    try:
        with open(handle, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, indent=2)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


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
