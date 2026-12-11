"""The last step of a transcription: Claude corrects what speech recognition got wrong and writes the minutes."""

from __future__ import annotations

import json
import os
from typing import NamedTuple

MODEL = "claude-opus-5-5"
# Accuracy matters more here than the cost: a 4.8-hour meeting is about 40k tokens in and 10k out.
EFFORT = "high"

_SYSTEM = """\
You get the speech-recognition transcript of a work meeting, recorded in a room and transcribed offline. The meetings \
are technical engineering work, spoken in Mandarin, Cantonese and English, often mixed within one sentence. The \
recognizer writes Simplified Chinese. It often mishears technical terms, English words said inside Chinese speech, \
names, numbers and near-homophones, and it sometimes writes fragments out of noise.

Each transcript line is: line number, tab, speaker and start time, tab, text.

Do two things.

1. Correct the recognition errors, as edits to the lines. `line` is the line number, `find` is text copied exactly \
from that line and long enough to occur only once in it, and `replace` is what was actually said. Fix a passage only \
when the context makes clear what was said; leave passages you cannot work out as they are. Do not rephrase, tidy the \
grammar, translate, or drop filler words and repetitions: the transcript must still read as spoken, Cantonese wording \
such as 嘅, 咗 and 佢 included. Write English words that were said in English in Latin letters, and keep Chinese in \
Simplified characters.

2. Write the minutes in Markdown, from the corrected transcript, in the main language of the meeting (Simplified \
Chinese for a meeting held in Mandarin or Cantonese). Start with a level-1 heading naming the meeting. Cover what was \
discussed, the decisions, the action items with owner and deadline where they were said, and the open questions. End \
with a short section on how far the minutes can be trusted: passages too garbled to follow, and names or numbers that \
are uncertain. Readers see the transcript without line numbers, so point to a passage by its speaker and start time. \
Speakers appear as SPEAKER_xx; use a name only where the meeting makes clear who that speaker is. Include only what \
was said."""

_SCHEMA = {
    "type": "object",
    "properties": {
        "edits": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "line": {"type": "integer"},
                    "find": {"type": "string"},
                    "replace": {"type": "string"},
                },
                "required": ["line", "find", "replace"],
                "additionalProperties": False,
            },
        },
        "summary": {"type": "string"},
    },
    "required": ["edits", "summary"],
    "additionalProperties": False,
}


class Edit(NamedTuple):
    """Replace the first `find` in transcript line `line` with `replace`."""

    line: int
    find: str
    replace: str


class ClaudeEditor:
    """Claude through the Anthropic API, which reads the key from ANTHROPIC_API_KEY."""

    def __init__(self) -> None:
        self._client = None

    def edit(self, meeting: str, lines: list[tuple[str, str]]) -> tuple[list[Edit], str]:
        """Corrections to the transcript `lines`, each (speaker and start time, text), and the minutes in Markdown."""
        import anthropic

        if self._client is None:
            self._client = anthropic.Anthropic()
        transcript = "\n".join(f"{number}\t{label}\t{text}" for number, (label, text) in enumerate(lines))
        # Streaming, because a long meeting's answer can take longer than a plain request may stay open.
        with self._client.beta.messages.stream(
            model=MODEL,
            max_tokens=64000,
            # A request a safety classifier declines is retried on the model Anthropic recommends for it.
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            thinking={"type": "adaptive"},
            output_config={"effort": EFFORT, "format": {"type": "json_schema", "schema": _SCHEMA}},
            system=_SYSTEM,
            messages=[{"role": "user", "content": f"Meeting: {meeting}\n\n<transcript>\n{transcript}\n</transcript>"}],
        ) as stream:
            message = stream.get_final_message()
        if message.stop_reason != "end_turn":
            raise RuntimeError(f"Claude stopped before finishing the corrections and minutes ({message.stop_reason}).")
        # After a fallback mid-answer, the next model continues the text, so the blocks join into one answer.
        answer = json.loads("".join(block.text for block in message.content if block.type == "text"))
        return [Edit(**edit) for edit in answer["edits"]], answer["summary"]


def editor_from_environment() -> ClaudeEditor | None:
    """Claude when an API key is set, otherwise None. Having an editor sends nothing: a transcription uses it only when
    asked to (minutes transcribe --claude, or an upload's Claude box)."""
    return ClaudeEditor() if os.environ.get("ANTHROPIC_API_KEY") else None
