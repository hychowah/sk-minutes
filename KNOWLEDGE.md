# Knowledge

Non-obvious constraints and open issues. Remove an entry when it stops being true.

## Speech models

- SenseVoice and pyannote are given in-memory 16 kHz samples, never file paths. File loading is what broke on Windows: FunASR shells out to `ffmpeg` by name, and pyannote's file reader needs `torchcodec`.
- FunASR prints "ffmpeg is not installed" to stdout when ffmpeg is not on PATH. It is harmless, because FunASR never loads files here.
- Speaker turns shorter than 1 s are widened before transcription (`pipeline.MIN_CLIP_SECONDS`). Very short clips transcribe badly and once crashed SenseVoice.
- Models load from `~/.cache/modelscope` when present (`transcriber._cached_or_hub`), so later runs skip the hub check and work offline.
- WSL2 with the Windows NVIDIA driver uses the GPU with no extra setup. On an RTX 4070, a 15-minute recording takes about 20 s, mostly model loading.

## pyannote

- pyannote 3.x predates huggingface_hub 1.x, torch 2.6 and torchaudio 2.9. `diarizer._patch_for_pyannote` restores the APIs it still calls. After upgrading any of these, run one real `--speakers` job.
- The pipeline is gated. Without a Hugging Face login and accepted terms, `Pipeline.from_pretrained` returns None instead of raising.

## Install

- On Linux, pip installs the CUDA build of torch, several GB. CI installs CPU wheels first because the tests use fake models.

## Open issues

- Diarization has not run end to end on Linux. Only pyannote loading was checked (2026-11-12, no token on the WSL machine).
- The pyannote patches are fragile. Replace them with a pinned, verified set of versions.
- SenseVoiceSmall gives fragmentary output on quiet, far-field recordings (one 15-minute meeting came out at about 1,460 characters). Qwen3-ASR-1.7B is the model to compare.
