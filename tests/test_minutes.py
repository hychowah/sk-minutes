import subprocess
from pathlib import Path

import pytest

from minutes import cli
from minutes.audio import SAMPLE_RATE, find_ffmpeg
from minutes.diarizer import Turn
from minutes.pipeline import transcribe_recording
from minutes.transcriber import Word, _words


class FakeTranscriber:
    def __init__(self, words=()):
        self.calls = []
        self.words = list(words)

    def transcribe(self, audio, language):
        self.calls.append((len(audio), language))
        return f"text {len(self.calls)}", self.words, [{"key": "k", "text": f"<|{language}|>text"}]


class FakeDiarizer:
    def diarize(self, audio):
        # A hands over to B, overlapping by 0.1 s; A cuts in on B for 0.2 s; A is back after a silence.
        return [Turn(0.0, 3.0, "A"), Turn(2.9, 4.3, "B"), Turn(4.3, 4.5, "A"), Turn(4.5, 6.0, "B"), Turn(8.0, 9.0, "A")]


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
    subprocess.run([find_ffmpeg(), "-v", "error", "-f", "lavfi", "-i", "sine=duration=3", str(path)], check=True)
    return path


def test_writes_meeting_folder_and_keeps_other_files(recording, tmp_path):
    meetings = tmp_path / "meetings"
    (meetings / "standup").mkdir(parents=True)
    (meetings / "standup" / "summary.md").write_text("keep me", encoding="utf-8")
    (meetings / "standup" / "speakers.json").write_text("{}", encoding="utf-8")
    transcriber = FakeTranscriber()

    folder = transcribe_recording(recording, meetings, language="zh", transcriber=transcriber)

    assert folder == meetings / "standup"
    assert (folder / "standup.mp3").read_bytes() == recording.read_bytes()
    assert (folder / "transcript.txt").read_text(encoding="utf-8") == "text 1"
    assert "<|zh|>" in (folder / "transcript.json").read_text(encoding="utf-8")
    assert (folder / "summary.md").read_text(encoding="utf-8") == "keep me"
    assert not (folder / "speaker_transcript.txt").exists()
    assert (folder / "speakers.json").exists()
    assert transcriber.calls == [(3 * SAMPLE_RATE, "zh")]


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
    assert transcriber.calls == [(3 * SAMPLE_RATE, "yue")]


def test_words_get_back_the_spaces_funasr_drops():
    result = {
        "text": "<|yue|><|NEUTRAL|><|Speech|><|withitn|>边个 send出嚟 <|yue|><|NEUTRAL|><|Speech|><|withitn|>摩打 本身25周",
        "words": ["边", "个", "send", "出", "嚟", "摩", "打", "本", "身", "2", "5", "周"],
        "timestamp": [[0, 60], [60, 120], [200, 400]] + [[1000, 1060]] * 9,
    }

    words = _words(result)

    assert "".join(word.text for word in words) == "边个 send出嚟摩打本身25周"
    assert words[2] == Word(0.2, 0.4, " send")


def test_cli_uses_meetings_dir_variable(monkeypatch, tmp_path, capsys):
    calls = []

    def fake_transcribe_recording(*args, **kwargs):
        calls.append((args, kwargs))
        return tmp_path / "standup"

    monkeypatch.setattr(cli, "transcribe_recording", fake_transcribe_recording)
    monkeypatch.setenv("MINUTES_MEETINGS_DIR", str(tmp_path))

    assert cli.main(["transcribe", "standup.mp3", "--language", "zh", "--speakers"]) == 0
    assert calls == [((Path("standup.mp3"), tmp_path), {"language": "zh", "speakers": True})]
    assert capsys.readouterr().out.strip() == str(tmp_path / "standup")
