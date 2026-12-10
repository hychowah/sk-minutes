# Agent Rules

Minutes is a small command line tool: `minutes transcribe <recording>` writes transcripts into `~/meetings/<name>/`, and `minutes serve` puts the same pipeline behind a web page for other devices and Relay. Read [README.md](README.md) for usage and [KNOWLEDGE.md](KNOWLEDGE.md) for non-obvious constraints before changing code.

## Layout

- `src/minutes/cli.py`: the command.
- `src/minutes/meetings.py`: the meetings folder for the web app: lists and reads meetings, finds their recordings, keeps the speaker names and bookmarks given in the page, stores uploads and transcribes them one at a time.
- `src/minutes/server.py`: `minutes serve`, the web app and the Relay app protocol (v2), with its security rules. `page.html` and `page.js` are its page.
- `src/minutes/pipeline.py`: writes the meeting folder and builds the speaker transcript, and reads it back as turns.
- `src/minutes/audio.py`: decodes any recording to 16 kHz mono samples with ffmpeg.
- `src/minutes/transcriber.py`: SenseVoice through FunASR.
- `src/minutes/diarizer.py`: pyannote and the patches it needs.
- `tests/test_minutes.py` and `tests/test_app.py`: fast tests with fake models. `tests/test_real_audio.py` runs the real model with `pytest -m integration`.

## Checks

```bash
.venv/bin/ruff check . && .venv/bin/ruff format --check . && .venv/bin/pytest
```

## Rules

- Keep it small. No options, validation or abstractions for cases the owner's actual use does not hit, and tests only for behaviour that could plausibly break.
- README.md is for users only. Put developer notes in this file or KNOWLEDGE.md.
- Record a lesson in KNOWLEDGE.md only when it would save the next person time. Do not keep work logs or plans in the repo; commit messages are the log.
- Recordings and transcripts are private. Never commit them; only `sample/` is public.
- Stop and ask when a change needs a product decision.
