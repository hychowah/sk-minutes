"""Speech recognition: fsmn-vad finds the speech, and Qwen3-ASR or SenseVoice transcribes it clip by clip."""

from __future__ import annotations

import functools
import itertools
import re
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np

from minutes.audio import SAMPLE_RATE

VAD_MODEL = "fsmn-vad"
# Longest stretch of speech in one clip, in seconds. fsmn-vad cuts speech that has no pause at this length, which
# under background music is nearly everywhere; SenseVoice drops many words from 30 s clips (see KNOWLEDGE.md).
CLIP_SECONDS = 15.0
# fsmn-vad takes a frame as speech when its speech probability is at least its noise probability plus this. FunASR's
# 0.5 missed whole quiet sentences; with -0.3 the clips hold 99.7% or more of the words of a pass over all the audio.
SPEECH_THRESHOLD = -0.3
# Each clip keeps this much audio around the speech the VAD found, because the VAD misses quiet word ends; speech less
# than twice this apart goes in one clip.
PAD_SECONDS = 1.0
# auto = detect, zh = Mandarin, yue = Cantonese.
LANGUAGES = ("auto", "zh", "yue", "en", "ja", "ko")
_QWEN_LANGUAGES = {"auto": None, "zh": "Chinese", "yue": "Cantonese", "en": "English", "ja": "Japanese", "ko": "Korean"}


class Word(NamedTuple):
    """A character, word or punctuation mark of the transcript, with the space before it, and its time in seconds."""

    start: float
    end: float
    text: str


class Clip(NamedTuple):
    """A stretch of the recording the model heard on its own, the language it heard and its words, in seconds of the
    recording."""

    start: float
    end: float
    language: str
    words: list[Word]


def best_device() -> str:
    import torch

    return "cuda:0" if torch.cuda.is_available() else "cpu"


class _Transcriber:
    """Finds the speech in a recording and has the model, which each subclass loads in _recognise, transcribe it."""

    model: str  # The model's name on its hub, written into transcript.json.

    def __init__(self) -> None:
        self._vad = None
        self._model = None

    def transcribe(self, audio: np.ndarray, language: str = "auto") -> list[Clip]:
        """The recording's speech, in clips of up to CLIP_SECONDS plus padding. Silence between clips is never
        transcribed. Chinese is written in Simplified characters."""
        spans = speech_spans(self._speech(audio), len(audio) / SAMPLE_RATE)
        heard = self._recognise([audio[round(s * SAMPLE_RATE) : round(e * SAMPLE_RATE)] for s, e in spans], language)
        clips: list[Clip] = []
        last = ""  # The last word so far, which decides whether the next clip starts with a space.
        for (start, end), (spoken, words) in zip(spans, heard):
            # Qwen's aligner can time a clip's last word a little past its end, before the next clip's first word.
            words = [
                Word(start + min(word.start, end - start), start + min(word.end, end - start), word.text)
                for word in _simplified(words)
            ]
            if words and last and not words[0].text[0].isspace() and (last[-1].isascii() or words[0].text[0].isascii()):
                words[0] = words[0]._replace(text=" " + words[0].text)
            clips.append(Clip(start, end, spoken, words))
            last = words[-1].text if words else last
        return clips

    def _speech(self, audio: np.ndarray) -> list[tuple[float, float]]:
        """Where fsmn-vad hears speech, in seconds."""
        if self._vad is None:
            from funasr import AutoModel

            self._vad = AutoModel(
                model=_cached_or_hub(VAD_MODEL),
                max_single_segment_time=int(CLIP_SECONDS * 1000),
                device=best_device(),
                disable_update=True,
            )
        # FunASR shortens the silence that ends a segment as speech goes on, and then fixes the threshold at 0.5. The
        # schedule only matters for cutting long speech, which CLIP_SECONDS does, so it is turned off.
        result = self._vad.generate(
            input=audio,
            cache={},
            dynamic_silence=False,
            max_end_silence_time=800,
            speech_noise_thres=SPEECH_THRESHOLD,
        )
        return [(start / 1000, end / 1000) for start, end in result[0]["value"]] if result else []

    def _recognise(self, clips: list[np.ndarray], language: str) -> list[tuple[str, list[Word]]]:
        """The language heard in each clip and its words, timed in seconds from the clip's start."""
        raise NotImplementedError


def speech_spans(speech: list[tuple[float, float]], duration: float) -> list[tuple[float, float]]:
    """The clips to transcribe: stretches of speech less than 2 * PAD_SECONDS apart joined while they fit in
    CLIP_SECONDS, then widened by PAD_SECONDS on each side, but never past halfway to the next clip."""
    joined: list[list[float]] = []
    for start, end in speech:
        if joined and start - joined[-1][1] < 2 * PAD_SECONDS and end - joined[-1][0] <= CLIP_SECONDS:
            joined[-1][1] = end
        else:
            joined.append([start, end])
    bounds = [0.0, *((before[1] + after[0]) / 2 for before, after in itertools.pairwise(joined)), duration]
    return [
        (max(start - PAD_SECONDS, bounds[i]), min(end + PAD_SECONDS, bounds[i + 1]))
        for i, (start, end) in enumerate(joined)
    ]


class QwenTranscriber(_Transcriber):
    """Qwen3-ASR, with Qwen3-ForcedAligner for the word times. Clips must stay short: given 3-minute stretches it
    picks one language for each and garbles Cantonese said inside Mandarin talk (see KNOWLEDGE.md)."""

    model = "Qwen/Qwen3-ASR-1.7B"
    aligner = "Qwen/Qwen3-ForcedAligner-0.6B"
    # Clips transcribed together; 8 clips of 17 s fit a 12 GB GPU with room to spare.
    batch = 8
    # A clip of 17 s holds at most about 150 tokens. The limit stops a clip the model repeats itself on from holding
    # up its batch.
    max_tokens = 256

    def _recognise(self, clips: list[np.ndarray], language: str) -> list[tuple[str, list[Word]]]:
        if not clips:
            return []
        if self._model is None:
            import torch
            from qwen_asr import Qwen3ASRModel

            device = best_device()
            self._model = Qwen3ASRModel.from_pretrained(
                self.model,
                dtype=torch.bfloat16,
                device_map=device,
                max_inference_batch_size=self.batch,
                max_new_tokens=self.max_tokens,
                forced_aligner=self.aligner,
                forced_aligner_kwargs={"dtype": torch.bfloat16, "device_map": device},
            )
        # Clips of similar length batch with less padding.
        order = sorted(range(len(clips)), key=lambda i: len(clips[i]))
        results = self._model.transcribe(
            audio=[(clips[i], SAMPLE_RATE) for i in order],
            language=_QWEN_LANGUAGES[language],
            return_time_stamps=True,
        )
        heard: list[tuple[str, list[Word]]] = [("", [])] * len(clips)
        for i, result in zip(order, results):
            heard[i] = (result.language, _aligned_words(result.text, result.time_stamps or []))
        return heard


def _aligned_words(text: str, items: Any) -> list[Word]:
    """Qwen's aligner times the words of its text with their punctuation left out, one Chinese character at a time.
    Finding each one in the text gives the punctuation back, as words of their own at the end of the word before, so
    joining the words gives the text."""
    words: list[Word] = []
    at = 0
    end = 0.0
    for item in items:
        span = _find(text, item.text, at)
        if span is None:  # Left in the text between words, below.
            continue
        words += _marks(text[at : span[0]], end)
        space = " " if span[0] > at and text[span[0] - 1].isspace() else ""
        words.append(Word(item.start_time, item.end_time, space + text[span[0] : span[1]]))
        at, end = span[1], item.end_time
    return words + _marks(text[at:], end)


def _find(text: str, token: str, at: int) -> tuple[int, int] | None:
    """Where token starts and ends in text, from at on. The aligner drops marks inside a word, as in 3.5mm -> 35mm."""
    start = text.find(token[0], at) if token else -1
    if start < 0:
        return None
    i, matched = start, 0
    while matched < len(token) and i < len(text):
        if text[i] == token[matched]:
            matched += 1
        elif text[i].isalnum() or text[i].isspace():
            return None
        i += 1
    return (start, i) if matched == len(token) else None


def _marks(between: str, at: float) -> list[Word]:
    """The punctuation between two words, each run of it a word timed at `at`."""
    return [Word(at, at, (" " if space else "") + mark) for space, mark in re.findall(r"(\s*)(\S+)", between)]


class SenseVoiceTranscriber(_Transcriber):
    """SenseVoiceSmall through FunASR: about 4 times as fast as Qwen3-ASR, and less accurate."""

    model = "iic/SenseVoiceSmall"
    _tag = re.compile(r"<\|([^|]*)\|>")

    def _recognise(self, clips: list[np.ndarray], language: str) -> list[tuple[str, list[Word]]]:
        if not clips:
            return []
        if self._model is None:
            from funasr import AutoModel

            self._model = AutoModel(model=_cached_or_hub(self.model), device=best_device(), disable_update=True)
        results = self._model.generate(
            input=clips, cache={}, language=language, use_itn=True, batch_size=16, output_timestamp=True
        )
        return [(tag[1] if (tag := self._tag.match(r["text"])) else "", _words(r)) for r in results]


def _words(result: dict[str, Any]) -> list[Word]:
    """The words SenseVoice timed. FunASR's words drop the spaces of its text ("个 send出嚟"); finding each word in the
    text gives them back, so joining the words gives the text. A space between two Chinese characters or marks only
    shows where a chunk ended, so it is left out."""
    text = SenseVoiceTranscriber._tag.sub("", result["text"])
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


def _simplified(words: list[Word]) -> list[Word]:
    """The words in Simplified Chinese: Qwen writes Cantonese in Traditional characters. Simplified text passes
    through unchanged. A character whose simplified form is a rare one (嗰 -> 𠮶) is kept."""
    text = "".join(word.text for word in words)
    converted = _to_simplified()(text)
    if len(converted) != len(text):
        return [word._replace(text=_to_simplified()(word.text)) for word in words]
    converted = "".join(old if _rare(new) else new for old, new in zip(text, converted))
    simplified = []
    at = 0
    for word in words:
        simplified.append(word._replace(text=converted[at : at + len(word.text)]))
        at += len(word.text)
    return simplified


@functools.cache
def _to_simplified():
    import opencc

    return opencc.OpenCC("t2s").convert


def _rare(char: str) -> bool:
    """A CJK character outside the main block, which fonts and searches often lack."""
    return 0x3400 <= ord(char) <= 0x4DBF or ord(char) >= 0x20000


def _cached_or_hub(name: str) -> str:
    """Prefer the local ModelScope copy, so runs after the first one work offline."""
    from funasr.download.name_maps_from_hub import name_maps_ms

    cached = Path.home() / ".cache" / "modelscope" / "hub" / "models" / name_maps_ms.get(name, name)
    return str(cached) if cached.exists() else name


MODELS: dict[str, type[_Transcriber]] = {"qwen": QwenTranscriber, "sensevoice": SenseVoiceTranscriber}
