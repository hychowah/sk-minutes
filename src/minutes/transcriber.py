"""SenseVoice speech recognition through FunASR."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np

MODEL = "iic/SenseVoiceSmall"
VAD_MODEL = "fsmn-vad"
# Longest stretch the VAD hands SenseVoice, in ms. Under music or steady noise the VAD finds no pauses and cuts at this
# length, and SenseVoice drops many words from 30 s stretches; 15 s ones keep them (see KNOWLEDGE.md).
MAX_SEGMENT_MS = 15000
# auto = detect, zh = Mandarin, yue = Cantonese.
LANGUAGES = ("auto", "zh", "yue", "en", "ja", "ko")
# SenseVoice starts each chunk of its text with language, emotion and event tags such as <|zh|>.
_TAGS = re.compile(r"<\|[^|]*\|>")


class Word(NamedTuple):
    """A character, word or punctuation mark of the transcript, with the space before it, and its time in seconds."""

    start: float
    end: float
    text: str


def best_device() -> str:
    import torch

    return "cuda:0" if torch.cuda.is_available() else "cpu"


class SenseVoiceTranscriber:
    def __init__(self) -> None:
        self._model = None

    def transcribe(self, audio: np.ndarray, language: str = "auto") -> tuple[str, list[Word], list[dict[str, Any]]]:
        """Return the readable text, its words with their times, and FunASR's raw output, which keeps the per-chunk
        language tags and the word times. The text is recognised in chunks of up to 15 s of speech, so each word is
        heard with the sentences around it."""
        from funasr.utils.postprocess_utils import rich_transcription_postprocess

        raw = self._load().generate(
            input=audio,
            cache={},
            language=language,
            use_itn=True,
            batch_size_s=30,
            merge_vad=True,
            merge_length_s=15,
            output_timestamp=True,
        )
        if not raw:
            return "", [], raw
        return rich_transcription_postprocess(raw[0]["text"]), _words(raw[0]), raw

    def _load(self):
        if self._model is None:
            from funasr import AutoModel

            self._model = AutoModel(
                model=_cached_or_hub(MODEL),
                vad_model=_cached_or_hub(VAD_MODEL),
                vad_kwargs={"max_single_segment_time": MAX_SEGMENT_MS},
                device=best_device(),
                disable_update=True,
            )
        return self._model


def _words(result: dict[str, Any]) -> list[Word]:
    """The words FunASR timed, in recording time. Its words drop the spaces of its text ("个 send出嚟"); finding each
    word in the text gives them back, so joining the words gives the text. A space between two Chinese characters or
    marks only shows where a chunk ended, so it is left out."""
    text = _TAGS.sub("", result["text"])
    words = []
    at = 0
    for word, (start, end) in zip(result.get("words", []), result.get("timestamp", [])):
        found = text.find(word, at)
        spaced = found > at > 0 and text[at:found].isspace() and (text[at - 1].isascii() or word[0].isascii())
        space = " " if spaced else ""
        if found >= 0:
            at = found + len(word)
        words.append(Word(start / 1000, end / 1000, space + word))
    return words


def _cached_or_hub(name: str) -> str:
    """Prefer the local ModelScope copy, so runs after the first one work offline."""
    from funasr.download.name_maps_from_hub import name_maps_ms

    cached = Path.home() / ".cache" / "modelscope" / "hub" / "models" / name_maps_ms.get(name, name)
    return str(cached) if cached.exists() else name
