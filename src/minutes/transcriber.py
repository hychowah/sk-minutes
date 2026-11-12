"""SenseVoice speech recognition through FunASR."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np

MODEL = "iic/SenseVoiceSmall"
VAD_MODEL = "fsmn-vad"
# auto = detect, zh = Mandarin, yue = Cantonese.
LANGUAGES = ("auto", "zh", "yue", "en", "ja", "ko")


def best_device() -> str:
    import torch

    return "cuda:0" if torch.cuda.is_available() else "cpu"


class SenseVoiceTranscriber:
    def __init__(self) -> None:
        self._model = None

    def transcribe(self, audio: np.ndarray, language: str = "auto") -> tuple[str, list[dict[str, Any]]]:
        """Return the readable text and FunASR's raw output, which keeps the per-chunk language tags."""
        from funasr.utils.postprocess_utils import rich_transcription_postprocess

        raw = self._load().generate(
            input=audio,
            cache={},
            language=language,
            use_itn=True,
            batch_size_s=30,
            merge_vad=True,
            merge_length_s=15,
        )
        text = rich_transcription_postprocess(raw[0]["text"]) if raw else ""
        return text, raw

    def _load(self):
        if self._model is None:
            from funasr import AutoModel

            self._model = AutoModel(
                model=_cached_or_hub(MODEL),
                vad_model=_cached_or_hub(VAD_MODEL),
                vad_kwargs={"max_single_segment_time": 30000},
                device=best_device(),
                disable_update=True,
            )
        return self._model


def _cached_or_hub(name: str) -> str:
    """Prefer the local ModelScope copy, so runs after the first one work offline."""
    from funasr.download.name_maps_from_hub import name_maps_ms

    cached = Path.home() / ".cache" / "modelscope" / "hub" / "models" / name_maps_ms.get(name, name)
    return str(cached) if cached.exists() else name
