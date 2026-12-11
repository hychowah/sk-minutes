"""Command line entry point: minutes transcribe <recording>, and minutes serve for the web app."""

from __future__ import annotations

import argparse
import os
from collections.abc import Sequence
from pathlib import Path

from minutes.claude import editor_from_environment
from minutes.pipeline import transcribe_recording
from minutes.transcriber import LANGUAGES, MODELS

# Relay's Flutter backend and its web page on this computer.
DEFAULT_RELAY_ORIGINS = "http://127.0.0.1:3250,http://localhost:3250,http://127.0.0.1:3210,http://localhost:3210"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="minutes",
        description="Transcribe meeting recordings locally. On request, Claude then corrects the transcripts and "
        "writes summary.md.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    model = argparse.ArgumentParser(add_help=False)
    model.add_argument(
        "--model",
        choices=MODELS,
        default="qwen",
        help="Speech model: qwen (Qwen3-ASR, default) or sensevoice (SenseVoiceSmall: about 4 times faster, less accurate).",
    )
    transcribe = commands.add_parser(
        "transcribe",
        parents=[model],
        help="Transcribe one recording into its own meeting folder.",
        description="Writes $MINUTES_MEETINGS_DIR/<recording name>/ (default ~/meetings) and prints its path.",
    )
    transcribe.add_argument("recording", type=Path, help="Audio or video file.")
    transcribe.add_argument(
        "--language",
        choices=LANGUAGES,
        default="auto",
        help="Spoken language: zh = Mandarin, yue = Cantonese. Default: detect per chunk.",
    )
    transcribe.add_argument(
        "--speakers",
        action="store_true",
        help="Also write speaker_transcript.txt (needs a Hugging Face login, see docs/setup.md).",
    )
    transcribe.add_argument(
        "--claude",
        action="store_true",
        help="Then send the transcript to Claude to correct it and write summary.md (needs ANTHROPIC_API_KEY, "
        "see docs/setup.md).",
    )
    serve_parser = commands.add_parser(
        "serve",
        parents=[model],
        help="Serve the Minutes web app: upload recordings and read transcripts, on its own or inside Relay.",
        description="Serves http://127.0.0.1:<port>. RELAY_ALLOWED_ORIGINS lists the Relay origins that may frame it.",
    )
    serve_parser.add_argument("--port", type=int, default=3266)
    args = parser.parse_args(argv)

    meetings_dir = Path(os.environ.get("MINUTES_MEETINGS_DIR", "~/meetings")).expanduser()
    if args.command == "serve":
        from minutes.meetings import Meetings
        from minutes.server import serve

        origins = os.environ.get("RELAY_ALLOWED_ORIGINS", DEFAULT_RELAY_ORIGINS).split(",")
        serve(
            Meetings(meetings_dir, MODELS[args.model](), editor=editor_from_environment()),
            args.port,
            [origin.strip() for origin in origins if origin.strip()],
        )
        return 0
    editor = editor_from_environment() if args.claude else None
    if args.claude and editor is None:
        parser.error("--claude needs ANTHROPIC_API_KEY (see docs/setup.md); nothing was transcribed.")
    folder = transcribe_recording(
        args.recording,
        meetings_dir,
        language=args.language,
        speakers=args.speakers,
        transcriber=MODELS[args.model](),
        editor=editor,
    )
    print(folder)
    return 0
