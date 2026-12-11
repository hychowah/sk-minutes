# Agent Rules

Minutes is a small command line tool: `minutes transcribe <recording>` writes transcripts into `~/meetings/<name>/`, and `minutes serve` puts the same pipeline behind a web page for other devices and Relay. Read [README.md](README.md) for what it does, [docs/usage.md](docs/usage.md) for usage and [KNOWLEDGE.md](KNOWLEDGE.md) for non-obvious constraints before changing code.

## Layout

- `src/minutes/cli.py`: the command.
- `src/minutes/meetings.py`: the meetings folder for the web app: lists and reads meetings, finds their recordings, keeps the speaker names and bookmarks given in the page, stores uploads and transcribes them one at a time.
- `src/minutes/server.py`: `minutes serve`, the web app's API and the Relay app protocol (v2), with its security rules. It serves the page from `src/minutes/page/`, which `bun run build` writes from `web/`: commit it with its source and never edit it by hand.
- `web/src`: the page, in React and TypeScript. `model.ts` holds its state and every action, the components in `views/` only draw that state and call the actions, `api.ts` is the only code that calls the server, `player.ts` owns the `<audio>` element and `relay.ts` the Relay bridge.
- `src/minutes/pipeline.py`: writes the meeting folder and builds the speaker transcript, and reads it back as turns.
- `src/minutes/audio.py`: decodes any recording to 16 kHz mono samples with ffmpeg.
- `src/minutes/transcriber.py`: finds the speech with fsmn-vad and transcribes it in clips with Qwen3-ASR (default) or SenseVoice.
- `src/minutes/diarizer.py`: pyannote and the patches it needs.
- `src/minutes/claude.py`: the last step, only when a transcription asks for it (`--claude`, or the upload's Claude box): Claude corrects the transcript and writes summary.md.
- `tests/test_minutes.py` and `tests/test_app.py`: fast tests with fake models. `tests/test_real_audio.py` runs the real model with `pytest -m integration`. `web/src/*.test.ts*` test the page's rules with `bun test`.
- `docs/`: `setup.md` (install, models, Hugging Face login, Claude key) and `usage.md` (commands, meeting folder, web app, Relay, privacy).

## Checks

```bash
.venv/bin/ruff check . && .venv/bin/ruff format --check . && .venv/bin/pytest
(cd web && bun install --frozen-lockfile && bun test && bun run build)  # after changing web/, with the Bun in web/package.json
```

## Rules

- Keep it small. No options, validation or abstractions for cases the owner's actual use does not hit, and tests only for behaviour that could plausibly break.
- README.md says what Minutes does and how it works, for outsiders. Setup and usage go in docs/. Developer notes go in this file or KNOWLEDGE.md.
- Record a lesson in KNOWLEDGE.md only when it would save the next person time. Do not keep work logs or plans in the repo; commit messages are the log.
- Recordings and transcripts are private. Never commit them; only `sample/` is public.
- Stop and ask when a change needs a product decision.
