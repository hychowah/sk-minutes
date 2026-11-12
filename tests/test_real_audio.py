from pathlib import Path

import pytest

from minutes.pipeline import transcribe_recording

SAMPLE = Path(__file__).parents[1] / "sample" / "test1" / "test1.mp3"


@pytest.mark.integration
def test_transcribes_sample_recording(tmp_path):
    folder = transcribe_recording(SAMPLE, tmp_path)

    assert "二十五周年" in (folder / "transcript.txt").read_text(encoding="utf-8")
