# Minutes

Minutes turns meeting recordings into text on your own computer. Give it an audio or video file and it writes the transcript, says who spoke when, and can have Claude correct the transcript and write the minutes. It is tuned for Mandarin, Cantonese and English, and uses an NVIDIA GPU when there is one.

## How it works

1. ffmpeg decodes the recording, whatever its format.
2. A speech detector finds where people talk, so long silences cost nothing.
3. Qwen3-ASR (the default, most accurate) or SenseVoice (about four times faster) transcribes those stretches and times each word.
4. pyannote works out who is speaking, and the words are labelled by speaker.
5. If you ask for it, Claude fixes what the speech model misheard (terms, names, numbers, English inside Chinese speech) and writes the minutes: what was discussed, decisions, action items and open questions.

`minutes serve` puts the same pipeline behind a web page, so you can upload a recording from your phone, read the transcript, play the audio from any line, rename speakers and bookmark moments. Minutes is also an app for [Relay](docs/usage.md#in-relay), where an agent can read your meetings.

## What you get

Each recording gets its own folder:

```
~/meetings/weekly-sync/
    weekly-sync.m4a            copy of the recording
    transcript.txt             the transcript
    transcript.json            the model used, and when each word was said
    speaker_transcript.txt     who said what, and when
    summary.md                 the minutes, written by Claude
```

[sample/test1](sample/test1) is the output for a short public Cantonese video.

## Privacy

Recordings are transcribed on your computer. A transcript (never the recording) goes to Anthropic only when you ask for Claude, and nothing is sent otherwise. [Details](docs/usage.md#privacy).

## Docs

- [Setup](docs/setup.md): requirements, install, models, speaker labels and Claude.
- [Usage](docs/usage.md): the command, the meeting folder, the web app and Relay.
