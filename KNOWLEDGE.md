# Knowledge

Non-obvious constraints and open issues. Remove an entry when it stops being true.

## Speech models

- SenseVoice and pyannote are given in-memory 16 kHz samples, never file paths. File loading is what broke on Windows: FunASR shells out to `ffmpeg` by name, and pyannote's file reader needs `torchcodec`.
- FunASR prints "ffmpeg is not installed" to stdout when ffmpeg is not on PATH. It is harmless, because FunASR never loads files here.
- A recording is transcribed once; speaker labels come from matching the word times to pyannote's turns. Transcribing each speaker turn on its own, as before December 2026, gave 10 to 20% more characters, but they were mostly overlapping speech transcribed two or three times and made-up words from clips under a second; the single pass reads better and does not repeat itself.
- SenseVoice drops many words from 30 s stretches of audio. fsmn-vad cuts at its maximum segment length wherever it finds no pause, which under background music is nearly everywhere, so `transcriber.MAX_SEGMENT_MS` is 15 s. With 30 s, the sample lost half of the line at 0:47; one hour-long meeting kept 7.6% more characters at 15 s, and a quiet one did not change. 10 s starts to cut words at the segment edges.
- SenseVoice's word times (`output_timestamp=True`, from CTC forced alignment) are about 60 ms spikes, one per Chinese character or English word, punctuation included. About one clause in twenty holds a change of speaker, such as a question and its answer, so words are labelled one by one rather than by clause, with `pipeline.MIN_RUN_WORDS` against pyannote's few hundred milliseconds of boundary error.
- Models load from `~/.cache/modelscope` when present (`transcriber._cached_or_hub`), so later runs skip the hub check and work offline.
- WSL2 with the Windows NVIDIA driver uses the GPU with no extra setup. On an RTX 4070, a 15-minute recording takes about 20 s, mostly model loading. With speakers, a 1-hour meeting takes about 2 minutes, most of it pyannote.

## pyannote

- pyannote 3.x predates huggingface_hub 1.x, torch 2.6 and torchaudio 2.9. `diarizer._patch_for_pyannote` restores the APIs it still calls. After upgrading any of these, run one real `--speakers` job.
- The pipeline is gated. Without a Hugging Face login and accepted terms, `Pipeline.from_pretrained` returns None instead of raising.

## Page

- The built page in `src/minutes/page/` is committed, so `pip install .` and the service need no Bun. CI rebuilds it from `web/` and fails when it differs. On a merge conflict in it, rebuild instead of merging the minified file.
- A rebuilt page shows on the next load, because the server reads the page files on every request, but a change to the Python shows only after `minutes serve` restarts. After a change to both, restart it: until then the new page calls an API the old process does not have.

## Install

- On Linux, pip installs the CUDA build of torch, several GB. CI installs CPU wheels first because the tests use fake models.

## Open issues

- The pyannote patches are fragile. Replace them with a pinned, verified set of versions.
- SenseVoiceSmall gives fragmentary output on quiet, far-field recordings, and has no way to be told a meeting's terms. FunASR 1.4 also runs Fun-ASR-Nano-2512 (takes a hotword list, gives word times; not tried yet) and Qwen3-ASR (needs the `qwen-asr` package, which pins its own transformers); compare them on real meetings before switching. A model that gives word times fits behind `SenseVoiceTranscriber.transcribe` without other changes.
