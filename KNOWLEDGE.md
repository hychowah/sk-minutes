# Knowledge

Non-obvious constraints and open issues. Remove an entry when it stops being true.

## Speech models

- The models are given in-memory 16 kHz samples, never file paths. File loading is what broke on Windows: FunASR shells out to `ffmpeg` by name, and pyannote's file reader needs `torchcodec`.
- FunASR prints "ffmpeg is not installed" to stdout when ffmpeg is not on PATH. It is harmless, because FunASR never loads files here.
- A recording is transcribed once; speaker labels come from matching the word times to pyannote's turns. Transcribing each speaker turn on its own, as before December 2026, gave 10 to 20% more characters, but they were mostly overlapping speech transcribed two or three times and made-up words from clips under a second; the single pass reads better and does not repeat itself.
- Only speech is transcribed and diarized. Meetings are mostly silence (a 1-hour one was 44% speech, a 4.8-hour one 26%), and FunASR's own VAD merging joined speech across the silences, so it decoded 99% of the audio. Against a pass over all the audio, with FunASR's speech threshold (0.5) the clips lost 1.1%, 0.3% and 2.7% of the words of a 15-minute, a 1-hour and a 4.8-hour meeting, much of it whole quiet sentences. `transcriber.SPEECH_THRESHOLD` = -0.3 loses 0%, 0.03% and 0.31%, mostly noise the full pass made up, and keeps 68%, 58% and 39% of the audio; -0.5 kept 85% of the quiet one for almost nothing more. `PAD_SECONDS` keeps 1 s around what fsmn-vad finds, because it misses quiet word ends (0.5 s lost three times as many words).
- Each clip is heard on its own; joining the speech into one stream would run unrelated sentences together. pyannote does get one stream (`pipeline._diarize_speech`), because it numbers speakers per stream: the clips, with 0.5 s of silence at each join, and its turns are moved back to recording time. On a 1-hour meeting that halved pyannote's time (53 s to 27 s), and 95.6% of the words kept the speaker they got from the whole recording; starting the whole recording 0.5 s later changes as many (95.1% kept).
- SenseVoice drops many words from 30 s stretches of audio. fsmn-vad cuts speech at its maximum segment length wherever it finds no pause, which under background music is nearly everywhere, so `transcriber.CLIP_SECONDS` is 15 s. With 30 s, the sample lost half of the line at 0:47; one hour-long meeting kept 7.6% more characters at 15 s, and a quiet one did not change. 10 s starts to cut words at the segment edges. Where speech is cut without a pause, a syllable at the cut can come out in both clips.
- Qwen3-ASR-1.7B gave clearly better text than SenseVoice on the owner's meetings (December 2026: six 3-minute excerpts of Cantonese, Mandarin, English and engineering terms), but only on short clips. Given 3-minute stretches it picks one language per stretch and garbles Cantonese said inside Mandarin talk, and its aligner piles more word times on top of each other. It is about 4 times slower than SenseVoice and once got stuck repeating itself; `QwenTranscriber.max_tokens` bounds that.
- Qwen's aligner (Qwen3-ForcedAligner) times words without their punctuation and gives one time per Chinese character; `transcriber._aligned_words` puts the punctuation back, since speaker blocks split on it. It gives about one Chinese character in ten no length; the speaker of a word is read at its middle, so that does no harm.
- Qwen writes Cantonese in Traditional characters and Mandarin in Simplified. Everything is converted with OpenCC `t2s`, which leaves Simplified text alone, except where it would give a rare character (嗰 -> 𠮶, 餸, 喎, 𨋢), which fonts and search lack.
- SenseVoice's word times (`output_timestamp=True`, from CTC forced alignment) are about 60 ms spikes, one per Chinese character or English word, punctuation included. About one clause in twenty holds a change of speaker, such as a question and its answer, so words are labelled one by one rather than by clause, with `pipeline.MIN_RUN_WORDS` against pyannote's few hundred milliseconds of boundary error.
- FunASR models load from `~/.cache/modelscope` when present (`transcriber._cached_or_hub`), so later runs skip the hub check. Qwen's load from the Hugging Face cache.
- WSL2 with the Windows NVIDIA driver uses the GPU with no extra setup. On an RTX 4070, with speakers, a 4.8-hour meeting takes 8 minutes with Qwen (finding the speech 1.7, Qwen 4.3, pyannote 1.9) and 5 with SenseVoice, and Qwen peaks at 7.6 GB of GPU memory. The single pass over all the audio before it took 14 minutes with SenseVoice and asked for 22 GB on the 12 GB card, which WSL serves from system RAM, slowly. fsmn-vad's frame-by-frame Python takes about 22 s per hour of recording, however little of it is speech.

## Claude

- Claude returns its corrections as edits (line, text found in it, replacement), not rewritten text, so it cannot drop or tidy what it leaves alone, and a long meeting's answer stays short. `pipeline._corrected` makes each edit on the words it touches, which merge into one word spanning their times, so `transcript.txt` and the speaker transcript come out of the same corrected words and keep their speakers and times. A line is a speaker block (or a clip without speakers), because Claude needs to know who speaks to correct and summarise.
- `claude.ClaudeEditor` streams, because a long meeting's answer can outlast a plain request, and sends `fallbacks="default"` (beta `server-side-fallback-2026-07-01`): a request Claude Opus 5.5's safety classifiers decline is run again on the model Anthropic picks, in the same request. A mid-answer fallback continues the text in a new block, so the answer is all text blocks joined.
- On the public sample, two runs at effort high made 23 and 11 corrections. Every one was right and none added words, but which ones it makes varies from run to run. If corrections look sparse on real meetings, try `claude.EFFORT` = "xhigh" before changing the prompt.
- The client is made in the job's own process, not in `ClaudeEditor.__init__`, because `Meetings` pickles the editor into a spawned process.

## pyannote

- pyannote 3.x predates huggingface_hub 1.x, torch 2.6 and torchaudio 2.9. `diarizer._patch_for_pyannote` restores the APIs it still calls. After upgrading any of these, run one real `--speakers` job.
- The pipeline is gated. Without a Hugging Face login and accepted terms, `Pipeline.from_pretrained` returns None instead of raising.

## Page

- The built page in `src/minutes/page/` is committed, so `pip install .` and the service need no Bun. CI rebuilds it from `web/` and fails when it differs. On a merge conflict in it, rebuild instead of merging the minified file.
- A rebuilt page shows on the next load, because the server reads the page files on every request, but a change to the Python shows only after `minutes serve` restarts. After a change to both, restart it: until then the new page calls an API the old process does not have.

## Install

- On Linux, pip installs the CUDA build of torch, several GB. CI installs CPU wheels first because the tests use fake models.
- `qwen-asr` pins exact `transformers` (4.57.6) and `accelerate` versions, and transformers 4.57 needs huggingface_hub below 1.0, so the whole environment runs on those. FunASR, pyannote and SenseVoice work with them (checked December 2026). Installing Minutes without its dependencies resolved together, for example `pip install --no-deps` into an environment that has newer transformers, breaks `qwen-asr` with only a warning. After upgrading `qwen-asr`, run `pytest -m integration` and one real `--speakers` job.

## Open issues

- The pyannote patches are fragile. Replace them with a pinned, verified set of versions.
- Neither model is told a meeting's terms. Qwen3-ASR takes free-text context (a glossary helped listed terms on 3-minute stretches but made up text over a music intro; not tried on short clips), and FunASR 1.4 runs Fun-ASR-Nano-2512, which takes a hotword list and gives word times (not tried). A model that gives word times fits behind `transcriber._Transcriber._recognise`.
