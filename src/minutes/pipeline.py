"""Turn one recording into transcript files inside its own meeting folder."""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

import numpy as np

from minutes.audio import SAMPLE_RATE, load_audio

# Same-speaker turns separated by a shorter pause are transcribed as one block.
MERGE_GAP_SECONDS = 0.35
# Shorter clips transcribe badly and have crashed SenseVoice, so they are widened to this length.
MIN_CLIP_SECONDS = 1.0
TRANSCRIPT_FILE = "transcript.txt"
SPEAKER_TRANSCRIPT_FILE = "speaker_transcript.txt"
# Names given to the speakers of speaker_transcript.txt, {"SPEAKER_00": "Leo"}; see Meetings.name_speaker.
SPEAKER_NAMES_FILE = "speakers.json"
# Group 1 is the speaker of a speaker-transcript block. It must agree with the header _speaker_transcript writes.
SPEAKER_HEADER = re.compile(r"^\[(.+?) \| ", re.MULTILINE)


def transcribe_recording(
    source: Path,
    meetings_dir: Path,
    *,
    language: str = "auto",
    speakers: bool = False,
    transcriber=None,
    diarizer=None,
) -> Path:
    """Write <meetings_dir>/<source name>/ with a copy of the recording, transcript.txt, transcript.json
    and, with speakers=True, speaker_transcript.txt. Other files in the folder, such as summary.md, are kept, except
    that a new speaker transcript drops the names given to the old one's speakers.
    A recording that is already inside its meeting folder (<meetings_dir>/<stem>/<name>) is used where it is."""
    audio = load_audio(source)

    folder = meetings_dir / source.stem
    folder.mkdir(parents=True, exist_ok=True)
    if not (folder / source.name).exists():
        shutil.copy2(source, folder / source.name)

    if transcriber is None:
        from minutes.transcriber import SenseVoiceTranscriber

        transcriber = SenseVoiceTranscriber()
    text, raw = transcriber.transcribe(audio, language)
    (folder / TRANSCRIPT_FILE).write_text(text, encoding="utf-8")
    (folder / "transcript.json").write_text(json.dumps(raw, ensure_ascii=False, indent=2), encoding="utf-8")

    if speakers:
        if diarizer is None:
            from minutes.diarizer import PyannoteDiarizer

            diarizer = PyannoteDiarizer()
        transcript = _speaker_transcript(audio, diarizer.diarize(audio), transcriber, language)
        (folder / SPEAKER_TRANSCRIPT_FILE).write_text(transcript, encoding="utf-8")
        # pyannote numbers speakers differently each run, so old names would label the wrong people. Removing them
        # after the write means a name given meanwhile is lost rather than attached to the wrong speaker.
        (folder / SPEAKER_NAMES_FILE).unlink(missing_ok=True)

    return folder


def _speaker_transcript(audio: np.ndarray, turns, transcriber, language: str) -> str:
    total_seconds = len(audio) / SAMPLE_RATE
    blocks = []
    for turn in _merge_turns(turns):
        start, end = _clip_bounds(turn.start, turn.end, total_seconds)
        text, _ = transcriber.transcribe(audio[int(start * SAMPLE_RATE) : int(end * SAMPLE_RATE)], language)
        if text.strip():
            # SPEAKER_HEADER above and parseTurns in page.js parse this header.
            blocks.append(f"[{turn.speaker} | {_timestamp(turn.start)} -> {_timestamp(turn.end)}]\n{text.strip()}")
    return "\n\n".join(blocks)


def _merge_turns(turns):
    merged = []
    for turn in sorted(turns):
        if merged and merged[-1].speaker == turn.speaker and turn.start - merged[-1].end <= MERGE_GAP_SECONDS:
            merged[-1] = merged[-1]._replace(end=max(merged[-1].end, turn.end))
        elif turn.end > turn.start:
            merged.append(turn)
    return merged


def _clip_bounds(start: float, end: float, total_seconds: float) -> tuple[float, float]:
    if end - start >= MIN_CLIP_SECONDS:
        return start, end
    start = max(0.0, min((start + end - MIN_CLIP_SECONDS) / 2, total_seconds - MIN_CLIP_SECONDS))
    return start, min(total_seconds, start + MIN_CLIP_SECONDS)


def _timestamp(seconds: float) -> str:
    whole = int(seconds)
    return f"{whole // 3600:02d}:{whole % 3600 // 60:02d}:{whole % 60:02d}"
