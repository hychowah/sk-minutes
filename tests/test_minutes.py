import subprocess
from pathlib import Path

import pytest

from minutes import cli
from minutes.audio import SAMPLE_RATE, find_ffmpeg
from minutes.diarizer import Turn
from minutes.pipeline import transcribe_recording


class FakeTranscriber:
    def __init__(self):
        self.calls = []

    def transcribe(self, audio, language):
        self.calls.append((len(audio), language))
        return f"text {len(self.calls)}", [{"key": "k", "text": f"<|{language}|>text"}]


class FakeDiarizer:
    def diarize(self, audio):
        # The two A turns are 0.2 s apart and merge; the 0.1 s B turn gets widened to a 1 s clip.
        return [Turn(0.0, 1.5, "A"), Turn(1.7, 2.0, "A"), Turn(2.5, 2.6, "B")]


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


def test_speaker_transcript_merges_and_widens_turns(recording, tmp_path):
    transcriber = FakeTranscriber()
    (tmp_path / "standup").mkdir()
    (tmp_path / "standup" / "speakers.json").write_text('{"A": "Leo"}', encoding="utf-8")
    (tmp_path / "standup" / "bookmarks.json").write_text("[]", encoding="utf-8")

    folder = transcribe_recording(
        recording, tmp_path, language="yue", speakers=True, transcriber=transcriber, diarizer=FakeDiarizer()
    )

    assert (folder / "speaker_transcript.txt").read_text(encoding="utf-8") == (
        "[A | 00:00:00 -> 00:00:02]\ntext 2\n\n[B | 00:00:02 -> 00:00:02]\ntext 3"
    )
    assert not (folder / "speakers.json").exists()
    assert (folder / "bookmarks.json").exists()
    assert transcriber.calls == [(3 * SAMPLE_RATE, "yue"), (2 * SAMPLE_RATE, "yue"), (SAMPLE_RATE, "yue")]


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
