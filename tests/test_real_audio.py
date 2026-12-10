from pathlib import Path

import pytest

from minutes.audio import load_audio
from minutes.transcriber import SenseVoiceTranscriber

SAMPLE = Path(__file__).parents[1] / "sample" / "test1" / "test1.mp3"


@pytest.mark.integration
def test_transcribes_sample_recording():
    text, words, _ = SenseVoiceTranscriber().transcribe(load_audio(SAMPLE))

    assert "二十五周年" in text
    # Speaker labels rely on the word times: in order, and joined they give the words of the text.
    assert "二十五周年" in "".join(word.text for word in words)
    starts = [word.start for word in words]
    assert starts == sorted(starts)
