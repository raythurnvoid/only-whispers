---
name: measure-dictation-speed
description: Measure and improve how fast a dictation reaches the text field (Mistral speech-to-text, Luna cleanup, paste) and how accurate it is. Use when the user asks why dictation is slow, wants to speed it up, wants to test a speed or accuracy change (streaming delay, early send to Luna, prefill, paste), asks you to test dictation without them (replay their recordings through the app's code), or asks to read the timing in the app's logs. Holds the test scripts and FINDINGS.md, the results measured so far.
---

# Measure dictation speed

Read `FINDINGS.md` first. It has every result measured so far and the ideas already ruled out, so you do not test them again.

## Rules

- Measure before you change code, and measure again after. Report the median, the p90 and the number of runs.
- Judge a speed change with the replay (section 4), not only with a lab estimate.
- Prefer the user's real recordings to synthetic audio. Synthetic (TTS) audio has clean silence and gave hit rates that real speech did not reach.
- Run the scripts from the personal task folder (`only-whispers-+personal/+ai/<task>-<date>/`), never from the repo. They write results and converted audio to the current folder and refuse to run inside the repo.
- The recordings and their transcripts are the user's private speech. Never commit, paste or quote them in the repo, a commit, a PR or an issue. In chat, quote only the few words needed.
- Never print the API keys or the ChatGPT token. `scripts/common.cjs` reads them from the app's store.
- Never refresh the ChatGPT token from a script: the refresh replaces the refresh token the app keeps, and the app is signed out. If it expired, ask the user to dictate once in the app.
- `common.cjs` reads only the installed app's keys. When the user dictates in dev mode, that token can look expired while the dev one is fresh. Read `only-whispers-development/secure-keys/` with the same keyring master key (example: `luna-letters.cjs` in `+ai/accuracy-b-over-c-2026-12-13/`). Dev history is `transcriptions-dev.db` there.
- Run Node through Vite Plus: `vp env exec node <script>`.
- A prompt change must be a general rule that works for any word. Never add lists of specific words, sound-alikes or the exact error being fixed: the vocabulary has about 100,000 words (user, 2026-12-13).
- For a name change, test the prompt and Dictionary separately. Omit the suspected entry in memory only. Check both the bad change and useful spelling fixes with the same field context.
- When you learn something new, update `FINDINGS.md` (numbers, date, runs, setup) and this file (steps, gotchas) in the same task.

## Local Parakeet replay

For a model comparison, keep the same audio cuts and score the first answer before retries. Count empty answers, script errors and word edits separately. Check the actual GPU provider and process memory. A CUDA request can fall back to CPU. Time load, first decode and warm calls separately. Compare the same audio on both exports. The two v3 files round the encoder filters differently.

For TDT token tests, check both decoder paths. The first call runs the predictor and joint together. Blank can reuse the predictor on the next call. Measure speed with score logging off. Trace the blank lead in a separate pass. See `tdt-mask.patch` and `neg-inf.cjs` in the personal russian-words-prompt-2026-12-19 folder.

For the GPU second opinion, use `v2-live.cjs` in that folder. Compare both warm routes on the same recordings from finish to text. Check the returned revision and which windows used v2. For the memory check, verify that Gemma keeps generating during both speech calls.

For Gemma startup and Retry, run `v2-live.cjs priority` with the staged models. Save the driver's free memory before each start and after releasing v2. Check both the Gemma warm-up and the speech worker mode. On this Windows machine the CUDA device list missed memory used by other processes.

For English retries, measure the extra call alone. Check which clips would actually trigger it. Count changes in spacing and number spelling separately. Sample GPU memory by process. Idle runners can give memory back to Windows. See `english-gpu.cjs` and `english-report.cjs` in the same folder.

From 0.1.47, match history to the nearest start time, then join the speech, cleanup and delivery logs by recording ID. Check the raw latency against history. A saved CPU revision alone cannot tell you if the GPU ran first. Use `retryReason`, `cpuState` and `cpuLoadMs`. For a slow Luna reply, match the ID in `errors.log`. Older socket timeouts lost first-token timing. Do not label the full fallback time as server time.

Check cancelled speech jobs too. An empty recording can close before its job finishes. Compare the worker start time to the first clip since launch. Replay cold and warm clips in the same order and keep the same worker between them. Measure background load memory before the first retry.

For the live retry check, run `warm-replay.cjs live` from the personal russian-words-prompt-2026-12-19 folder. It compares the 0.1.47 worker to the working tree and waits for preload in the second run. Report the first retry in each worker separately. The share of first retries affects the overall median.

For language errors, group history by the revision in `stt_model`. CPU and GPU v3 can give different languages for the same clip. Check the saved file with ffprobe. Older files can be stereo. Test names and deliberate German phrases as well as ordinary English. Count dictionary misses separately from confirmed language errors.

For Cyrillic or Greek errors, check both `stt_raw_text` and `text` in both profiles. Match the save time and speech latency to `logs/cleanup-outcome.jsonl` for the actual route. Replay the saved audio through `transcribe` on CPU and with the saved GPU text as the runner reply. Check which errors still reach cleanup today. Score the intended words separately from the alphabet. Use the full app prompt and test the field path when the log shows a context.

To test GPU recovery, fail the first `GpuSpeech.start` in a separate process, advance the retry timer and wait for `gpu.starting`. Check the revision returned by `LocalSpeechModel.transcribe` on each pass. Give the test runner its own PID file so it cannot change the app's record of its running process.

Use public recordings with known transcripts for a repeatable quality check. This also lets a cloud comparison run without sharing personal audio.

1. Use the OpenSLR LibriSpeech dataset (`openslr/librispeech_asr` on Hugging Face). Read rows 0, 250, 500, …, 2250 from both the `clean/test` and `other/test` splits. Keep the clip ID, speaker, duration and reference text. [Dataset card](https://huggingface.co/datasets/openslr/librispeech_asr)
2. Convert each clip to mono Opus/WebM with FFmpeg (`-ar 48000 -ac 1 -c:a libopus -b:a 64k`). Read the encoded buffer before starting the timer. This measures the app's audio conversion as well as recognition.
3. Create one `LocalSpeechModel` from `src/helpers/localModel.js` with the path to a scratch user data folder. Download the pinned model with `await model.install()`. Set `TEMP` and `TMP` to the scratch folder on Windows. Run `await model.transcribe(buffer)` and measure elapsed time with `performance.now()`.
4. Measure the first clip once after starting a fresh process. Then run all 20 in order and again in reverse, one at a time. Report the cold time, warm median, warm p90 and total audio seconds divided by warm processing seconds. For long dictation, join rows 0–11 of `clean/test` from one chapter. To stress speaker changes, join the ten clean clips from step 1. Encode each passage once and time one warm run.
5. Compare the first pass with the human references. Lowercase, keep apostrophes inside words, and split at other punctuation and whitespace. Divide total inserted, missing and changed words by total reference words. Check whether the second pass gave the same words. Report this as recognition time and word error rate. The check leaves out cleanup, paste and punctuation quality.

For a cold-start comparison, use a fresh worker for each recording. For the early-start mode, call `model.warm()` when the clip starts and wait the clip's real duration before timing `transcribe()`. For the control, skip the warm call. Time a second decode on each worker as a warm control. Report the median and nearest-rank p90 of the time after release. Keep other CPU benchmarks off this machine during the replay.

### Accuracy on the user's own speech

LibriSpeech can hide a loss on the user's accented speech (pause cuts looked fine there and were worse on the user's audio, see FINDINGS 2026-11-20). For a reference, use history rows that live Voxtral transcribed (`provider = 'mistral-realtime-streaming'`, `has_audio = 1`): their `raw_text` is the reference, and the audio file ends with `-<id>.webm`. Copy `transcriptions.db*` to the scratch folder first and read it with Electron's Node (`ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe <script>`), since better-sqlite3 is built for Electron. Pick rows in length bands and score word errors (lowercase, punctuation removed). This costs no API calls. Converting each recording to 16 kHz float PCM once makes offline decoder tests fast.

### Test processing while the person speaks

Use the same saved WebM bytes for both runs. Send one copy to the warm worker as a complete file. On Windows, the worker can also read a named pipe through FFmpeg. Use the audio packet times and byte positions from `ffprobe -show_packets` to send the second copy at recording speed in 250 ms groups. Keep the WebM headers and final bytes. Close the pipe at simulated key release. Time from release to the worker's reply and compare the complete raw text, including punctuation.

Include a short control and several recordings longer than 30 seconds. Alternate which run comes first. Report the number of pairs, median and p90 waits, and how many transcripts match. To check the app, use Electron’s file-backed test microphone. Time real decoder calls against key release and compare the stored raw text with a fresh transcription of the stored audio. Force a live write to fail and verify the whole-file retry and saved audio. Measure Luna and paste separately.

### Compare local speech models

- Use the same audio for every engine. Convert it once to mono 16 kHz PCM and apply the app's cue removal. Keep the models warm and run one at a time. Run the clips in both directions. Report the device, model version, median, and p90.
- Score public clips against human transcripts. Score saved dictations separately against the archived speech text, which can have its own errors. Ignore case and punctuation. Report whether the new model got a known missed word right, even when its average score improves.
- Remove filler words ("uh", "um") from every text before you score against Flow or Voxtral text. Parakeet writes them and those texts do not. On 520 clips this moved Parakeet from 11.3% to 6.8% and changed the winner (FINDINGS, 2026-12-12). Also split the differences into changed, extra and missing words.
- To run another engine through the app's own cuts and cue removal, start its server with the app's request path (`whisper-server --inference-path /v1/audio/transcriptions`) and pass its address as the `gpu` argument of `transcribe` in `parakeetWorker.js`. Scripts: `run520.cjs`, `score520.cjs` and `fillers2.cjs` in the personal local-cleanup-models-2026-12-10/phase7 folder.
- Keep timing for raw speech separate from model load, audio conversion, cleanup, and paste. The benchmark can use a short-lived Whisper server bound to `127.0.0.1`. No audio or text needs to leave the PC.
- For a GPU comparison, check the device and profile it as needed. A runner can use both CPU and GPU even when the GPU is selected. Record the model format and compare the same clips and cuts. With NeMo-Speech.cpp, turn off batching for single requests.

### Test a format for saved recordings

- Score against Flow's text, not against the original's own Parakeet text: any re-encode moves some close-call words, and only the reference tells whether they got worse. Encode each Flow WAV like a Chrome recording first (stereo Opus 128k, 48 kHz, 60 ms frames, CBR, about 130 kbps), then re-encode that file, as the app does.
- One encode is noisy: the same setting with the volume moved by 0.5% scored up to ±3% apart on the GPU. Judge each finalist on the mean of 3 encodes (`~a`/`~b` in `settings.cjs`), against the mean of 3 for today.
- Check the CPU model too. It is stricter than the GPU and goes down step by step with the bitrate, so it decides the choice (FINDINGS 2026-12-18).
- Run at most 4 CPU workers at once (8 threads each on this 32-thread PC). With 7, one long clip took over 180 s, and a run that took the late answer for the next clip shifted every later text by one. `run.cjs` now starts a new worker after a timeout.
- Scripts: `compress-recordings-2026-12-16/phase7/` in the personal folder (`export.cjs`, `settings.cjs`, `encode.cjs`, `run.cjs`, `score.cjs`, `mean.cjs`, `real-sizes.cjs`, and `history/` for compressing the user's history).

## 1. Timing of real dictations (the app's own logs)

The log parser below follows the live Voxtral path. For Parakeet, use the batch `Pipeline timing` row and the `CHATGPT_PLAN_SOCKET` row. When debug logging is off, the history row can give release-to-raw `stt_latency_ms`. Time the Luna stage separately on the saved raw text and label their sum as an estimate before paste.

For a slow start, use the info row `Recording start timing` for batch or `Streaming start timing` for streaming. Count all available starts and state the time range. Check whether logs cover both profiles. History does not store mic waits.

`startRequestMs` is the renderer's monotonic clock at the start request. The other new fields are offsets from that request. Compare `micRequestMs`, `lookupDoneMs`, `micOpenMs` and `firstChunkMs`. A negative offset means prepared audio started earlier. A null first chunk means no audio arrived. Lookup time includes browser device selection and the cache read. It does not include the native refresh running in the background. The first chunk is a MediaRecorder event on batch and a PCM message on streaming. None of these measures the physical key press or pill paint. Keep the two paths separate.

For a late beep or pill, read `logs/start-timing.jsonl` in each profile. Rows are saved at stop at every log level. Subtract `hotkeyMs` from each event offset, including negative values. Skip missing fields. Main handles the key, returns from showing the window (`pillShownMs`), then the renderer gets the message (`prepareReceivedMs`). Check `listeningPaintMs` for the first listening animation frame, `levelCtxRunningMs` for the analyser, `firstLevelMs` for the first read and `waveformSignalMs` for the first nonzero sample drawn. The last two can differ. None measures screen pixels.

The cue starts at preparation, before target capture. Within 30 s of the last cue it comes before the mic opens. After a longer break it comes with the first sound from the mic (`firstFrameMs`), or 1.5 s after a mic opened without sound. So group starts by the break since the last row, and read `micOpenMs - micRequestMs` for the mic. After a break `cueScheduledMs` is about 20 ms after that first sound, and the speakers still have to open: 0.3 to 0.7 s, or up to about 2 s on a busy PC. The log does not show that wait. Compare `cueCalledMs` and `cueScheduledMs`. Estimate the first note with `cueScheduledMs - hotkeyMs + 5 + cueOutputLatencyMs`. Group by `outputDevice` and `cueStateBefore`. A long `cueResumeMs` can mean a slow output device. This is a duration like `targetCaptureMs`, so do not subtract the hotkey. Only a separate recording can confirm when the beep was heard. Check that the first spoken word survives and that no cue reaches transcription.

Keep the timing fields you need before the 256 KiB log rolls over. Check for clock errors such as a mic request before the window show. New builds use the wall clock at preparation to align the clocks. For first-word risk compare `firstFrameMs - cueScheduledMs - 5 - cueOutputLatencyMs` on each row. This avoids mixing the main and renderer clocks. An open mic alone does not prove a frame has arrived.

Report the median, p90 and counts over 150 and 300 ms. The 145 cached-list replays on Dec 19 gave 33 / 160 ms and 18 / 1 starts. Compare real starts separately. For Ctrl+Win, check a third key before and after one second in Hold mode. An early shortcut should hide the pill with no stop tone, paste or history row. A start cancelled before the recorder begins can have no timing row.

The app logs each stage. Info lines reach the log file only in debug mode:

1. Check first that a dev server is not already running. Then start the app with the level set in the shell: Git Bash `ONLY_WHISPERS_LOG_LEVEL=debug vp env exec pnpm dev`, PowerShell `$env:ONLY_WHISPERS_LOG_LEVEL = "debug"; vp env exec pnpm dev`. `run-electron.js` passes the env to Electron. Do not rely on `pnpm dev -- --log-level=debug` (the args go to `concurrently`) or on a hand-added line in `userData/.env` (the app can rewrite that file and drop it). A packaged app takes `--log-level=debug` on its command line.
2. Ask the user to dictate a few times into a text field.
3. Run `vp env exec node .claude/skills/measure-dictation-speed/scripts/log-timings.cjs`. It reads the newest `userData/logs/debug-*.log` and prints one row per dictation. This script only reads, so it can run from the repo.

Gotchas:

- Agent shells (Claude Code) set `ELECTRON_RUN_AS_NODE=1`. The installed app then runs as plain Node and exits at once with code 9. Clear it first: PowerShell `Remove-Item Env:ELECTRON_RUN_AS_NODE`, then `Start-Process "$env:LOCALAPPDATA\Programs\only-whispers\only-whispers.exe" -ArgumentList "--log-level=debug"`. (`run-electron.js` clears it for `pnpm dev`.)
- Dev mode keeps its data in `only-whispers-development` (`main.js`, `configureChannelUserDataPath`): no keys, no ChatGPT login, no recordings, and its logs are there too (pass that log path to `log-timings.cjs`). Set `ONLY_WHISPERS_CHANNEL=production` in the shell to use the installed app's data instead. The scripts read the installed app's folder (`only-whispers`).
- An update (auto-update on quit, or another session installing a release) restarts the app without `--log-level=debug`, and its dictations then leave no timing lines. Check the flags first: PowerShell `Get-CimInstance Win32_Process -Filter "Name='only-whispers.exe'" | Select-Object -First 1 -ExpandProperty CommandLine`.
- Other sessions may release from this repo too. Before a release, read `git log` and `gh release list`, and bump from the version in `package.json`, not from memory.
- The installed app runs the released code. Log lines added since the last release (for example `Paste steps timing`) appear only in dev mode.

| Column                          | Log line                                      | Meaning                                          |
| ------------------------------- | --------------------------------------------- | ------------------------------------------------ |
| `stopMs`                        | `Streaming stop timing` (`totalStopMs`)       | key release → Mistral's final text               |
| `lunaMs`, `warm`                | `CHATGPT_PLAN_SOCKET`                         | Luna on the socket, and whether it was warm      |
| `prefilled`, `early`            | `CHATGPT_PLAN_SOCKET`                         | prefill used; early cleanup `hit`/`miss`/`failed`/`none` (on a hit, `prefilled` is the guess's) |
| `firstTokenMs`                  | `CHATGPT_PLAN_SOCKET` (0.1.11+)               | request sent → Luna's first token (before: reading, after: writing) |
| `guessesSent`, `rollingPrefills` | `Early cleanup sent`, `Rolling prefill sent` (0.1.11+) | guesses and rolling prefills in the dictation |
| `earlySentMs`                   | `Early cleanup sent` (`afterReleaseMs`)       | key release → last guess sent (`before`: before release) |
| `cleanupMs`                     | `CHATGPT_PLAN_SUCCESS`                        | whole cleanup call                               |
| `socketFailedMs`                | `ChatGPT socket failed, using HTTP` (warning) | the socket failed after this long, then HTTP ran |
| `toPasteMs`                     | `Streaming total processing`                  | key release → just before paste                  |
| `focusCheckMs`, `pasteHelperMs` | `Paste steps timing`                          | the writable-field check, and the paste (fit the text, wait for the last paste, clipboard, helper). After 0.1.69 also in `dictation-timing.jsonl` at every log level, with `pasteRestMs`; the three add up to `pasteMs` |
| `focusWindowMs`, `focusFieldMs` | `Paste steps timing` (0.1.79+)                 | the two programs of the focus check, which run side by side: the window in front, and the text field |
| `ffmpegWaited`                  | `dictation-timing.jsonl` only (0.1.79+)        | the recording took an FFmpeg that already waited |
| `pasteMs`                       | `Paste timing`                                | whole paste, seen from the renderer              |

The user's wait after release is about `toPasteMs + pasteMs`. Warnings, such as the socket fallback, also go to `userData/logs/errors.log` at any log level.

## 2. Offline lab with real recordings

The app keeps the user's recordings in `userData/audio/*.webm`. From the personal task folder (`S` is the scripts folder, `.claude/skills/measure-dictation-speed/scripts` in the repo):

```bash
vp env exec node $S/common.cjs                     # keys readable? token minutes left
vp env exec node $S/convert-recordings.cjs 30       # newest 30 recordings -> audio-real/*.wav
vp env exec node $S/reference-text.cjs              # batch transcription -> ref-real.json
vp env exec node $S/run-live.cjs results-1.jsonl 1200,800,480   # live runs, ~13 min for 30 files
vp env exec node $S/run-live.cjs results-2.jsonl 1200,800,480   # second pass, to see the noise
vp env exec node $S/analyze-live.cjs results-1.jsonl results-2.jsonl
```

- `run-live.cjs` runs in the background well: start it in the background and wait for it, do not poll.
- Mistral's text is almost the same on every run, but its speed changes during the day. To test a new delay, run it next to one baseline (1200) in the same pass, and reuse old results for accuracy. Each delay costs about 4 minutes for 30 files.
- `analyze-live.cjs` prints, per delay: release-to-done time, word errors against the batch text, first-3-words accuracy, the most an early send can save, and the lag rule's hit rate and saving. `--show-diffs` prints the first words where delays disagree (private, see Rules).
- `mistral-live.cjs <wav> <delay> asis` streams one file and prints every delta with its time. Use a number instead of `asis` to cut the file at speech end and add that much silence (synthetic tests).
- The live runs do not send the dictionary (`context_bias`) or a mic warm-up the way the app does. Say so when you compare with the app.
- To try a new early-send rule, add it to `analyze-live.cjs` and replay the saved results. It costs no API calls.

## 3. Luna

For a failed Luna request, check `lunaFallback` in the cleanup outcome. Compare `lunaMs` and `localMs` (`qwenMs` up to 0.1.87) separately. The slow runner's 30 seconds include both. Test usage limits and lost sign-in with fake replies in `audioManagerLocalCleanup.test.js`. Do not exhaust a real plan.

For a local speech stall, use the socket loader in `cleanup-replay.cjs` with `parakeet: true` for reads and guesses. The default live replay uses Mistral and sends reads to more sockets. Count reads separately. Record socket number, request number, event types, relative times and sizes only. Replay final event times and chunk sizes through both socket versions with a fake clock. Test the overall and idle limits separately. Draft decodes are local GPU work. They do not count network requests.

For a timeout, check `cleanup-outcome.jsonl`. From socket send, compare `lunaFirstEventMs`, `lunaFirstTokenMs`, `lunaLastTokenMs` (timeout only) and `lunaRequestMs`. A status event can come before any text. Check `prefilled` before blaming a continuation. From the start of fallback, compare `httpHeadersMs` (includes token lookup), `httpFirstTokenMs` and `httpMs` (through completion or failure). HTTP must get `response.completed` before using the text. An absent time on an older build proves nothing.

Default cleanup without reasoning allows 6 s to the first text and between text chunks, up to 30 s from send. Keep these limits in the replay. A guess has its own 10 s limit. For an offline test, use saved first-token and end times with a fake clock and socket. Exclude early hits when subtracting speech time from cleanup time. Test silence, a reply that stops and a long reply that keeps growing. Report simulated waits separately.

- For a missing start, match `cleanup-outcome.jsonl` to the history save time (`created_at`, UTC). Check `errors.log` for `dropped_text`, prefill use and guess status. Replay the saved transcript both whole and split at the audio cut. Parakeet drafts already include finished words. A fresh replay cannot prove which request ran earlier.
- Test split wording with the real socket and `previous_response_id`. Check the first reply before HTTP can retry. Count missing starts separately and compare latency on pairs where both replies were complete. A reply with only the ending looks fast. Two successful replays missed a failure that happened 8 times in 15 runs.

- For vocabulary changes, test the saved raw text and make synthetic controls with nearby app names, literal sound-alikes, and unclear sentences. Run the same samples through each prompt and alternate the order. Save a fresh set for after tuning and count wrong replacements as well as fixes. Log only the score for saved dictations.

- To compare cleanup prompts on Luna and local Gemma together, reuse `bench/bench.cjs` and `bench/cases.cjs` in `+ai/accuracy-b-over-c-2026-12-13/` (synthetic targets and controls, plus recent real dictations). Gemma runs through the app's runner, spoken formatting and guard. It needs 2 GB of free GPU memory, so the dev app (whose runner holds it) must be closed first. Run Luna first while the token is fresh.
- `luna-prefill.cjs [rounds]` compares today's request with a prefill (first part sent with `generate: false`, then the rest). It needs a fresh ChatGPT token.
- `luna-transport.cjs` checks the ways a second (early) request can go: `response.cancel`, a second socket while the first is busy, and HTTP. It also needs a fresh token.
- The app's socket code is `src/helpers/chatgptResponsesSocket.js`; the request body is built in `src/services/ai/chatgptPlan.ts`. Keep a test's body the same as the app's (`instructions`, `store: false`, `service_tier: "priority"`, `reasoning: { effort: "none" }`).

## 4. Replay through the app's own code (the main test for a speed change)

This is the closest test to a real dictation without a mic, and it needs no help from the user. Use it to judge any change to the path after key release, and use it when the user asks you to test without them. The lab numbers in sections 2 and 3 are estimates: the lab predicted the early cleanup would save about 190 ms, and this replay found no gain, because the delay change and the prefill had already moved the baseline. So check every idea here before you keep it, and again after an earlier change lands.

How it works (`scripts/cleanup-replay.cjs`; add a new idea as a new mode):

```bash
# from the scratch folder; modes run one after the other on every file
vp env exec node $S/cleanup-replay.cjs audio-real 30 base,guess,guess-fast > results.jsonl
vp env exec node $S/analyze-replay.cjs results.jsonl
```

- Modes: `context` (as `guess`, with a fixed 500-character field before the cursor: the rules prompt goes to the sockets with `setPrompt`, and every read carries the field block, as the app does with a field context), `base` (prefill at release only), `guess` (the app since 0.1.11: cleanup guesses on the spare sockets from the start of the recording, plus a rolling prefill of the spares every `ROLLING_STEP` words, env, default 15), `guess-fast` (guesses at speech end + 630 ms instead of 880), `route` (local cleanup with ChatGPT signed in: up to 49 words go to the app's `LocalCleanup` runner with spoken formatting and the output guard; Luna only from 50 words, or once the live text passed 49 words before release; a failed or rejected local answer goes to Luna once).
- `route` needs the local model downloaded: set `LOCAL_CLEANUP_USERDATA` to the app's userData folder (the dev app's is `%APPDATA%/only-whispers-development`) and close the app first, since it starts its own runner from the same files. It imports two TypeScript files, so run it with Node 26 and tsx: `<node 26> --import file:///<repo>/node_modules/tsx/dist/esm/index.mjs $S/cleanup-replay.cjs ...` from the scratch folder (`vp env exec node` picks Node 23 outside the repo).
- `LUNA_CAP` (env, default 30) stops the run from sending more Luna requests (cleanups and guesses; prefills do not generate and are not counted). A run that would need more prints `skipped`, and the total is printed at the end. The older modes (`early`, `rolling`, `rolling-skip`, `rolling-early`) need the socket module from before 0.1.11: check out that version of the script and the module together.

- It loads the app's real module (`src/helpers/chatgptResponsesSocket.js`) with `Module._load` stubs: `./chatgptAuth` returns the token read from the app's store (never refreshed), `./debugLogger` does nothing. Deleting the module from `require.cache` gives a fresh copy.
- It streams a real recording to Mistral at real-time speed: a 50 ms chunk is sent once its audio has been heard (`t0 + (n + 1) * 50`), like the app's worklet. The file's end is the key release, and the real silence before it is kept.
- It calls the module in the app's order: `warmup()` at dictation start, the mode's steps while speaking (rolling `prefillTranscript(text, { rolling: true })`, `sendEarly()` guesses from a 50 ms loop), `prefillTranscript()` at release, then `createResponse()` when Mistral's final text comes. It measures release → cleaned text, and logs each guess's time (`guessMs`, negative = before release) and `firstTokenMs`.
- Code that lives in the renderer (the early-cleanup rule, the prefill text, the rolling rule) is copied into the script with the same constants. When you change those in `audioManager.js`, change them here too. A mode can try a rule before the app has it (the rolling prefill did).
- Each run reports `changed` (the mode did something different from base on that file), the prefill wait (`prefillWaitMs`, how long the cleanup waited for the prefill), `prefillMs` and `restChars` (how much text Luna still had to read).

Rules learned on 2026-11-01:

- Run each file once per mode, one run after the other, and turn the order of the modes on every file (the script does both). Never run the two at once: parallel requests slow Luna down (in the first try a miss came out 600 ms slower), which the app never does.
- Keep a control group: pairs where the mode did nothing (`changed: false`; `analyze-replay.cjs` prints them as "did nothing (noise)"). Their difference is the noise between two runs, about 100 ms. A gain smaller than that is not a gain.
- Do one cleanup before the first file, so later runs have a prompt to warm and prefill, like every dictation but the first after launch.
- The token lasts 60 minutes after the user's last dictation. Check `common.cjs` first; a pair of 15 s recordings takes about 35 s. 21 files of up to 30 s took about 12 minutes for 2 modes, so about 6 minutes per mode. If it is short, ask the user to dictate once.
- A network error (`ENOTFOUND api.mistral.ai`) must fail one file, not the run.
- Start it in the background and wait for it. Then run `analyze-replay.cjs <results.jsonl>`: it pairs every mode with base by file and prints the median difference, with the control group.
- Do not run it while the user dictates: both would send Luna requests at the same time and slow each other down.
- It leaves out the paste, the focus check, the dictionary and the mic warm-up. Check those in the app's logs (section 1).

## Testing app code changes

- Prove each test by breaking the code on purpose, watching the test fail, then restoring it. The early-cleanup tests (`test/helpers/audioManagerEarlyCleanup.test.js`, `test/helpers/chatgptResponsesSocket.test.js`) were checked this way: removing the trim, the timer clear or the exact-text check each failed a test. In 0.1.11 the same for: the guess loop stopping when the final text comes, one rolling prefill at a time, rolling prefills skipping the main socket, and a guess continuing its spare's prefill.
- `_finalizeStreamingRecording` clears the live text right after `provider.stop()`, before Luna starts. A test of a timer that must not fire late has to make `stop` slow, not the cleanup.
- `chatgptResponsesSocket.test.js` leaves idle timers running, so run it with `--test-force-exit` (as `pnpm test` does) or it hangs.

## Where the code is

- Mistral live session: `src/helpers/mistralRealtimeStreaming.js` (`STREAMING_DELAY_MS`, `language: "en"`, `context_bias`).
- Stop path and timing logs: `src/helpers/audioManager.js` (`Streaming stop timing`, `_finalizeStreamingRecording`, `Streaming total processing`).
- Luna sockets: `src/helpers/chatgptResponsesSocket.js` (warmup, prefill, cleanup guesses on 3 spare sockets, `createResponse`). The renderer calls them from `audioManager.js` (`_rollCleanupPrefill` and `_sendCleanupGuess` while recording, the prefill at release in `_finalizeStreamingRecording`) and `chatgptPlan.ts` (the cleanup request).
- Paste: the `paste-text` handler in `src/helpers/ipcHandlers.js` (`Paste steps timing`) and `src/hooks/useAudioRecording.js` (`Paste timing`).
