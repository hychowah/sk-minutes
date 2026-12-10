"""Turn one recording into transcript files inside its own meeting folder."""

from __future__ import annotations

import json
import re
import shutil
from bisect import bisect_right
from itertools import groupby
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from minutes.audio import SAMPLE_RATE, load_audio

if TYPE_CHECKING:
    from minutes.diarizer import Turn
    from minutes.transcriber import Clip, Word

# Punctuation marks end clauses, and belong to the word before them.
_PUNCTUATION = frozenset("，。？！；、,.?!;")
# Diarization places a change of speaker only to within a few hundred milliseconds, so inside a clause a change is
# trusted only when the new speaker says at least this many words; shorter runs go to the speaker around them.
MIN_RUN_WORDS = 3
# One speaker's words start a new block after a clause that ends in a pause at least this long.
PAUSE_SECONDS = 1.0
# pyannote hears the speech alone, its clips joined with this much silence, so that a change of speaker at a join has
# a pause to fall in.
SEAM_SECONDS = 0.5
TRANSCRIPT_FILE = "transcript.txt"
SPEAKER_TRANSCRIPT_FILE = "speaker_transcript.txt"
# Names given to the speakers of speaker_transcript.txt, {"SPEAKER_00": "Leo"}; see Meetings.name_speaker.
SPEAKER_NAMES_FILE = "speakers.json"
# Group 1 of SPEAKER_HEADER is the speaker of a speaker-transcript block; _SPEAKER_BLOCK reads a whole block. Both
# must agree with the header _speaker_transcript writes (its comment names the other readers).
SPEAKER_HEADER = re.compile(r"^\[(.+?) \| ", re.MULTILINE)
_SPEAKER_BLOCK = re.compile(r"\[(.+) \| (\d+):(\d\d):(\d\d) -> (\d+):(\d\d):(\d\d)\]\n(.*)", re.DOTALL)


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
    Only the speech is transcribed, once, in clips. The speaker transcript is that same text, with each word given to
    the speaker that diarization, run separately on the same clips, finds talking when the word was said.
    A recording that is already inside its meeting folder (<meetings_dir>/<stem>/<name>) is used where it is."""
    audio = load_audio(source)

    folder = meetings_dir / source.stem
    folder.mkdir(parents=True, exist_ok=True)
    if not (folder / source.name).exists():
        shutil.copy2(source, folder / source.name)

    if transcriber is None:
        from minutes.transcriber import QwenTranscriber

        transcriber = QwenTranscriber()
    clips = transcriber.transcribe(audio, language)
    words = [word for clip in clips for word in clip.words]
    (folder / TRANSCRIPT_FILE).write_text("".join(word.text for word in words).strip(), encoding="utf-8")
    (folder / "transcript.json").write_text(_clips_json(transcriber.model, clips), encoding="utf-8")

    if speakers:
        if diarizer is None:
            from minutes.diarizer import PyannoteDiarizer

            diarizer = PyannoteDiarizer()
        transcript = _speaker_transcript(words, _diarize_speech(diarizer, audio, [(c.start, c.end) for c in clips]))
        (folder / SPEAKER_TRANSCRIPT_FILE).write_text(transcript, encoding="utf-8")
        # pyannote numbers speakers differently each run, so old names would label the wrong people. Removing them
        # after the write means a name given meanwhile is lost rather than attached to the wrong speaker.
        (folder / SPEAKER_NAMES_FILE).unlink(missing_ok=True)

    return folder


def _clips_json(model: str, clips: list[Clip]) -> str:
    """{"model": ..., "clips": [{"start", "end", "language", "words": [[start, end, text], ...]}, ...]}, a clip a line."""
    lines = [
        json.dumps(
            {
                "start": round(clip.start, 3),
                "end": round(clip.end, 3),
                "language": clip.language,
                "words": [[round(word.start, 3), round(word.end, 3), word.text] for word in clip.words],
            },
            ensure_ascii=False,
        )
        for clip in clips
    ]
    return f'{{"model": {json.dumps(model)}, "clips": [\n' + ",\n".join(lines) + "\n]}\n"


def _diarize_speech(diarizer, audio: np.ndarray, spans: list[tuple[float, float]]) -> list[Turn]:
    """pyannote's turns over the speech alone: the spans, those that touch as one, joined with SEAM_SECONDS of
    silence. Its turns are moved back to recording time and cut where they cross a join."""
    regions: list[list[float]] = []
    for start, end in spans:
        if regions and start <= regions[-1][1]:
            regions[-1][1] = end
        else:
            regions.append([start, end])
    pieces: list[np.ndarray] = []
    places = []  # (start in the joined audio, start in the recording, length), in seconds
    at = 0.0
    for start, end in regions:
        piece = audio[round(start * SAMPLE_RATE) : round(end * SAMPLE_RATE)]
        places.append((at, start, len(piece) / SAMPLE_RATE))
        pieces += [piece, np.zeros(round(SEAM_SECONDS * SAMPLE_RATE), dtype=audio.dtype)]
        at += len(piece) / SAMPLE_RATE + SEAM_SECONDS
    if not pieces:
        return []
    starts = [joined for joined, _, _ in places]
    turns = []
    for turn in diarizer.diarize(np.concatenate(pieces)):
        for joined, recording, length in places[max(bisect_right(starts, turn.start) - 1, 0) :]:
            if joined >= turn.end:
                break
            start, end = max(turn.start, joined), min(turn.end, joined + length)
            if start < end:
                turns.append(turn._replace(start=recording + start - joined, end=recording + end - joined))
    return turns


def _speaker_transcript(words: list[Word], turns: list[Turn]) -> str:
    """Who said what: one block per run of one speaker's words, split where a clause ends in a pause."""
    if not turns:
        return ""
    blocks = []
    for speaker, run in groupby(zip(_speakers(words, sorted(turns)), words), key=lambda pair: pair[0]):
        block: list[Word] = []
        for _, word in run:
            if block and _punctuation(block[-1]) and word.start - block[-1].end >= PAUSE_SECONDS:
                blocks.append(_block(speaker, block))
                block = []
            block.append(word)
        blocks.append(_block(speaker, block))
    return "\n\n".join(block for block in blocks if block)


def _block(speaker: str, words: list[Word]) -> str:
    text = "".join(word.text for word in words).strip().lstrip("".join(_PUNCTUATION)).lstrip()
    # SPEAKER_HEADER and speaker_turns below parse this header.
    return f"[{speaker} | {timestamp(words[0].start)} -> {timestamp(words[-1].end)}]\n{text}" if text else ""


def _speakers(words: list[Word], turns: list[Turn]) -> list[str]:
    """The speaker of each word: the one whose turn covers the middle of the word. Where turns overlap, the previous
    word's speaker goes on if they are among them, otherwise the latest to start takes over. A word in no turn goes to
    the nearest one, and a punctuation mark to the word before it. turns must be sorted."""
    speakers: list[str] = []
    active: list[Turn] = []  # The turns covering the word, in start order.
    ended: Turn | None = None  # Of the turns over before the word, the one that ended last.
    upcoming = 0  # The first turn that starts after the word.
    for word in words:
        middle = (word.start + word.end) / 2
        while upcoming < len(turns) and turns[upcoming].start <= middle:
            active.append(turns[upcoming])
            upcoming += 1
        for turn in [turn for turn in active if turn.end <= middle]:
            active.remove(turn)
            if ended is None or turn.end > ended.end:
                ended = turn
        talking = [turn.speaker for turn in active]
        if speakers and (_punctuation(word) or speakers[-1] in talking):
            speakers.append(speakers[-1])
        elif talking:
            speakers.append(talking[-1])
        else:
            following = turns[upcoming] if upcoming < len(turns) else None
            if ended is None or (following and following.start - middle < middle - ended.end):
                speakers.append(following.speaker)
            else:
                speakers.append(ended.speaker)
    return _smooth(words, speakers)


def _smooth(words: list[Word], speakers: list[str]) -> list[str]:
    """Inside each clause, give a run of fewer than MIN_RUN_WORDS words to the speaker before it, or at the start of
    the clause to the speaker after it."""
    smoothed: list[str] = []
    start = 0
    for end, word in enumerate(words, 1):
        if _punctuation(word) or end == len(words):
            runs: list[list] = []  # [speaker, number of words]
            for speaker, run in groupby(speakers[start:end]):
                size = len(list(run))
                if runs and (size < MIN_RUN_WORDS or runs[-1][0] == speaker):
                    runs[-1][1] += size
                else:
                    runs.append([speaker, size])
            if len(runs) > 1 and runs[0][1] < MIN_RUN_WORDS:
                runs[1][1] += runs.pop(0)[1]
            smoothed += [speaker for speaker, size in runs for _ in range(size)]
            start = end
    return smoothed


def _punctuation(word: Word) -> bool:
    return word.text.strip() in _PUNCTUATION


def speaker_turns(text: str) -> list[tuple[str, int, int, str]]:
    """The blocks of a speaker transcript as (speaker, start, end, text), times in whole seconds, in file order."""
    turns = []
    for block in re.split(r"\n\n(?=\[)", text.strip()):
        if match := _SPEAKER_BLOCK.fullmatch(block):
            h1, m1, s1, h2, m2, s2 = (int(part) for part in match.group(2, 3, 4, 5, 6, 7))
            turns.append((match[1], h1 * 3600 + m1 * 60 + s1, h2 * 3600 + m2 * 60 + s2, match[8]))
    return turns


def timestamp(seconds: float) -> str:
    """HH:MM:SS, as the speaker transcript writes times."""
    whole = int(seconds)
    return f"{whole // 3600:02d}:{whole % 3600 // 60:02d}:{whole % 60:02d}"
