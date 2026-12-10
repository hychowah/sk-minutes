"""Turn one recording into transcript files inside its own meeting folder."""

from __future__ import annotations

import json
import re
import shutil
import sys
from bisect import bisect_right
from itertools import groupby
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from minutes.audio import SAMPLE_RATE, load_audio

if TYPE_CHECKING:
    from minutes.claude import Edit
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
SUMMARY_FILE = "summary.md"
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
    editor=None,
) -> Path:
    """Write <meetings_dir>/<source name>/ with a copy of the recording, transcript.txt, transcript.json
    and, with speakers=True, speaker_transcript.txt. Other files in the folder are kept, except that a new speaker
    transcript drops the names given to the old one's speakers.
    Only the speech is transcribed, once, in clips. The speaker transcript is that same text, with each word given to
    the speaker that diarization, run separately on the same clips, finds talking when the word was said.
    The last step, with an editor (minutes.claude), corrects both transcripts and writes summary.md over any old one;
    transcript.json keeps the words as recognised. When the editor fails, the transcripts stay as recognised.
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
    (folder / TRANSCRIPT_FILE).write_text(_plain(words), encoding="utf-8")
    (folder / "transcript.json").write_text(_clips_json(transcriber.model, clips), encoding="utf-8")

    who = None  # The speaker of each word.
    if speakers:
        if diarizer is None:
            from minutes.diarizer import PyannoteDiarizer

            diarizer = PyannoteDiarizer()
        turns = _diarize_speech(diarizer, audio, [(c.start, c.end) for c in clips])
        who = _speakers(words, sorted(turns)) if turns else None
        (folder / SPEAKER_TRANSCRIPT_FILE).write_text(_speaker_transcript(words, who), encoding="utf-8")
        # pyannote numbers speakers differently each run, so old names would label the wrong people. Removing them
        # after the write means a name given meanwhile is lost rather than attached to the wrong speaker.
        (folder / SPEAKER_NAMES_FILE).unlink(missing_ok=True)

    if editor is not None and (lines := _lines(clips, words, who)):
        try:
            edits, summary = editor.edit(source.stem, [(label, _text(words[first:end])) for label, first, end in lines])
        except Exception as exc:  # noqa: BLE001 - the transcripts are written, and stay as recognised
            print(f"minutes: Claude did not correct the transcript or write the summary: {exc}", file=sys.stderr)
        else:
            words, who = _corrected(words, who, [(first, end) for _, first, end in lines], edits)
            (folder / TRANSCRIPT_FILE).write_text(_plain(words), encoding="utf-8")
            if speakers:
                (folder / SPEAKER_TRANSCRIPT_FILE).write_text(_speaker_transcript(words, who), encoding="utf-8")
            (folder / SUMMARY_FILE).write_text(summary.strip() + "\n", encoding="utf-8")

    return folder


def _lines(clips: list[Clip], words: list[Word], who: list[str] | None) -> list[tuple[str, int, int]]:
    """The transcript as the editor reads it, as (label, first word, end): with speakers, the blocks of the speaker
    transcript, labelled with their speaker and start time; without, the clips, labelled with their start time."""
    if who:
        lines = [
            (f"{speaker} {timestamp(words[first].start)}", first, end) for speaker, first, end in _runs(words, who)
        ]
    else:
        lines, first = [], 0
        for clip in clips:
            lines.append((timestamp(clip.start), first, first + len(clip.words)))
            first += len(clip.words)
    return [line for line in lines if _text(words[line[1] : line[2]])]


def _corrected(
    words: list[Word], who: list[str] | None, lines: list[tuple[int, int]], edits: list[Edit]
) -> tuple[list[Word], list[str] | None]:
    """The words, and their speakers, with each edit made in the text of its line (a range of words). The words an
    edit touches become one, the first of them, with the new text and the time from its start to the last one's end,
    so the speaker transcript keeps its speakers and times. An edit whose text is not in its line is skipped."""
    words = list(words)
    for edit in edits:
        if not (0 <= edit.line < len(lines) and edit.find):
            continue
        first, end = lines[edit.line]
        at = "".join(word.text for word in words[first:end]).find(edit.find)
        if at < 0:
            continue
        touched = []  # (index, where the word starts in the line's text)
        offset = 0
        for index in range(first, end):
            if offset < at + len(edit.find) and offset + len(words[index].text) > at:
                touched.append((index, offset))
            offset += len(words[index].text)
        (index, start), (last, last_start) = touched[0], touched[-1]
        text = words[index].text[: at - start] + edit.replace + words[last].text[at + len(edit.find) - last_start :]
        for other, _ in touched[1:]:
            words[other] = words[other]._replace(text="")
        words[index] = words[index]._replace(end=words[last].end, text=text)
    kept = [index for index, word in enumerate(words) if word.text]
    return [words[index] for index in kept], who and [who[index] for index in kept]


def _plain(words: list[Word]) -> str:
    return "".join(word.text for word in words).strip()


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


def _speaker_transcript(words: list[Word], who: list[str] | None) -> str:
    """Who said what, given the speaker of each word: a block for each of _runs."""
    blocks = (_block(speaker, words[first:end]) for speaker, first, end in _runs(words, who or []))
    return "\n\n".join(block for block in blocks if block)


def _runs(words: list[Word], who: list[str]) -> list[tuple[str, int, int]]:
    """(speaker, first word, end) for each run of one speaker's words, split where a clause ends in a pause."""
    runs = []
    first = 0
    for end in range(1, len(who) + 1):
        if (
            end == len(who)
            or who[end] != who[first]
            or (_punctuation(words[end - 1]) and words[end].start - words[end - 1].end >= PAUSE_SECONDS)
        ):
            runs.append((who[first], first, end))
            first = end
    return runs


def _block(speaker: str, words: list[Word]) -> str:
    text = _text(words)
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


def _text(words: list[Word]) -> str:
    """The words of a block or clip as one text, without a punctuation mark that belongs to the text before it."""
    return "".join(word.text for word in words).strip().lstrip("".join(_PUNCTUATION)).lstrip()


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
