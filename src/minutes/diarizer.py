"""Speaker diarization with pyannote."""

from __future__ import annotations

import functools
import inspect
import os
import sys
from dataclasses import dataclass
from typing import NamedTuple

import numpy as np

from minutes.audio import SAMPLE_RATE
from minutes.transcriber import best_device

PIPELINE = "pyannote/speaker-diarization-3.1"


class Turn(NamedTuple):
    start: float
    end: float
    speaker: str


class PyannoteDiarizer:
    def __init__(self) -> None:
        self._pipeline = None

    def diarize(self, audio: np.ndarray) -> list[Turn]:
        import torch

        # pyannote gets the samples directly, which avoids its fragile file loading.
        annotation = self._load()({"waveform": torch.from_numpy(audio).unsqueeze(0), "sample_rate": SAMPLE_RATE})
        return sorted(
            Turn(float(segment.start), float(segment.end), str(speaker))
            for segment, _, speaker in annotation.itertracks(yield_label=True)
        )

    def _load(self):
        if self._pipeline is None:
            os.environ.setdefault("PYANNOTE_METRICS_ENABLED", "0")
            _patch_for_pyannote()
            import torch
            from pyannote.audio import Pipeline

            # The Hugging Face token comes from `hf auth login` or the HF_TOKEN variable.
            pipeline = Pipeline.from_pretrained(PIPELINE)
            if pipeline is None:
                raise RuntimeError(
                    f"Could not load {PIPELINE}. Run `hf auth login` and accept the terms of "
                    f"https://huggingface.co/{PIPELINE} and https://huggingface.co/pyannote/segmentation-3.0"
                )
            pipeline.to(torch.device(best_device()))
            self._pipeline = pipeline
        return self._pipeline


@functools.cache
def _patch_for_pyannote() -> None:
    """Bridge APIs that pyannote 3.x still calls but newer huggingface_hub, torch and torchaudio removed."""
    import huggingface_hub
    import soundfile
    import torch
    import torchaudio
    from speechbrain.utils.importutils import LazyModule

    # huggingface_hub 1.x renamed use_auth_token to token.
    download = huggingface_hub.hf_hub_download
    if "use_auth_token" not in inspect.signature(download).parameters:

        def hf_hub_download(*args, use_auth_token=None, **kwargs):
            kwargs.setdefault("token", use_auth_token)
            return download(*args, **kwargs)

        huggingface_hub.hf_hub_download = hf_hub_download

    # torch 2.6 loads checkpoints with weights_only=True by default; pyannote's need full unpickling.
    torch.serialization.add_safe_globals([torch.torch_version.TorchVersion])
    load = torch.load

    def torch_load(*args, **kwargs):
        if kwargs.get("weights_only") is None:
            kwargs["weights_only"] = False
        return load(*args, **kwargs)

    torch.load = torch_load

    # torchaudio 2.9 removed the I/O helpers pyannote imports.
    if not hasattr(torchaudio, "AudioMetaData"):

        @dataclass
        class AudioMetaData:
            sample_rate: int
            num_frames: int
            num_channels: int
            bits_per_sample: int
            encoding: str

        torchaudio.AudioMetaData = AudioMetaData
    if not hasattr(torchaudio, "list_audio_backends"):
        torchaudio.list_audio_backends = lambda: ["soundfile"]
    if not hasattr(torchaudio, "info"):

        def info(uri, backend=None):
            meta = soundfile.info(uri)
            bits = meta.subtype_info.split("-")[0]
            return torchaudio.AudioMetaData(
                meta.samplerate, meta.frames, meta.channels, int(bits) if bits.isdigit() else 0, meta.subtype
            )

        torchaudio.info = info

    # SpeechBrain's lazy modules fail when inspect walks them, which pyannote triggers on Windows.
    ensure_module = LazyModule.ensure_module

    def guarded_ensure_module(self, stacklevel):
        caller = inspect.getframeinfo(sys._getframe(stacklevel + 1))
        if os.path.basename(caller.filename) == "inspect.py":
            raise AttributeError()
        return ensure_module(self, stacklevel)

    LazyModule.ensure_module = guarded_ensure_module
