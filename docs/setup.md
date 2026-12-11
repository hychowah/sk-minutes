# Setup

## Requirements

You need ffmpeg and Python 3.11 or newer (3.11 is the tested version). It runs on Linux, on Windows and on WSL. An NVIDIA GPU makes it much faster but is not required.

```bash
python3.11 -m venv .venv
.venv/bin/pip install .
```

If you use conda or micromamba, `micromamba create -p .venv -c conda-forge python=3.11 ffmpeg pip` gives you both.

The install includes PyTorch and takes several GB.

## Models

The first transcription downloads the speech models: Qwen3-ASR and its aligner (about 6 GB) into `~/.cache/huggingface`, and a speech detector into `~/.cache/modelscope`. SenseVoice (`--model sensevoice`) downloads about 900 MB more on first use.

## Speaker labels

Speaker labels (`--speakers`, and every upload to `minutes serve`) use pyannote and need a free Hugging Face account:

1. Accept the terms of [pyannote/speaker-diarization-3.1](https://huggingface.co/pyannote/speaker-diarization-3.1) and [pyannote/segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0).
2. Log in once with `.venv/bin/hf auth login`, or set `HF_TOKEN`.

## Claude

Correction and minutes by Claude are optional and need an API key from the [Claude Console](https://console.anthropic.com). Set `ANTHROPIC_API_KEY` in the environment of the command or of `minutes serve`.

If you reach Claude through a proxy that holds the key for you, set `ANTHROPIC_BASE_URL` to the proxy and `ANTHROPIC_API_KEY` to the credential the proxy gives you.

For `minutes serve` run as a service, put these variables in an environment file only you can read (for systemd, an `EnvironmentFile=`), not in the unit itself.

Having the key set sends nothing by itself. Without one, `minutes transcribe --claude` stops before transcribing, and the upload page does not offer Claude. If Claude fails, the command prints why and the transcripts stay as the speech model wrote them; transcribe the recording again to retry.
