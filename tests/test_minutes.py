import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from minutes import cli
from minutes.audio import SAMPLE_RATE, find_ffmpeg
from minutes.claude import ClaudeEditor, Edit
from minutes.diarizer import Turn
from minutes.pipeline import _diarize_speech, transcribe_recording
from minutes.transcriber import (
    Clip,
    SenseVoiceTranscriber,
    Word,
    _aligned_words,
    _Transcriber,
    _words,
    speech_spans,
)


class FakeTranscriber:
    model = "fake"

    def __init__(self, words=()):
        self.calls = []
        self.words = list(words)

    def transcribe(self, audio, language):
        self.calls.append((len(audio), language))
        return [Clip(0.0, len(audio) / SAMPLE_RATE, language, self.words)]


class FakeDiarizer:
    def diarize(self, audio):
        # A hands over to B, overlapping by 0.1 s; A cuts in on B for 0.2 s; A is back after a silence.
        return [Turn(0.0, 3.0, "A"), Turn(2.9, 4.3, "B"), Turn(4.3, 4.5, "A"), Turn(4.5, 6.0, "B"), Turn(8.0, 9.0, "A")]


class FakeEditor:
    def __init__(self, answer):
        self.calls = []
        self.answer = answer

    def edit(self, meeting, lines):
        self.calls.append((meeting, lines))
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


# (start, end, text) of each word, as the transcriber times them, for the turns above.
WORDS = [
    # Friday is in the overlap, so A goes on; B takes over inside the clause.
    *[(0.1, 0.2, "We"), (0.4, 0.5, " ship"), (2.92, 2.96, " Friday")],
    *[(3.2, 3.3, " if"), (3.4, 3.5, " QA"), (3.6, 3.7, " agrees"), (3.7, 3.8, ".")],
    # demo, A's one word inside B's clause, stays B's.
    *[(4.0, 4.1, " Then"), (4.2, 4.25, " we"), (4.38, 4.42, " demo"), (4.6, 4.65, " it"), (4.65, 4.7, ".")],
    # A clause after a pause of over a second starts a new block.
    *[(5.8, 5.9, " Questions"), (5.9, 6.0, "?")],
    # Yes is in no turn, and A's is the nearest.
    *[(7.5, 7.6, " Yes"), (7.6, 7.7, "."), (8.2, 8.3, " Bye"), (8.3, 8.4, ".")],
]


@pytest.fixture
def recording(tmp_path) -> Path:
    path = tmp_path / "standup.mp3"
    subprocess.run([find_ffmpeg(), "-v", "error", "-f", "lavfi", "-i", "sine=duration=10", str(path)], check=True)
    return path


def test_writes_meeting_folder_and_keeps_other_files(recording, tmp_path):
    meetings = tmp_path / "meetings"
    (meetings / "standup").mkdir(parents=True)
    (meetings / "standup" / "summary.md").write_text("keep me", encoding="utf-8")
    (meetings / "standup" / "speakers.json").write_text("{}", encoding="utf-8")
    transcriber = FakeTranscriber([Word(0.1, 0.5, "你好"), Word(0.5, 0.5, "。")])

    folder = transcribe_recording(recording, meetings, language="zh", transcriber=transcriber)

    assert folder == meetings / "standup"
    assert (folder / "standup.mp3").read_bytes() == recording.read_bytes()
    assert (folder / "transcript.txt").read_text(encoding="utf-8") == "你好。"
    assert json.loads((folder / "transcript.json").read_text(encoding="utf-8")) == {
        "model": "fake",
        "clips": [{"start": 0.0, "end": 10.0, "language": "zh", "words": [[0.1, 0.5, "你好"], [0.5, 0.5, "。"]]}],
    }
    assert (folder / "summary.md").read_text(encoding="utf-8") == "keep me"
    assert not (folder / "speaker_transcript.txt").exists()
    assert (folder / "speakers.json").exists()
    assert transcriber.calls == [(10 * SAMPLE_RATE, "zh")]


def test_speaker_transcript_gives_each_word_to_the_speaker_talking(recording, tmp_path):
    transcriber = FakeTranscriber(Word(*word) for word in WORDS)
    (tmp_path / "standup").mkdir()
    (tmp_path / "standup" / "speakers.json").write_text('{"A": "Leo"}', encoding="utf-8")
    (tmp_path / "standup" / "bookmarks.json").write_text("[]", encoding="utf-8")

    folder = transcribe_recording(
        recording, tmp_path, language="yue", speakers=True, transcriber=transcriber, diarizer=FakeDiarizer()
    )

    assert (folder / "speaker_transcript.txt").read_text(encoding="utf-8") == (
        "[A | 00:00:00 -> 00:00:02]\nWe ship Friday\n\n"
        "[B | 00:00:03 -> 00:00:04]\nif QA agrees. Then we demo it.\n\n"
        "[B | 00:00:05 -> 00:00:06]\nQuestions?\n\n"
        "[A | 00:00:07 -> 00:00:08]\nYes. Bye."
    )
    assert not (folder / "speakers.json").exists()
    assert (folder / "bookmarks.json").exists()
    assert transcriber.calls == [(10 * SAMPLE_RATE, "yue")]


def test_claude_corrects_both_transcripts_word_by_word_and_writes_the_summary(recording, tmp_path):
    transcriber = FakeTranscriber(Word(*word) for word in WORDS)
    edits = [
        Edit(0, "ship Friday", "ship on Friday"),  # across two words
        Edit(1, "demo", "deploy"),
        Edit(3, "Yes. ", ""),  # a word, its mark and part of the next
        Edit(2, "Answers", "Questions"),  # not in its line
        Edit(9, "Bye", "Ciao"),  # no such line
    ]
    editor = FakeEditor((edits, "# Standup\n\nShipping Friday."))

    folder = transcribe_recording(
        recording, tmp_path, speakers=True, transcriber=transcriber, diarizer=FakeDiarizer(), editor=editor
    )

    assert editor.calls == [
        (
            "standup",
            [
                ("A 00:00:00", "We ship Friday"),
                ("B 00:00:03", "if QA agrees. Then we demo it."),
                ("B 00:00:05", "Questions?"),
                ("A 00:00:07", "Yes. Bye."),
            ],
        )
    ]
    assert (folder / "speaker_transcript.txt").read_text(encoding="utf-8") == (
        "[A | 00:00:00 -> 00:00:02]\nWe ship on Friday\n\n"
        "[B | 00:00:03 -> 00:00:04]\nif QA agrees. Then we deploy it.\n\n"
        "[B | 00:00:05 -> 00:00:06]\nQuestions?\n\n"
        "[A | 00:00:07 -> 00:00:08]\nBye."
    )
    assert (folder / "transcript.txt").read_text(encoding="utf-8") == (
        "We ship on Friday if QA agrees. Then we deploy it. Questions? Bye."
    )
    assert (folder / "summary.md").read_text(encoding="utf-8") == "# Standup\n\nShipping Friday.\n"
    assert " demo" in (folder / "transcript.json").read_text(encoding="utf-8")


def test_without_claude_the_transcript_stays_as_recognised(recording, tmp_path, capsys):
    editor = FakeEditor(RuntimeError("Claude stopped (refusal)."))
    transcriber = FakeTranscriber([Word(0.1, 0.5, "你好"), Word(0.5, 0.5, "。")])

    folder = transcribe_recording(recording, tmp_path, transcriber=transcriber, editor=editor)

    assert editor.calls == [("standup", [("00:00:00", "你好。")])]
    assert (folder / "transcript.txt").read_text(encoding="utf-8") == "你好。"
    assert not (folder / "summary.md").exists()
    assert "refusal" in capsys.readouterr().err


def test_diarization_hears_only_the_speech_and_its_turns_come_back_in_recording_time():
    heard = []

    class JoinedDiarizer:
        def diarize(self, audio):
            heard.append(len(audio) / SAMPLE_RATE)
            # 0-2 s is the first span, then 0.5 s of silence, 2.5-5.5 s the two spans that touch, and silence again.
            return [Turn(0.0, 2.0, "A"), Turn(1.5, 3.0, "B"), Turn(3.0, 5.5, "A")]

    audio = np.zeros(20 * SAMPLE_RATE, dtype=np.float32)
    turns = _diarize_speech(JoinedDiarizer(), audio, [(1.0, 3.0), (10.0, 12.0), (12.0, 13.0)])

    assert heard == [6.0]
    assert turns == [Turn(1.0, 3.0, "A"), Turn(2.5, 3.0, "B"), Turn(10.0, 10.5, "B"), Turn(10.5, 13.0, "A")]


def test_speech_spans_join_close_speech_and_pad_it_without_overlap():
    # Close speech joins until a clip would pass 15 s; padding stops halfway to the next clip and at the recording ends.
    speech = [(1.0, 2.0), (2.5, 4.0), (10.0, 24.0), (24.0, 30.0), (30.5, 31.0)]

    assert speech_spans(speech, 31.2) == [(0.0, 5.0), (9.0, 24.0), (24.0, 31.2)]


def test_clips_are_heard_alone_and_their_words_come_back_in_recording_time_in_simplified_chinese():
    class Model(_Transcriber):
        def _speech(self, audio):
            return [(1.0, 2.0), (6.0, 7.0)]

        def _recognise(self, clips, language):
            self.lengths = [len(clip) / SAMPLE_RATE for clip in clips]
            return [("Cantonese", [Word(0.25, 0.5, "係"), Word(0.5, 0.75, "嗰")]), ("English", [Word(0.5, 0.75, "OK")])]

    model = Model()
    clips = model.transcribe(np.zeros(10 * SAMPLE_RATE, dtype=np.float32), "auto")

    assert model.lengths == [3.0, 3.0]
    # 嗰 stays: its simplified form 𠮶 is a rare character.
    assert clips == [
        Clip(0.0, 3.0, "Cantonese", [Word(0.25, 0.5, "系"), Word(0.5, 0.75, "嗰")]),
        Clip(5.0, 8.0, "English", [Word(5.5, 5.75, " OK")]),
    ]


def test_aligned_words_get_back_the_punctuation_qwen_leaves_out():
    text = "呢个PLC program，用3.5mm嘅。OK? Yes."
    tokens = ["呢", "个", "PLC", "program", "用", "35mm", "嘅", "OK", "Yes"]

    words = _aligned_words(
        text, [SimpleNamespace(text=t, start_time=i, end_time=i + 0.5) for i, t in enumerate(tokens)]
    )

    assert "".join(word.text for word in words) == text
    assert words[3:7] == [Word(3, 3.5, " program"), Word(3.5, 3.5, "，"), Word(4, 4.5, "用"), Word(5, 5.5, "3.5mm")]


def test_words_get_back_the_spaces_funasr_drops():
    result = {
        "text": "<|yue|><|NEUTRAL|><|Speech|><|withitn|>边个 send出嚟 <|yue|><|NEUTRAL|><|Speech|><|withitn|>摩打 本身25周",
        "words": ["边", "个", "send", "出", "嚟", "摩", "打", "本", "身", "2", "5", "周"],
        "timestamp": [[0, 60], [60, 120], [200, 400]] + [[1000, 1060]] * 9,
    }

    words = _words(result)

    assert "".join(word.text for word in words) == "边个 send出嚟摩打本身25周"
    assert words[2] == Word(0.2, 0.4, " send")


def test_cli_uses_meetings_dir_variable_and_claude_only_when_asked(monkeypatch, tmp_path, capsys):
    calls = []

    def fake_transcribe_recording(*args, **kwargs):
        calls.append((args, kwargs))
        return tmp_path / "standup"

    monkeypatch.setattr(cli, "transcribe_recording", fake_transcribe_recording)
    monkeypatch.setenv("MINUTES_MEETINGS_DIR", str(tmp_path))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test")

    command = ["transcribe", "standup.mp3", "--language", "zh", "--speakers", "--model", "sensevoice", "--claude"]
    assert cli.main(command) == 0
    [(args, kwargs)] = calls
    assert isinstance(kwargs.pop("transcriber"), SenseVoiceTranscriber)
    assert isinstance(kwargs.pop("editor"), ClaudeEditor)
    assert (args, kwargs) == ((Path("standup.mp3"), tmp_path), {"language": "zh", "speakers": True})
    assert capsys.readouterr().out.strip() == str(tmp_path / "standup")

    # Without --claude nothing goes to Claude, even with a key; --claude without a key stops before transcribing.
    assert cli.main(["transcribe", "standup.mp3"]) == 0
    assert calls[1][1]["editor"] is None
    monkeypatch.delenv("ANTHROPIC_API_KEY")
    with pytest.raises(SystemExit):
        cli.main(["transcribe", "standup.mp3", "--claude"])
    assert len(calls) == 2
    assert "--claude needs ANTHROPIC_API_KEY" in capsys.readouterr().err
