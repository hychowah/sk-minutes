"""Command line entry point: minutes transcribe <recording>."""

from __future__ import annotations

import argparse
import os
from collections.abc import Sequence
from pathlib import Path

from minutes.pipeline import transcribe_recording
from minutes.transcriber import LANGUAGES


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="minutes", description="Transcribe meeting recordings locally.")
    commands = parser.add_subparsers(dest="command", required=True)
    transcribe = commands.add_parser(
        "transcribe",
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
        help="Also write speaker_transcript.txt (needs a Hugging Face login, see README).",
    )
    args = parser.parse_args(argv)

    meetings_dir = Path(os.environ.get("MINUTES_MEETINGS_DIR", "~/meetings")).expanduser()
    folder = transcribe_recording(args.recording, meetings_dir, language=args.language, speakers=args.speakers)
    print(folder)
    return 0
