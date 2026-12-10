from pathlib import Path

import pytest

from minutes.audio import load_audio
from minutes.transcriber import MODELS

SAMPLE = Path(__file__).parents[1] / "sample" / "test1" / "test1.mp3"


@pytest.mark.integration
@pytest.mark.parametrize("model", MODELS)
def test_transcribes_sample_recording(model):
    clips = MODELS[model]().transcribe(load_audio(SAMPLE))

    words = [word for clip in clips for word in clip.words]
    assert "二十五周年" in "".join(word.text for word in words)
    # Speaker labels rely on the word times being in order.
    starts = [word.start for word in words]
    assert starts == sorted(starts)
