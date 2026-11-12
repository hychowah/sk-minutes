# Minutes

Minutes turns meeting recordings into text on your own computer. It is tuned for Mandarin, Cantonese and English, and uses an NVIDIA GPU when there is one.

Each recording gets its own folder:

```
~/meetings/weekly-sync/
    weekly-sync.m4a            copy of the recording
    transcript.txt             the transcript
    transcript.json            raw model output, including the language detected for each chunk
    speaker_transcript.txt     who said what (only with --speakers)
```

Files you add to a folder yourself, such as `summary.md`, are kept when you transcribe the recording again.

## Setup

You need ffmpeg and Python 3.11 or newer (3.11 is the tested version). On Linux or WSL:

```bash
python3.11 -m venv .venv
.venv/bin/pip install .
```

If you use conda or micromamba, `micromamba create -p .venv -c conda-forge python=3.11 ffmpeg pip` gives you both.

The install includes PyTorch and takes several GB. The first transcription downloads the speech models (about 900 MB) into `~/.cache/modelscope`.

## Transcribe a recording

```bash
.venv/bin/minutes transcribe ~/Downloads/weekly-sync.m4a --language zh
```

The command prints the folder it wrote. Any audio or video format that ffmpeg reads works.

- `--language`: `auto` (default, detected chunk by chunk), `zh` Mandarin, `yue` Cantonese, `en` English, `ja` Japanese, `ko` Korean. Set it when the whole recording is in one language.
- `MINUTES_MEETINGS_DIR`: where the folders go. Default `~/meetings`.
- Transcribing the same recording again replaces its transcripts.

Quiet or distant recordings come out patchy. Record close to the people talking.

## Speaker labels

`--speakers` adds `speaker_transcript.txt`, with each passage labelled by speaker and time. It needs a free Hugging Face account:

1. Accept the terms of [pyannote/speaker-diarization-3.1](https://huggingface.co/pyannote/speaker-diarization-3.1) and [pyannote/segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0).
2. Log in once with `.venv/bin/hf auth login`, or set `HF_TOKEN`.
3. Run `minutes transcribe <recording> --speakers`.

Speaker labels have only been tested on Windows so far.

## Privacy

Recordings and transcripts never leave your computer. The network is only used to fetch the models.

## Example

[sample/test1](sample/test1) is the output folder for a short public Cantonese video.
