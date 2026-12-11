# Minutes

Minutes turns meeting recordings into text on your own computer. It is tuned for Mandarin, Cantonese and English, and uses an NVIDIA GPU when there is one. When you ask for it, Claude then corrects the transcript and writes the minutes.

Each recording gets its own folder:

```
~/meetings/weekly-sync/
    weekly-sync.m4a            copy of the recording
    transcript.txt             the transcript
    transcript.json            the model used, and for each stretch of speech the language heard and when each word was said
    speaker_transcript.txt     who said what (with --speakers, and for every upload to minutes serve)
    summary.md                 the minutes, written by Claude (when you ask for Claude)
    speakers.json              names you gave the speakers in minutes serve
    bookmarks.json             lines and moments you bookmarked in minutes serve, with your notes
```

Files you add to a folder yourself are kept when you transcribe the recording again, except that a transcription with Claude writes a new `summary.md` over yours. Transcribing it again with speakers removes `speakers.json`, because the new run numbers the speakers differently. Bookmarks are kept; a bookmarked line that changed becomes a bookmark of that moment.

## Setup

You need ffmpeg and Python 3.11 or newer (3.11 is the tested version). On Linux or WSL:

```bash
python3.11 -m venv .venv
.venv/bin/pip install .
```

If you use conda or micromamba, `micromamba create -p .venv -c conda-forge python=3.11 ffmpeg pip` gives you both.

The install includes PyTorch and takes several GB. The first transcription downloads the speech models: Qwen3-ASR and its aligner (about 6 GB) into `~/.cache/huggingface`, and a speech detector into `~/.cache/modelscope`.

## Transcribe a recording

```bash
.venv/bin/minutes transcribe ~/Downloads/weekly-sync.m4a --language zh
```

The command prints the folder it wrote. Any audio or video format that ffmpeg reads works.

- `--language`: `auto` (default, detected chunk by chunk), `zh` Mandarin, `yue` Cantonese, `en` English, `ja` Japanese, `ko` Korean. Set it when the whole recording is in one language.
- `--model`: `qwen` (default, Qwen3-ASR, the most accurate) or `sensevoice` (SenseVoiceSmall, about 4 times faster but makes more mistakes; downloads about 900 MB on first use).
- `MINUTES_MEETINGS_DIR`: where the folders go. Default `~/meetings`.
- Transcribing the same recording again replaces its transcripts.

Only the parts where someone speaks are transcribed, so long silences cost nothing. Chinese is written in Simplified characters, Cantonese words such as 嘅 and 咗 included.

Quiet or distant recordings come out patchy. Record close to the people talking.

To transcribe a meeting again, for example with another `--language`, give it the copy in its own folder: `minutes transcribe ~/meetings/weekly-sync/weekly-sync.m4a --language yue`.

## Speaker labels

`--speakers` adds `speaker_transcript.txt`, with each passage labelled by speaker and time. It needs a free Hugging Face account:

1. Accept the terms of [pyannote/speaker-diarization-3.1](https://huggingface.co/pyannote/speaker-diarization-3.1) and [pyannote/segmentation-3.0](https://huggingface.co/pyannote/segmentation-3.0).
2. Log in once with `.venv/bin/hf auth login`, or set `HF_TOKEN`.
3. Run `minutes transcribe <recording> --speakers`.

Speakers are numbered (`SPEAKER_00`, `SPEAKER_01`...). You can name them in `minutes serve` (below). Tested on Windows and on WSL.

## Correction and minutes by Claude

Ask for it per recording: `minutes transcribe <recording> --claude`, or tick "Correct and summarise with Claude" for each upload in `minutes serve`. That transcription then ends by sending the transcript to Claude (Claude Opus 5.5). Claude:

- corrects what the speech model misheard, such as technical terms, English words inside Chinese speech, names and numbers, and leaves the rest word for word. The speaker labels and times stay as they were. `transcript.json` keeps the text as the speech model heard it;
- writes `summary.md` in the meeting's language: what was discussed, decisions, action items, open questions, and which parts it could not make out.

Minutes does not need the key itself. On this computer it reaches Claude through key-gate (a separate project, serving on `127.0.0.1:3280`), which holds the key and gives Minutes a pass instead. Keep the pass in a file only you can read, made once with:

```bash
umask 077; mkdir -p ~/.config/minutes
{ printf 'ANTHROPIC_BASE_URL=http://127.0.0.1:3280\nANTHROPIC_API_KEY='; sudo key-gate add minutes anthropic; } > ~/.config/minutes/key-gate.env
```

`minutes serve` loads it with `EnvironmentFile=%h/.config/minutes/key-gate.env` in its systemd unit. For one command, load it in a subshell: `(set -a; . ~/.config/minutes/key-gate.env; minutes transcribe ... --claude)`. Without key-gate, set `ANTHROPIC_API_KEY` to a key from the [Claude Console](https://console.anthropic.com) instead.

Having the key or pass set sends nothing by itself. Without one, `--claude` stops before transcribing, and the upload page does not offer Claude. If Claude fails, for example when key-gate refuses because NordVPN is off, the command prints why and the transcripts stay as the speech model wrote them; transcribe the recording again to retry.

## Use it from your other devices

`minutes serve` starts a small web app on `http://127.0.0.1:3266` (`--port` to change it, `--model` as above). In it you can:

- upload a recording from any device that reaches it, pick its language and whether Claude corrects it (above), and watch it get transcribed on this computer, with speaker labels (this needs the Hugging Face login above; without it the upload shows as failed, but its transcript is still there);
- browse your meetings and read each one's transcript and speaker transcript, with its `summary.md` and its speakers' talk time beside them (in an Overview tab on narrow screens);
- name a meeting's speakers with the pencil next to each. Give two speakers the same name to merge them, or clear a name to go back to `SPEAKER_xx`. The names show on the page, in downloads and in what Relay reads; `speaker_transcript.txt` keeps the numbers;
- play a meeting's recording. In the speaker transcript, click a time to play from there; the line being played is highlighted;
- find words in the open document, show one speaker's lines by clicking their name, copy a line, and download the document as text or Markdown;
- bookmark a line with its star, or the moment you are hearing with the bookmark button in the player. The Highlights tab lists them, plays from each, and takes a note for each. Relay can read them too, so an agent writing a summary knows what you marked.

An upload becomes a meeting named after the file. If that name is taken, it gets `-2`, `-3` and so on, so nothing is overwritten. Uploads are transcribed one at a time. A server restart drops uploads still waiting; their meetings show "No transcript" and can be transcribed with `minutes transcribe` as above.

There is no login: anyone who can reach the port can upload, play and read. Keep it on this computer and a private network, such as a Tailscale forward to the port.

### In Relay

Minutes is a Relay app. Add it to Relay's apps file:

```json
{ "id": "minutes", "name": "Minutes", "serverUrl": "http://127.0.0.1:3266", "browserUrl": "http://<address your devices reach>:<port>" }
```

Set `RELAY_ALLOWED_ORIGINS` for `minutes serve` to the Relay addresses that open it, separated by commas. It defaults to Relay on this computer. In Relay, the agent can list meetings, read their documents and open one in the Minutes tab. On a phone without the Relay app, open the `browserUrl` in the phone's browser.

## Privacy

Recordings are transcribed on your computer. The network is used to fetch the models and, with `minutes serve`, to carry uploads and transcripts between your devices and this computer. A transcript (the text, not the recording) is sent to Anthropic's API only for a transcription you ask Claude for, with `--claude` or the box on the upload page. When Minutes is added to Relay, the Relay agent can read transcripts and summaries, and sends what it reads to Relay's model provider.

## Example

[sample/test1](sample/test1) is the output folder for a short public Cantonese video.
