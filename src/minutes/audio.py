"""Decode any audio or video file into the 16 kHz mono samples the speech models expect."""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16000


def find_ffmpeg() -> str:
    # An ffmpeg installed into the Python environment sits next to the interpreter,
    # which is not on PATH when the environment's python is run without activating it.
    found = shutil.which("ffmpeg") or shutil.which("ffmpeg", path=str(Path(sys.executable).parent))
    if found is None:
        raise RuntimeError("ffmpeg not found. Install it and make sure it is on PATH.")
    return found


def load_audio(path: Path) -> np.ndarray:
    """Return the file's audio as float32 samples in [-1, 1], mono, at SAMPLE_RATE."""
    command = [find_ffmpeg(), "-nostdin", "-v", "error", "-i", str(path)]
    command += ["-vn", "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "s16le", "-"]
    result = subprocess.run(command, capture_output=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg could not decode {path}: {result.stderr.decode(errors='replace').strip()}")
    return np.frombuffer(result.stdout, dtype=np.int16).astype(np.float32) / 32768.0
