# Usage

Set Minutes up first: [setup](setup.md).

## Transcribe a recording

```bash
.venv/bin/minutes transcribe ~/Downloads/weekly-sync.m4a --language zh
```

The command prints the folder it wrote. Any audio or video format that ffmpeg reads works.

- `--language`: `auto` (default, detected chunk by chunk), `zh` Mandarin, `yue` Cantonese, `en` English, `ja` Japanese, `ko` Korean. Set it when the whole recording is in one language.
- `--model`: `qwen` (default, Qwen3-ASR, the most accurate) or `sensevoice` (SenseVoiceSmall, about 4 times faster but makes more mistakes).
- `--speakers`: also write `speaker_transcript.txt` (see below).
- `--claude`: have Claude correct the transcript and write the minutes (see below).
- `MINUTES_MEETINGS_DIR`: where the folders go. Default `~/meetings`.

Only the parts where someone speaks are transcribed. Chinese is written in Simplified characters, Cantonese words such as 嘅 and 咗 included. Quiet or distant recordings come out patchy, so record close to the people talking.

Transcribing the same recording again replaces its transcripts. To transcribe a meeting again, for example with another `--language`, give it the copy in its own folder: `minutes transcribe ~/meetings/weekly-sync/weekly-sync.m4a --language yue`.

## The meeting folder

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

## Speaker labels

`--speakers` labels each passage of `speaker_transcript.txt` with its speaker and time. It needs the Hugging Face login in [setup](setup.md#speaker-labels). Speakers are numbered (`SPEAKER_00`, `SPEAKER_01`...); you can name them in `minutes serve`.

## Correction and minutes by Claude

Ask for it per recording: `minutes transcribe <recording> --claude`, or tick "Correct and summarise with Claude" for each upload in `minutes serve`. That transcription then ends by sending the transcript to Claude (Claude Opus 5.5), which needs the key from [setup](setup.md#claude). Claude:

- corrects what the speech model misheard, such as technical terms, English words inside Chinese speech, names and numbers, and leaves the rest word for word. The speaker labels and times stay as they were. `transcript.json` keeps the text as the speech model heard it;
- writes `summary.md` in the meeting's language: what was discussed, decisions, action items, open questions, and which parts it could not make out.

## Use it from your other devices

`minutes serve` starts a small web app on `http://127.0.0.1:3266` (`--port` to change it, `--model` as above). In it you can:

- upload a recording from any device that reaches it, pick its language and whether Claude corrects it, and watch it get transcribed on this computer, with speaker labels (this needs the Hugging Face login; without it the upload shows as failed, but its transcript is still there);
- browse your meetings and read each one's transcript and speaker transcript, with its `summary.md` and its speakers' talk time beside them (in an Overview tab on narrow screens);
- name a meeting's speakers with the pencil next to each. Give two speakers the same name to merge them, or clear a name to go back to `SPEAKER_xx`. The names show on the page, in downloads and in what Relay reads; `speaker_transcript.txt` keeps the numbers;
- play a meeting's recording. In the speaker transcript, click a time to play from there; the line being played is highlighted;
- find words in the open document, show one speaker's lines by clicking their name, copy a line, and download the document as text or Markdown;
- bookmark a line with its star, or the moment you are hearing with the bookmark button in the player. The Highlights tab lists them, plays from each, and takes a note for each. Relay can read them too, so an agent writing a summary knows what you marked.

An upload becomes a meeting named after the file. If that name is taken, it gets `-2`, `-3` and so on, so nothing is overwritten. Uploads are transcribed one at a time. A server restart drops uploads still waiting; their meetings show "No transcript" and can be transcribed with `minutes transcribe`.

There is no login: anyone who can reach the port can upload, play and read. Keep it on this computer and a private network, such as a Tailscale forward to the port.

## In Relay

Minutes is a Relay app. Add it to Relay's apps file:

```json
{ "id": "minutes", "name": "Minutes", "serverUrl": "http://127.0.0.1:3266", "browserUrl": "http://<address your devices reach>:<port>" }
```

Set `RELAY_ALLOWED_ORIGINS` for `minutes serve` to the Relay addresses that open it, separated by commas. It defaults to Relay on this computer. In Relay, the agent can list meetings, read their documents and open one in the Minutes tab. On a phone without the Relay app, open the `browserUrl` in the phone's browser.

## Privacy

Recordings are transcribed on your computer. The network is used to fetch the models and, with `minutes serve`, to carry uploads and transcripts between your devices and this computer. A transcript (the text, not the recording) is sent to Anthropic's API only for a transcription you ask Claude for, with `--claude` or the box on the upload page. When Minutes is added to Relay, the Relay agent can read transcripts and summaries, and sends what it reads to Relay's model provider.
