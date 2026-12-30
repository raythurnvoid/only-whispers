# Dictation speed: what we measured

Keep this file current. After each measurement, add or fix the numbers here, with the date, the number of runs and the setup. Mark old results that a newer test replaced. Never put the user's dictated text here.

## Gemma n-gram cache on Windows CUDA (2026-12-30)

On an RTX 4060 Laptop (8 GB), llama.cpp b13146 proposed up to eight tokens from repeated sequences and Gemma 4 E2B checked them. The 0.1.90 change applies only to Gemma on Windows CUDA. Keep automatic Flash Attention, the f16 cache and the existing batches. After priming, at most 173 prompt tokens remained. Plain Gemma spent a median 170 ms reading and 853 ms writing.

### Cleanup speed

The first 20 pairs used saved transcripts, with invented field text for half of each length group. Each runner sent the app's one-token startup request. Each timed request followed a rule warm-up. Times include validation and exclude loading, warm-up, speech recognition and paste. Plain ran first for half of the pairs.

| Words | Pairs accepted by both | Plain median / p90 | ngram-cache median / p90 |
| --- | ---: | ---: | ---: |
| 4–49 | 10 | 668 / 1,064 ms | 485 / 765 ms |
| 50–100 | 9 | 1,213 / 1,710 ms | 857 / 1,280 ms |

All 19 matched exactly. In the 99-word case L33, plain passed once. Both ngram-cache and ngram-simple copied an invented preceding sentence and failed validation. The ngram-simple test stopped there. In three fresh scored repeats per method, plain and ngram-cache always gave that same rejected answer. All six reused 2,220 prompt tokens and read 173. The prime itself read 2,226 tokens from scratch, whereas the first test restored 2,219 and read seven. At the split the copied token scored 92.69% plain and 86.48% with cache. The original scores are unknown. [Batch size can change scores](https://github.com/ggml-org/llama.cpp/blob/b13146/tools/server/README.md#L554). Neither the cause nor the everyday rejection rate is known.

Three further field pairs (8, 37 and 95 words, cache first) all passed. Two matched exactly. One dropped a filler and corrected grammar without changing meaning. Median / p90 fell from 1,050 / 1,749 ms to 756 / 1,230 ms. RAM fell below the test limit before the fourth plain answer. Across the 22 accepted pairs, ngram-cache was faster every time, with a median reduction per pair of 30.5%. This excludes rejections, unpaired answers and score runs.

### Long sessions

[The runner](https://github.com/ggml-org/llama.cpp/blob/b13146/common/speculative.cpp#L2830-L2879) resets its token counter on each request but keeps the table until exit. Never set a lookup cache path. The current arguments keep n-grams in memory only. Replaying both ten-request blocks matched the recorded drafts and accepts on all 20. Each block started with the same history prefix, separate from the tests. History used 80 saved Gemma answers then 520 saved final texts as substitutes. Simulated model steps count output tokens minus accepted draft tokens.

| Prior cleanups | Sequence keys / continuations | Accepted / drafted | Steps | JS lookup / draft (µs) |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 0 / 0 | 977 / 1,706 | 344 | 0.69 / 4.76 |
| 100 | 25,994 / 34,982 | 957 / 1,995 | 364 | 0.70 / 4.97 |
| 300 | 41,354 / 57,267 | 951 / 1,983 | 370 | 0.72 / 5.52 |
| 600 | 61,958 / 87,288 | 944 / 2,020 | 377 | 0.68 / 6.40 |

Counts are before the test block. Times are median JavaScript batch averages per token lookup and per draft of up to eight tokens on a table after the history and 20 tests. They do not measure C++ or GPU time. Assuming 320 bytes per key and 40 per continuation gives about 15 MiB at 300, an estimate only. Steps rose 7.6% at 300. That triggers a restart after five quiet minutes. A busy runner can exceed 300.

Keep the startup request and warm the rules during speech. The five first-request losses below were measured without those steps. In one installed session all 21 requests found Gemma ready. The first took 146 ms. Avoid starting cleanup on an unfinished draft. In 18 earlier replays of six 27-second recordings only two last pause drafts matched the final text, both for the same recording. A wrong guess can occupy the only slot and compete with Kiita.

The app's CUDA runner passed two synthetic cleanups with ngram-cache. A deliberately invalid option on the next start led to one plain startup and a successful cleanup.

## Gemma up to 100 words (2026-12-30)

Windows, RTX 4060 Laptop, 0.1.88. On 150 recordings, the first attempts had 42 meaning errors with Gemma and 41 with Luna, counting the original text if cleanup failed. On 142 pairs accepted by both app checks, each had 38 errors. Gemma finished first 137 times and saved a median 766 ms from transcript ready to checked answer. All five losses were the first request after a runner start. These times exclude startup, opening sockets, speech recognition and paste.

At 50–99 words Gemma won 37 of 42 accepted pairs and saved a median 762 ms. Each model had 14 meaning errors in those pairs. No recording had exactly 100 words. The user chose Gemma through 100 final words for speed. The old 50-word switch came from Qwen.

When both are available, Luna starts reading at 76 live words. Of 1,925 saved recordings with duration, 230 had at least 76 words. The shortest of those lasted 23.2 s. The fastest average was 104 words in 30.8 s. Wait 15 s instead of 10 s for the first Kiita draft. This leaves about 7.5 s at that average speed. There are no saved word times to rule out faster bursts.

## Gemma 4 E2B replaces Qwen 3.5 4B (2026-12-29)

The user decided to switch without a new comparison. What we know is from the test of 2026-12-27 below, 60 tuning requests and a smoke test. RTX 4060 Laptop, b13146, the app's own path beside the open app.

- **Thoughts:** none and no cut answer in 57 cleanups with `--reasoning-budget 0`.
- **The greeting in the field:** repeated in 11 of 12 cases before. An example turn with "Hi Tom, " lowered it from 10 to 7 of the same 10. `trimCopiedHead` cuts the rest, but only an exact copy of two or more words. It also cuts when the greeting ends with a period.
- **Card memory:** about 1,650 MiB with CUDA, so the app asks for 2,048 MiB (3,072 with Qwen).
- **Smoke test, 10 invented dictations through the app:** all 10 texts were right after the app's own fitting. CUDA 445 to 884 ms (6), Vulkan on the RTX 4060 289 and 617 ms (2), CPU 13.8 and 18.1 s (2, from the start of the cleanup, four threads). Gemma repeated the greeting in 1 of 3 (cut), and added words from after the cursor in 1 (cut by the older `trimCopiedTail`). On the CPU, free RAM fell by about 3 GB.
- **A PC with two graphics chips:** `pickGraphics` takes the one with the most free memory. On this laptop that is the slow Intel chip with shared RAM (31 s for the first request, test failed), not the RTX 4060. This rule is from 2026-12-23 and also counted for Qwen. This laptop uses CUDA, so only a PC without CUDA cleanup can have this problem. Not fixed.
- **Not measured:** accuracy against Qwen with one request for instructions, speed with the app closed, a nearly full card, the RAM limits (3 and 3.5 GiB, still those of Qwen), tokens per word on slow computers, a real Mac or Linux computer, AMD and Intel cards.
- Scripts and logs: `only-whispers-+personal/+ai/gemma-release-2026-12-29/`.

## One Qwen request with custom instructions (2026-12-27)

The user decided to delete the second request and its check. Now one Qwen request cleans the text and applies the saved instructions. RTX 4060 Laptop, b13146 CUDA, 4B IQ4_XS, temperature 0, the app's own path. 58 model calls, no reruns. All texts are invented.

24 dictations with 4 lists of generic rules, locked before the first run. "Two requests" is 0.1.83 with the app closed. "One request" ran next to the open app, so the times only show the direction.

| | Two requests | One request |
| --- | --- | --- |
| Fully right, the model's own answer | 13 of 24 | 11 of 24 |
| Fully right, the pasted text | 6 of 24 | 11 of 24 |
| Single rules followed, the model's own answer | 41 of 55 | 42 of 55 |
| Single rules followed, the pasted text | 18 of 55 | 42 of 55 |
| Rules applied where they did not fit, the model's own answer | 2 | 2 |
| Rules applied where they did not fit, the pasted text | 1 | 2 |
| Dictations with lost or changed words, the model's own answer | 3 | 2 |
| Dictations with lost or changed words, the pasted text | 0 | 2 |
| "Um" or "uh" left, of 6 that had one (not in the locked grading) | 0 | 3 |
| Median time | 1,252 ms | 607 ms |

- **The pasted text follows more rules, but wrong words now reach the user.** The old check refused 14 of the 24 answers, also right ones: it refused 13 of the 24 correct texts written by hand. The checks that are left, the same as for Luna, did not catch these: Qwen turned "February 2027" into "20 February 2027", dropped "To set up the project" before a list and split "Hi Professor Lane" into two lines.
- **The instructions must also stand after the transcript.** With only the system prompt, 3 of 10 other dictations passed the checks (4 by eye). With the instructions repeated at the end, 7 of 10. Weak spot of the repeat: a single command became a bullet and lost "Run".
- **With text around the cursor**, 10 dictations: 7 right after the paste fit. One time format, one question mark and one list were missed. In that list, "order the paint", "book the van" became "Order the paint book, the van". No field text was copied.
- **A dictation of only "new line" or "new paragraph"** leaves Qwen no words. With instructions it answered nothing in 2 of 3 runs and "There are no words in the transcript to clean." in one. The old check still runs for this case, so the raw text stays.
- **Longest dictation that fits 4,096 tokens**, with the most field text (900 characters): 806 words without instructions, about 660 with 300 characters of instructions, 362 with 1,500, and 251 with 50 Dictionary words too. Without field text and with 1,500 characters: 978. A longer one stays raw. Before, the instructions fitted up to 678 words, and up to 806 the clean text without them was kept.
- **`--cache-ram 1024` still has room** (calculated, not measured). Instructions make both kinds of requests longer, but there are still two. An old prompt takes about 246 MiB plus 32 KiB per token, so at most 374 MiB at 4,096 tokens. Two of them and the first small request need about 900 MiB.
- **Not measured: a CPU with instructions.** It has no early load, and the saved rule files don't fit a request with instructions. Reading the field rules alone took 33 s (median) on 4 CPU threads, and the limit is 30 s. A timeout stops the runner, and the next start has read nothing. So with text around the cursor every dictation can stay raw, not only the first. Without it (16 s) it can still work. Before, with an empty Dictionary, the saved rules fitted the first request, and its clean text stayed.
- Scripts and results: `only-whispers-+personal/+ai/one-cleanup-call-2026-12-27/`.

## Gemma 4 E2B against Qwen 3.5 4B (2026-12-27)

App 0.1.83 with two requests for instructions, RTX 4060 Laptop, b13146 CUDA, temperature 0, the app's prompt unchanged. Gemma 4 E2B IT Q4_K_M, Qwen3.5-4B IQ4_XS. One run each.

- **Normal cleanup, 157 spoken recordings with Kiita text:** clear errors in 32 before cleanup, 35 with Qwen, 35 with Gemma. For 4 to 49 words, 491 ms with Qwen and 412 ms with Gemma (median of 128 pairs, app running).
- **Saved instructions, the same 24 dictations as above:** fully right 13 with Qwen and 13 with Gemma. Single rules 41 and 45 of 55. Both requests took 1,252 ms and 788 ms (median, app closed). Gemma was not tested with one request.
- The 6 older tasks with several rules were used to change the prompt on 2026-12-22, so they are not unseen. Do not use them to compare models.
- **Text around the cursor, 48 cases (12 dictations in 4 places), judged on the pasted text:** 47 right with Qwen, 30 with Gemma. Gemma wrote its thoughts first and was cut off in 7 (fixed by `--reasoning-budget 0`, checked on 12 calls), and repeated the greeting in the field in 11 of 12. Cutting such copied words from the saved answers gives 47, but that rule was written after seeing them. Median 472 ms and 402 ms, private memory 4.1 GB and 2.8 GB.
- Scripts and results: `only-whispers-+personal/+ai/gemma-qwen-2026-12-27/` and `gemma-qwen-instructions-2026-12-27/`.

## Late mic after a break (2026-12-24)

Laptop with built-in speakers and mic, Windows 11, Electron 41. After 30 s of silence Chromium closes the speakers. The next beep opens them again, and Chromium opens one sound device at a time. The app asked for the beep first, so the mic waited behind the speakers.

The user's own log, 134 starts before the change, median / p90 / max in ms from the mic request to the open mic:

- Break under 30 s (67 starts): 141 / 387 / 769
- 30 s to 1 min (9): 621 / 1,502 / 1,502
- 1 to 5 min (26): 737 / 1,381 / 5,573
- 5 to 30 min (18): 904 / 1,596 / 1,678
- Over 30 min (14): 925 / 3,679 / 4,496

Now the mic goes first after a break, and the beep comes with the first sound from the mic. The level meter runs without the speakers, or the bars would wait for them too. A hidden test window copied the app's sound calls and played a beep that nobody can hear. It never saved sound.

Eight rounds, each with all versions in another order, after a 36 s break and mostly on a full PC. Medians in ms after the hotkey, fastest and slowest in brackets:

| Version | Mic hears | Bars move | Beep heard |
| --- | --- | --- | --- |
| Before | 707 (379-1,009) | 974 (565-1,302) | 684 (413-794) |
| Before, level meter without the speakers | 724 (459-825) | 748 (483-850) | 695 (497-788) |
| Now: mic first, beep with the first sound | 120 (80-192) | 143 (103-243) | 783 (606-971) |
| Mic first, beep right after the mic request | 683 (465-973) | 707 (488-1,039) | 684 (505-950) |
| Mic first, beep when the mic is open | 155 (81-273) | 182 (104-295) | 913 (584-1,198) |
| Beep from its own Windows process (7 starts) | 292 (245-533) | 316 (273-560) | 733 (683-799) |
| Speakers kept awake, old order and meter | 114 (52-183) | 371 (267-440) | 119 (106-126) |

Other breaks and the stop beep, same window, alternating before and now. Median (fastest to slowest). "Mic hears" is the first sound from the mic. By day only the time until the mic was open was measured: 918 (586-1,351) before and 166 (69-1,249) now.

| Case | Starts before / now | Mic hears | Bars move | Beep heard |
| --- | --- | --- | --- | --- |
| Break of 9 s | 9 / 10 | 184 (73-269) / 180 (57-776) | 510 (236-741) / 208 (80-686) | 118 (108-136) / 119 (100-134) |
| Break of 36 to 40 s, full PC by day | 11 / 21 | - | 1,401 (815-1,733) / 236 (132-1,463) | 777 (615-1,455) / 1,036 (735-2,535) |
| Break of 90 s | 3 / 3 | 728 (576-1,030) / 357 (342-1,419) | 962 (825-1,228) / 364 (356-1,339) | 738 (531-1,047) / 1,040 (994-2,568) |
| Stop beep after a 40 s dictation | 5 / 5 | - | - | 334 (309-367) / 118 (113-124) |

So after a break the mic hears about 590 ms sooner, and the beep comes later: about 100 ms with some free processor time and about 260 ms on a full PC. There, 7 of 21 starts beeped more than 1.5 s after the hotkey, and 0 of 11 before the change. After a 90 s break it was 1 of 3 and 0 of 3. Breaks over 90 s were not measured at normal priority. Before, the beep could come up to 215 ms ahead of the mic. Now the mic always heard before the beep.

Where a late beep loses its time (15 starts on a full PC): the mic opens after 69 to 584 ms, its first sound and the near-silent tone take 46 to 314 ms more, and then the speakers need 571 to 2,051 ms. The 1.5 s limit counts from the open mic and covers only a mic without sound. No measured start reached it. It does not limit how long the speakers take, and no order of the two devices made them faster. Only speakers that stay awake between dictations did.

What we learned:

- The speakers need about 0.3 to 0.7 s to open, also outside Chromium. The first device in the queue is fast and the other one waits.
- Other Chromium sound settings (`latencyHint` playback or 500 ms, an audio element) opened the speakers no faster. The default took 640 ms (551 to 1,028) and playback 655 (553 to 779), 6 starts each.
- Asking for the mic 20 ms before the beep did not help. The order can still turn around.
- Opening the speakers with near silence when the mic opens, before the first sound, did not bring the beep forward: 1,061 against 905 with the change and 835 before it (4 starts each).
- Chromium makes the first 11 ms of a cue before the speakers start to open, and plays them even after a cancel. The user would hear a tick (4 of 4). When the app is blocked for 100 ms at that moment it is 96 ms, so 20 ms of near silence first still ticked (2 of 2). Now a short near-silent tone opens the speakers. The notes follow when it has ended, since nothing is made ahead then.
- That left one gap. Sound needs about 0.1 s from the app to the speakers, so a cancel 14 to 40 ms after the notes were added still let a cut-off tick through, about 0.1 s after the cancel (6 of 6). Before the change the whole beep played (3 of 3). `stop()` on a note can't call that sound back, but `suspend()` on the audio context drops it. It also closes the speakers, so the app does it only when the start had to open them. With the app's own beep file, on a full PC: silent in 5 of 5 cancels just after the notes, 5 of 5 right when they were added with the app blocked for 100 ms, and 5 of 5 before them. A second start 0.2 s after the cancel beeped in 4 of 4.
- The Windows level meter holds its last value for about 85 ms. A "93 ms sound" was 5 ms of a note.
- The old level meter kept the speakers open during the whole recording, as a side effect. Chromium does not close them for a context whose analyser leads nowhere. Without it they closed 30 s after the start beep, and the stop beep took 884 and 544 ms. Now a constant level that nobody can hear (0.000001) keeps them open from the start beep to the end of the recording.
- Two other ways to keep them open failed. A meter that moves to the speakers after the beep (`setSinkId`) did not stop them from closing. An analyser that leads nowhere in the beep's own context can't be undone: the speakers stayed open for good after the recording. A unit test can't see this. Watch the Windows sound sessions.
- An inaudible sound that never stops, also between dictations, would keep the speakers open and make every start fast. Windows' `audiodg` then uses 6.7% of one core instead of 0%. We did not build it. The user does not want speakers that stay open for 5 minutes after a dictation (2026-12-25).
- The level meter without speakers runs on a timer that skips time on a busy PC: up to 4,469 ms after 75 s with every core busy, but in many short gaps. The check for silence was skipped when the meter was more than 250 ms behind in all. Now only the longest gap counts, since many short ones can't hide a word. Four recordings of 90 s with both clocks at once, on an 80 to 94% busy PC: a meter on the speakers was 205 to 1,290 ms behind after 10 s, so the old app skipped the check in 3 of 4, at 10, 40 and 90 s. Without speakers it was 145 to 464 ms behind after 90 s, with a longest gap of 28 to 97 ms. The window reads the meter with a 100 ms timer. That timer was at most 48 to 68 ms late in three of the recordings and 859 ms late once in the fourth. A read more than 250 ms late skips the check too, since it can hide a short word. So the check runs in 3 of the 4. On a 100% busy PC it was up to 2,513 ms behind after 40 s, with a longest gap of 34 to 150 ms (5 runs). In 1 of 10 short recordings there the longest gap was 282 ms. We did not measure late reads in those runs.
- What a silent recording gives when the check is skipped (made-up noise of 10, 40 and 90 s, below the silence level): Kiita wrote nothing in 36 of 36, also with ten dictionary words. Parakeet wrote a short Spanish sentence in 1 of 18, which the app would paste. An empty text shows the same "no audio" message as the check, but also saves a failed item in the history.
- The mic buffer in front of the level meter holds six blocks of 10 ms (Chromium source). So the bars show sound that is at most about 60 ms old. The 400 ms pause check of the live text can be off by about 0.1 s. It only decides when a draft starts, and a cleanup guess counts only for exactly the same text.
- A test window at low priority waits 4 to 16 s on a full PC. Measure at normal priority.
- When another program plays sound, Windows keeps the speakers awake and the numbers change. The Android emulator does this. Start it with `-no-audio`.

The beep in the recording: 24 generated clips (12 sentences, 12 of one to three words), with the beep mixed in at 10 moments and 2 levels, through the app's own beep search and then the speech model.

- Kiita: words under the beep stayed right, also when the beep was not removed (same text as without a beep in 48 of 48 clips). Over all 480 clips, 6 sentences had "a" for "the" and 3 one-word clips came back empty. All 9 had the first word after 4 s or more of silence or are the same unsure sentence, and the clips without a beep gave the same mistakes.
- Parakeet: 0 of 98 words wrong under the beep, and the short clips gave the same text as without a beep.
- A mic that starts 0.6 s late loses the first word or two: 27 of 98 words wrong in the sentences and 18 of 22 in the short clips (Kiita).

A recording with only the start beep, no words (2026-12-25). Generated noise and beeps, no real room. After a break the beep now comes 0.5 to 1 s into the recording. Before, it started about when the mic opened, so a release that early left almost no recording.

- Whole beep, 150 clips: Kiita wrote nothing. Parakeet wrote "Okay." or "Yeah." in 6, all 1.5 s long and all among the 51 where the app did not find the beep. With the beep muted: 0 of 99.
- Beep cut by the release, 72 clips: the app never finds it. Kiita wrote "Okay." or "Oh." in 6, only with a very loud beep. Parakeet wrote a word in 33. Short words said before a cut beep stayed right on both (12 of 12 clips each at 2 levels).
- Not built: also muting a lone first note at the very end. It found a beep cut after 60 ms or more in most clips without a strong echo, but none with one, and it changed nothing in 963 pieces of generated speech. The beep's known play time would be a better base.
- Live Mistral gets the beep unmuted. Not tested.

Not measured: Bluetooth, a USB headset, macOS and Linux.

The first live Mistral dictation after an app start lost its first 0.2 to 0.7 s (3 runs: 672, 320, 220 ms). Its 16 kHz sound context was made after the mic opened and waited for the speakers. Now the app makes it when it loads the key. Checked with the app's own recorder code, Chromium's made-up mic and a made-up Mistral socket: no real mic and no call to Mistral.

- Sound that had not reached the socket after 3 s, on a PC at 96 to 100% (up to 50 ms of it is only the last unsent piece). Before: 5 runs, 150 to 980 ms, median 200. Now: 12 runs, 11 at 20 ms or less and one at 320 ms. That one came after the speakers had closed, as before every later dictation.
- 40 s on a quiet PC: 510 ms lost before, 20 ms now, and in both nothing more after the start.
- The early context opens the speakers without a sound for 30 s at each app start. Then Chromium closes them, and the context costs 2 to 3% of one of the 16 logical processors here. Before, that cost began with the first live dictation.
- Tried and dropped: the same context without the speakers (`sinkId: { type: "none" }`). It then runs on a timer. With 4 busy programs on 4 processors it lost 630 ms during 40 s, a bit at a time, where the context with speakers stayed at 50 ms. It also let the speakers close after 30 s, so the stop beep had to open them again.

## Qwen's memory on NVIDIA (2026-12-25)

Now `--cache-ram 1024` on NVIDIA. Before, `llama-server` kept its default history of old prompts in normal memory, up to 8 GiB. The other runners use `--cache-ram 0`.

Setup: b13146 and 4B IQ4_XS with the app's NVIDIA arguments, but on the processor only (`-ngl 0`, no CUDA files) on a busy Windows laptop. Made-up texts. Each dictation sends the early request with `ok` and then the real one. One run per row. Private memory was 773 MiB after the start.

| History | Kinds of requests, one after the other | Dictations | Growth, MiB | Rules read again at each change |
| --- | --- | --- | --- | --- |
| Default | Field, plain | 16 | 542 to 578, flat from the 2nd | No (13 tokens) |
| Default | Field, plain, about the size of saved instructions | 12 | 831 to 867, flat from the 5th | No |
| `--cache-ram 1024` | Field, plain | 4 | 543 to 579, flat from the 2nd | No (13 tokens) |
| `--cache-ram 1024` | The same run, then 6 tiny ones, each different | 6 | 934 at most | - |
| `--cache-ram 512` | Field, plain | 10 | 578 once, then 290 to 377 | Yes: 1,617 tokens for field, 516 for plain |
| `--cache-ram 0` | 3 field, 4 plain, 3 field | 10 | 106, flat from the 1st | Yes: 1,617 for field, 1,000 for the first plain |
| Default | Field, one more Dictionary word each time | 4 | 259, 580, 902, 1,223 | Yes, the rules are new |

- **Normal use stays flat.** The server saves the old prompt when the kind of request changes, and takes it back when that kind returns. So it keeps one for each kind: 151 MiB for the tiny first request and about 280 to 320 MiB for a field or plain one. On a PC with an RTX 4060 the installed app grew by 568 MiB in 5 hours with 2 Qwen dictations, and by 584 MiB in 22 hours with 28.
- **A smaller history does not keep the speed.** With 0 and 512 the server reads the rules again at each change between field and plain. With 1,024 it does not.
- **Each new Dictionary word leaves an old field prompt behind**, about 321 MiB. With the default, that went on until the runner restarted or the history reached 8 GiB, after about 25 changes. The Dictionary is part of the rules, so no later request can use the whole old prompt. A limit of 1,024 MiB has room for the three kinds above (760 MiB at most). At the limit the server dropped its oldest prompt first, 3 times, and the history stayed at 912 MiB or less. Very long instructions or a very long Dictionary were not tested.
- Not measured: the time on the card. A change between field and plain would mostly cost time while the user speaks, since the early request reads the rules.

## Where the paste time goes (2026-12-24)

RTX 4060 laptop PC, i9-14900HX, 51 to 75% CPU busy with a film render. Median / p90 in ms. The checks ran on the real desktop without asking for field text. "Old" is `windows-text-monitor` with COM's single-threaded mode (up to 0.1.69), "new" is the same source with `COINIT_MULTITHREADED`, run in turns. The app's log has 337 pastes from 21 to 23 Dec, all with the old one: 473 / 703. A paste within a minute of the last one took 475, a later one 473.

| Step | Old | New | Runs each |
|---|---|---|---|
| Whole check after 10 s of rest | 289 / 1893 | 82 / 266 | 24 |
| Whole check after 25 s of rest | 324 / 423 | 76 / 132 | 24 |
| The same while builds and tests ran | 391 / 797 | 101 / 707 | 24 |
| Whole check, one right after the other | 245 / 399 | 67 / 129 | 40 |
| Window program (`--detect-only`) | 30 / 80 | 31 / 87 | 40 |
| Field program until its answer | 154 / 260 | 58 / 117 | 40 |
| Field program until it has closed (the app waits for this) | 241 / 393 | 62 / 122 | 40 |

| Rest of the paste | Median / p90 | Runs |
|---|---|---|
| Clipboard save and write, text | under 1 / about 1 | 20 |
| Clipboard save, 1920x1080 or 3840x2160 picture | 27 / 32, 139 / 227 | 20, 8 |
| App's 10 ms wait before the paste helper | 15 / 16 | 40 |
| Paste helper until the keys are sent (has a 10 ms sleep) | 32 / 47 | 40 |
| Paste helper from the keys until closed (has a 20 ms sleep) | 33 / 35 | 40 |
| The last three together | 83 / 97 | 40 |

- **The slow part was COM's single-threaded mode in `windows-text-monitor`, not the program start.** Medians per check in a new program: start 28, COM setup 97, accessibility object 11, focused element 24, and 91 from the answer until closed. With `COINIT_MULTITHREADED`: 25, 1, 8, 19 and 4 (40 alternating runs each). Microsoft's guide asks for this mode in accessibility clients. Changed after 0.1.69.
- The app runs this program at recording start and again at the paste, and the median recording is 9 s. So the row with 10 s of rest is the closest to a real dictation. The new one was faster in 23 of 24 pairs there, in 24 and 20 of 24 after 25 s, and in 40 of 40 without rest.
- A check over 2 s meant no paste (the app's limit then, 5 s since 2026-12-24). In all 118 pairs that was 3 times the old one and 2 times the new one, all in the two runs where other work ran on the PC too. The change does not remove these.
- **The limit is 5 s now.** On a full PC a check needed 2,029 ms, and the text was not pasted. The log said `"answer": "timeout"` at the step `probe`: the field program had not answered yet when the app stopped it. So more time can help there. We don't know how long that check would have needed. With `"no_element"` at about 2 s more time would not help, since Windows' accessibility service gives up on a program after 2 s by default (Microsoft's docs, not tested).
- The old check plus the last three steps gives 372 after 10 s of rest and 474 on the busier PC. The log says 473. So the PC's load explains the gap at least in part.
- One check in a program that is already open takes 7 / 29 (30 runs), and 6 / 27 after a wait of 20 s (20 programs). An open program would save about 60 ms more. Dropped: not worth the extra code.
- Since 16 Dec (b6854beb) the app waits for the program to close, not only for its answer. With the old mode that added about 90 ms to each paste, with the new one about 4.
- The read at recording start uses the same program: 433 / 747 (491 reads in the log, old mode). It runs while the user speaks.
- Same answers, old against new, with the real focus on own windows with made-up text (Win32, WPF, a WinUI-style XAML island, an Electron page): 151 of 152 checks had the same lines, also the text around the cursor. The other one ran right after the page opened (next point). The watch after a paste gave the same lines in 23 of 27 fields. Three others are password fields, which it no longer reads on purpose, and one was the first field of a new page.
- **The first check in a Chromium program finds no field.** Old 1 of 15 found it, new 0 of 15. One second later both found it in 12 of 12. See the next section.
- `dictation-timing.jsonl` now splits `pasteMs` into `focusCheckMs`, `pasteHelperMs` and `pasteRestMs`. Next: compare real pastes before and after the change.
- Scripts and raw data: `paste-faster-2026-12-24/phase1` and `phase2` in the personal folder.

## The first check in a Chromium program (2026-12-24)

Chromium builds its accessibility tree only after somebody asks. Until then the paste check finds no field and nothing is pasted. Own Electron pages with made-up text, the app's own check code. The PC was busy (often 100% CPU, 0 to 20 GB of memory free), so compare only rows of the same table.

- **It sleeps per program, not per page.** After one question to a program, the first check in a second window found the field in 8 of 8, also in a window opened later. A tab that was in the background at that time sleeps until it is shown: right after that 0 of 8, then found within 190 to 340 ms (3,018 elements). Chromium's source says the same, and that a tab hidden for 5 minutes can fall asleep again when more than five others were hidden after it.
- A normal dictation asks the front window at its start (never for the voice assistant or a plugin). So the gap is left when the user ends in another Chromium program that nobody asked since its start, or in a tab shown just before, and for paste-last there. A very short dictation adds a rare case: 28 of 341 pastes came within 3 s of that first question, but it only matters in a program that slept until then and on a very big page.
- Real focus, old code: a dictation that starts in another window found the field on 0 of 16 pages, the first check on a small page on 3 of 96.
- In the log: 1 refusal in 44 pastes since 0.1.63 (when the reason was added). It started in T3 Code and ended in Edge: `not_editable` after 671 ms. Edge had been asked 44 times since its start, so it was more likely a real "no field" than a sleeping page.

Time from the first question until the field shows, asked again and again with the real focus, and how many pages each limit after the first "no" would find (counted from the same rows):

| Elements on the page | Median / p90 / worst ms | 300 | 500 | 700 | **900** | 1,200 | Whole 2 s | Pages |
|---|---|---|---|---|---|---|---|---|
| 18 | 227 / 1,064 / 1,091 | 16 | 16 | 16 | **16** | 16 | 16 | 16 |
| 1,018 | 218 / 838 / 838 | 8 | 8 | 8 | **8** | 8 | 8 | 8 |
| 3,018 | 516 / 1,011 / 1,011 | 6 | 6 | 6 | **8** | 8 | 8 | 8 |
| 6,018 | 1,007 / 1,358 / 1,358 | 0 | 1 | 7 | **8** | 8 | 8 | 8 |
| 12,018 | 2,977 / 3,346 / 4,761 (2 never in 2.5 s) | 0 | 0 | 1 | **1** | 1 | 12 at most | 16 |

- **So the app asks again for 900 ms.** It is the shortest limit that finds every page up to 6,018 elements, and 1,200 finds no more. Very big pages mostly stay refused, see the next table.

Old and new code in turns, real focus, each page asked for the first time, median CPU 100%. A row does not count when less than 3 GB of memory was free right before or after it, or when one question took over 2.2 s. The rule was written before the run. It dropped 5 of 305 rows (2 old, 3 new), and without it the picture is the same.

| Page | Old found | New found | New, median / p90 / worst ms |
|---|---|---|---|
| 18 elements, a dictation from another window | 0 of 16 | **16 of 16** | 207 / 235 / 443 |
| 18 elements, paste-last | 0 of 16 | **16 of 16** | 234 / 1,737 / 1,794 |
| 1,018 | 0 of 8 | **8 of 8** | 271 / 894 / 894 |
| 3,018 | 0 of 12 | **12 of 12** | 523 / 545 / 585 |
| 3,018 inside an iframe of another site | 0 of 8 | **7 of 8** | 465 / 1,006 / 1,006 |
| 6,018 | 0 of 12 | **11 of 12** | 1,416 / 1,712 / 1,720 |
| 12,018 | 0 of 12 | **2 of 12** | 2,321 / 2,618 / 2,618 |

- In the two refused pages below 12,000 elements, one question hung 0.9 and 1.4 s while the page woke up, past the 900 ms. Asking for the whole 2 s found 3 of 8 very big pages.
- **The price is a later "no".** A real "no text field" in a Chromium window (no field, a button, a password and a read-only field, 8 each): 85 / 144 / 1,024 before, 1,636 / 1,878 / 2,038 now. None of them got a "yes". Measured earlier without the focus, also at 100% CPU: 179 / 229 before and 1,139 / 1,257 now. Until then the text is not on the clipboard yet. Other windows and terminals pay nothing.
- **No answer says that a page is awake, so the app can't stop asking earlier.** While it sleeps, the focus is on a `Pane` that can't take the focus. A page without a field then shows its `Document`. But with the text field in an iframe, the outer `Document` comes first too, the same in every value we read: in 11 of 16 pages, for 0.5 to 0.8 s with 3,018 elements in the frame. Stopping there would refuse a real text field. Only a focus on a button could be a safe sign.
- Scripts and raw data: `paste-faster-2026-12-24/chromium` in the personal folder.

## A paste while the hotkey is held (2026-12-24)

The paste helper lets go of the held keys, sends Ctrl+V and presses them again. The real helper and the real key listener on GitHub's Windows Server 2022 and 2025, with keys sent by a test program. Half of the runs on each system.

| Ctrl+Win held with key repeat, random moment | Listener says "let go" too early | Text lost |
| --- | --- | --- |
| Before | 972 of 972 | 16 of 972 |
| Helper marks its keys, listener skips them (kept) | 0 of 972 | 11 of 972 |
| The same, and all keys in one `SendInput` call | 0 of 972 | 11 of 972 |

- One `SendInput` call does not help: a key repeat still gets between the keys. It opened the Start menu 0 times, the other two 6 times each.
- With the kept version, 300 of 300 runs over 14 other cases were right (such as Ctrl+Shift in a terminal, Ctrl+Shift+F9, F9, Ctrl+Alt, right Ctrl, and no key held). Before, Ctrl+Shift+V in a terminal also started a Ctrl+Shift hotkey with no key held (20 of 20).
- In the log, 2 of 353 pastes had a press during the paste. One cut the recording, and the other very likely locked it.
- Scripts and raw data: `paste-hotkey-2026-12-24` in the personal folder.

## Luna failures (2026-12-23)

Fake clock, five runs per case before and after. No live model calls. We replayed the old usage limit delay with a 600 ms socket error and HTTP failures after another 1,300 to 2,000 ms. Time to raw text was 2,200 ms median and 2,600 ms p90. Time to start Qwen is now 600 ms for both. These are simulated waits. They exclude Qwen's own time. Only the plan limit skips HTTP. Offline, server and sign-in errors still allow a retry with a fresh login.

## How much fits in 30 seconds (2026-12-23)

For warm 4B field cleanup on four CPU threads, 49 and 100 words took 12.88 and 22.05 s on the slower Linux host (EPYC 7763, three per length). On the other Linux host they took 8.86 and 15.70 s (EPYC 9V74, six per length). Extending that line gives about 144 and 207 words in 30 s. These are estimates. We measured only up to 100 words at these fixed lengths.

The app estimates 1.4 tokens per word including time to read, plus 10 for field JSON. The plain wrapper adds seven words. At 7.4 and 9 tokens/s the app will try about 144 and 178 English field words with a full 30 s left. This leaves extra room on the faster machine. The estimate can miss in either direction. A wake or a different language changes the result. Without a speed sample the app tries the request. An actual timeout stops the runner and starts the retry delay. A predicted skip leaves it available.

Use 3.5 GiB available on Windows and Linux and 3 GiB on Apple Silicon for the new runners. The Mac below ran with 3.1 GiB available. The graphics check stays at 3,072 MiB free on the device.

## Memory and the graphics test on CPU (2026-12-23)

Runs 51429105372, 51430362148 and 51430535886 used b13146, 4B IQ4_XS and the real LocalCleanup requests. On Ubuntu with four threads, both 50-word graphics test requests returned all words with a normal stop in 14.29 and 14.61 s. Only the test script allowed this long. No GPU ran.

On separate Linux hosts, 20 alternating plain and field calls grew server memory from 5,464 to 5,700 MiB with the default prompt history and from 2,940 to 3,042 MiB with --cache-ram 0. With explicit CPU slot restores and the default history it stayed at 3,091 MiB. The machines already differed before the first prompt. These are observations, not a measured saving. New runners disable the extra history.

With saved rules, no prompt history and no swap under each cap, the Linux server started at 4, 3.5, 3 and 2.5 GiB. At 3 GiB, 12 and 49 words took 4.23 and 8.96 s against 4.25 and 9.01 s with no cap (one each). At 2.5 GiB both timed out after 30 s. The earlier 12 and 50 word test agreed at all caps (two each). This limits the server alone.

The new Mac run replaces the missing CPU result below. A three-core arm64 VM had 7 GiB total and 3,328,147,456 bytes available after download. Only the test script bypassed the 4 GiB check. No usable Metal device was reported. CPU took 156.06 s to prepare both rules and 9.49 s to restart. Field requests of 12 and 50 words took 9.85 and 17.00 s. Plain 12 words took 9.91 s after restart. Each ran once. Pressure level stayed at 1 with no swap. Both processes exited. This used the default prompt history.

## CPU cleanup with cursor text (2026-12-23)

GitHub run 51411875034 used four Ubuntu runners, four CPU threads, b13146, 4,096 context and IQ4_XS. The 100 invented English dictations had 6–91 words. In 32 cases the cursor had surrounding text. Every version used the same paste fit. The two 4B versions shared the 68 calls without a field. Two blind graders agreed on 394 of 400 labels.

| Cleanup | Both fine out of 100 | Both fine at a cursor out of 32 | Median / p90 / worst seconds | Median memory after answers |
| --- | --- | --- | --- | --- |
| 4B with field where available | 75 | 22 | 4.69 / 9.34 / 13.78 | 2,882 MiB with field |
| 4B without field | 55 | 2 | 3.65 / 8.09 / 13.78 | 2,880 MiB |
| 2B without field | 48 | 2 | 1.48 / 3.58 / 5.85 | 1,392 MiB |
| Raw | 14 | 13 | No model | No model |

Keep 4B and field text. Paste removed extra periods, but the two no-field versions capitalized all 21 continuations. With the field, 4B got all 21 right and used 5 of 9 intended name spellings. The field cases deliberately stress cursor fit. This is not a real-world error rate.

The CPU field rules took 33.44 s median and 80.38 s worst on first use. Plain took 15.95 and 38.91 s. The two files total 628,616,692 bytes. Across four fresh starts per mode, loading the model and restoring one saved prefix took 2.64 s median for field and 2.72 s for plain. Filesystem caches could be warm. No simultaneous speech, personal instructions or real GPU was measured here.

GitHub run 51419372111 tested the app's LocalCleanup on Windows x64 and Linux x64 with real downloads. Each machine cleaned three invented requests, including one field request and one after a restart. Both restored the same two saved files, ran on CPU after an invalid Vulkan device failed and quit with no process left. Linux also stopped a real process by checking its executable and start time. This tested the fallback, not GPU speed. No Mac or real graphics result.

In run 51425249828, Windows and Linux repeated those checks successfully. Both Windows executables loaded all three Microsoft runtime libraries from their own folders. The Mac ARM64 job installed the model and reached the startup memory check. Node 24.24.0 reported less than the required 4 GiB available. The job did not log the exact value. No Mac inference, Metal speed or live Mac process cleanup was verified. The app uses process.availableMemory() so inactive and purgeable pages count on macOS. The 4 GiB check leaves 811 MiB above the measured Windows peak of 3,285 MiB.

## Period before existing text (2026-12-23)

Compared with 0.1.64 on 67 synthetic cases. Extra periods fell from 36 to 7 on raw paste, 10 to 3 on 36 saved Luna replies and 20 to 5 on 42 CPU Qwen cases. Missing periods stayed at 1, 0 and 2. On 24 fresh raw cases, extra periods fell from 14 to 9. A later change for single capitalized words fixed two known misses on replay, leaving 7. Those two cases guided the change. On the other 22, extra periods fell from 12 to 7. All 8 needed periods stayed.

We dropped a Qwen JSON ending choice. It cut extra periods to 4, but missing periods rose from 2 to 4 and wrong first letters from 6 to 7. Sharing Luna's new wording still lost 3 periods. Keeping Qwen's old wording restored the baseline of 2 missing periods and 6 wrong first letters. All 42 requests and 4 late-read controls matched the original Qwen requests.

## Qwen's early load (2026-12-22)

The early load sent the cleanup prompt without the local rules and examples, so Qwen read them after the release. Now it sends the exact start of the real request, with `ok` as the text.

Saved cleanup cases on an RTX 4060 that Blender kept at 63–99%. Each case ran with the old load, the new load and the old load again. Medians.

| Cases | Same answer | Tokens read after release | Cleanup, old → new |
| --- | --- | --- | --- |
| No field text (38) | 38 of 38 | 492 → 44 | 991 → 668 ms |
| Field text (50) | 50 of 50 | 1630 → 81 | 1094 → 872 ms |

An earlier test with a free card gave 395 → 258 ms without field text and 812 → 381 ms with it. Scripts: `only-whispers-+personal/+ai/kiita-only-2026-12-22/early-check.cjs`.

## Numbers in cleanup (2026-12-21)

Use an isolated decimal in the shared prompt. A full speed example matched an invented number in a saved paste. The new local guard rejected that paste. It also rejected extra multipliers in two old answers. It can reject a decimal when the transcript lacks a decimal point.

On 171 paired local Qwen requests (4–49 words), the old and new prompt plus guard had 203 and 202 word edits on 102 held Flow clips, and 75 each on 69 app clips. Most app references are uncorrected pastes. Three answers kept a number in words. The real field text was unavailable. We used sample text for the recorded cursor position or no field. Median / p90 in ms were 567 / 991 and 571 / 1072. These ordered runs do not establish a speed change.

Luna on the new prompt gave the expected digits in 10 long synthetic cases and added none in 5 controls. Median / p90 were 1834 / 2385 ms. See the personal folder dictionary-name-2026-12-21.

## Hidden assistant and cleanup (2026-12-21)

The assistant name reached both the template and the Dictionary. With the template name removed, a proposed spelling rule still let Luna replace a valid model name with a similar Dictionary entry. Omitting that entry in memory fixed it with or without the rule. Qwen kept the valid name in all five variants. Both models kept six of seven positive examples with or without the rule. Each missed a different one. We left the rule out.

Eight paired transcripts with an empty field and 12 Dictionary entries. Median / p90 in ms for the neutral prompt and the rule respectively were 762 / 6506 and 749 / 3379 for local Qwen, 1308 / 3005 and 1137 / 2826 for Luna. The longest clip normally uses Luna. These small, ordered runs test spelling only. They do not establish a speed change.

## Live socket replay (2026-12-19)

Two saved inputs, three live replies including one early guess, and 14 reads without generation. We used the skill's socket loader and the local speech options for reads and guesses. The first run used estimated draft prefixes over 79 s. The second used only the last three rolling reads and the release read of the 619 s input. We kept the full transcript. Both had an empty field and a 35 s deadline for measurement. The old runs have no event logs.

- 1,371 words. First event at 585 ms, first text at 928 ms. Longest gap between chunks 1,584 ms. At 15 s we had 5,165 of 5,924 characters. Text arrived at 14,878 and 15,020 ms. The reply finished at 17,521 ms. Replaying these event times and sizes through 0.1.47 reproduced the timeout and lost the reply. Both 30 s alone and 30 s with a 6 s idle limit kept the reply. The longer total limit fixed this case.
- 167 words. The early guess overlapped the final request by 1,267 ms on a different socket. The final got text at 1,347 ms and finished at 4,339 ms. The old stall did not repeat. No request in either run went to a busy socket. There was no HTTP retry. The old HTTP timing cannot explain which part took 17 s.

## Luna socket timeouts (2026-12-19)

From Dec 17 18:23 to Dec 19 18:45 UTC the installed app logged 70 Luna cleanups and two socket timeouts. Only the last 25 had full cleanup times. Both timeouts were in those 25. The 23 socket successes took 2,265 / 4,847 ms median / p90. Sixteen used a prefill and 12 had an empty field. Both failures also had empty fields. The old timeout lost all socket progress data.

- 167 input words, 104 output. The socket took 15,018 ms. From the warning to the end of cleanup took 17,017 ms. Four successful inputs of 125–210 words took 3,192–3,582 ms. Five outputs of 78–130 words took 3,582 / 4,847 ms median / p90. The old HTTP log cannot separate connection, first text and writing.
- 1,371 input words, 1,097 output. The socket took 15,005 ms. From the warning to the end took 18,504 ms. No similar length in this sample. The 15 s deadline could cut off a reply that was still growing. Neither timeout proves a dead connection.

Subtracting socket time from all of Luna gives 17,021 and 18,547 ms. These include work before the socket call and logging. The warning times above come from matching the recording ID in `errors.log` to the end of cleanup.

The first text took 1,352 / 2,162 ms median / p90, max 4,537 ms, in 100 saved samples from Oct 31, Nov 18 and Dec 1. Only 67 were regular requests. The other 33 were early hits. For the 67, median / p90 was 1,246 / 2,595 ms. These are mostly short inputs.

Offline replay through `cleanup-replay.cjs` and the real socket code used 67 saved first-text and end times plus 22 recent socket times without early hits. For the 22, we put all text at the end. All 89 finished before and after the change at 1,906 / 3,846 ms median / p90. Three simulated cases used to fail at 15 s. Now silence fails at 6 s, one text event at 1.1 s then silence fails at 7.1 s, and a growing reply finishes at 18.547 s. No live calls. This tests deadlines only. We cannot tell which case happened in the app.

## Hotkey to start beep and pill (2026-12-19)

Before the change, the installed Windows log had 304 batch starts from Dec 17 10:52 to Dec 19 15:27 UTC. All used Realtek speakers. Dev had no start rows. Median / p90 in ms from main handling the hotkey, using each row's own offset:

- Window show returned 9 / 17, listening frame requested for paint 21 / 38, mic lookup began 35 / 51, mic opened 110 / 311. First raw frame 146 / 373 (303), first level read 147.5 / 370 (304). A level can be zero or come from the companion poll. These times do not show when the bars moved.
- Beep scheduled 180.5 / 433 (302). The app waited for the hold check, mic and recovery setup. After reporting recording it still took 38 / 80 to call the cue. Target capture took 2 / 4 and audio resume 0 / 0. Estimated first note 240.5 / 490 including the 5 ms lead and reported output latency. The log cannot measure the physical key, sound at the ear or screen pixels.

The cue and mic now start on preparation. After a break of 30 s or more the mic goes first since 2026-12-24 (see "Late mic after a break"). Check live again before claiming a speed gain. No headset or streaming samples here.

The log later rotated. Of the original 304 rows, 145 remained. With a first note at +62 ms, 30 of those rows put mic open more than 150 ms later, and 7 more than 300 ms later. On 25 rows the renderer clock put mic open before the hotkey. Excluding them leaves the same counts out of 120. The original table above includes the clock errors. Compare times on the same clock when possible.

Replayed 145 sets of logged device delays through the renderer with a fake mic. From a shared cue and mic request, median / p90 mic open changed from 86 / 252 ms with a cold list to 54 / 141 with a cached list. The replay assumes zero native cache read time and unchanged hardware delay. Scripts in the personal late-beep-2026-12-19 folder.

With the first note estimated at +62 ms, the first raw frame followed it by 58 / 257 ms median / p90 with a cold list. Of 145 starts, 39 were over 150 ms late and 8 over 300 ms. With a cached list the gap was 33 / 160 ms, max 401 ms. Of 145 starts, 91 had a frame after the note, 18 (12.4%) over 150 ms later and 1 (0.7%) over 300 ms later. Only 3 mic opens were over 150 ms late. These are estimated gaps, not measured missed words. No live check yet.

## Qwen has priority over the English retry (2026-12-20)

The old check ran a fresh `llama-server --list-devices` process. [llama.cpp b13146](https://github.com/ggml-org/llama.cpp/blob/b13146/ggml/src/ggml-cuda/ggml-cuda.cu#L3768-L3772) calls `cudaMemGetInfo` in that process. Its reading stayed at 7,106 MiB as other processes loaded their models. See the Dec 19 run below. We now use CUDA for device names and a fresh [nvidia-smi](https://docs.nvidia.com/deploy/nvidia-smi/) reading for free memory on NVIDIA GPUs.

v3 never waits. Qwen needs 3,072 MiB free to start. Manual and automatic retries can release v2 and check again. v2 needs 1,536 MiB free after Qwen settles. Its highest sample across 65 clips was 1,099 MiB, leaving 437 MiB for changes in load. This is a startup check. Another program can still take memory later.

We kept IQ4_XS and the same launch settings. Qwen used 2,721 MiB on the RTX 4060. We measured 2,352 MiB for weights, 128 for the attention cache, 50 for model state, 78 for temporary work and about 113 for other allocations. The new limit leaves 351 MiB free, or 345 MiB at the earlier peak of 2,727 MiB.

- An 8-bit cache and smaller batches used 2,623 MiB. They saved only 98 MiB and one answer lost a qualifier.
- IQ3 used 2,243 MiB. It missed some instructions that IQ4 kept.
- Moving eight layers to the CPU used 2,251 MiB on the GPU. All 50 requests slowed down. Median time rose from 653 to 1,756 ms.

We ran the new code twice on the 8 GB RTX 4060 with separate runners. Qwen started first both times. On the first run v2 waited at 1,524 MiB. A minute later it joined at 1,616 MiB after a recording used warm Sherpa. Manual Retry kept v2 at 3,916 MiB. See `priority-1797726287151.json`.

On the second run v2 waited at 962 MiB and joined at 3,011 MiB. We verified v2 on clip 903. We stopped only our test Qwen and held 1,693 MiB of real CUDA memory to test Retry. The driver read 2,745 MiB free with v2 running and 3,642 MiB after releasing it. Qwen started. v2 stayed off at 969 MiB. Clip 903 used warm Sherpa. The CUDA list still said 7,106 MiB. See `priority-1797726445470.json`. These checks cover model selection under load. They do not measure typical speed.

After a memory skip the app checks again after a later recording, at most once per minute. A v3 failure releases v2. Both cases have regression tests.

## GPU second opinion (2026-12-19)

The user chose v2 for speed after the model comparison below. Keep v3 for the first pass. Use the English v2 runner only on completed windows with Cyrillic or Greek letters. Keep the old 10 s limit for the CPU fallback.

We replayed the same 19 affected clips once per route with warm models. We timed recording finish to text in the app's speech code. This excludes the mic, cleanup and paste. See `v2-live.cjs` and `v2-live.json` in the same scratch folder as the comparison below.

| Retry      | Median |    p90 |    Max | Wrong script / empty | Word edits on 7 Flow clips |
| ---------- | -----: | -----: | -----: | -------------------: | -------------------------: |
| CPU Sherpa | 295 ms | 561 ms | 976 ms |                0 / 0 |                          1 |
| GPU v2     |  81 ms | 114 ms | 141 ms |                0 / 0 |                          2 |

Both missed word two on F507. v2 also missed word one. The clip was one 1.544 s window. Direct GPU v2 and the app retry gave the same three words. See `v2-f507.json`. We lack independent word references for the other 12 recordings.

On two more long recordings, 1047 stayed on v3 in all three windows. On 1457 only the last 2.41 s needed v2. It recovered the phrase with one extra article in 63 ms. Retrying the whole recording gave 6 word edits against the saved reference. Retrying the last window gave 2. See `long-gpu.json`.

One more run on 903 checked GPU memory with Qwen IQ4_XS generating. Qwen streamed 20 more chunks while we replayed the clip. v3 took 111 ms and v2 took 101 ms in sequence. Finish to text took 223 ms. Windows reported 726 MiB for v3, 712 MiB for v2 and 2,715 MiB for Qwen. That is 4,153 MiB of dedicated memory. On this 8 GB RTX 4060, `nvidia-smi` showed 986 MiB free. This is one sample. Longer clips can use more. See `v2-overlap.json`.

We also tested the reverse start order. On the same RTX 4060, we started both speech runners and used them on 903 before starting Qwen IQ4_XS. The installed speech process stayed open. We stopped only the test Qwen process to trigger a manual Retry. Both starts passed the key check and generated a warm-up token. See `v2-start-order.json`.

| Before Qwen starts | Driver free | Qwen device check | Driver free after |
| ------------------ | ----------: | ----------------: | ----------------: |
| Automatic          |   3,650 MiB |         7,106 MiB |           946 MiB |
| Manual Retry       |   3,743 MiB |         7,106 MiB |         1,030 MiB |

Before the two test speech runners, the driver had 5,107 MiB free. Qwen's `--list-devices` already said 7,106 MiB. Its old 3,200 MiB check did not see the change. The priority rule above replaces that check. We did not test a 6 GB card.

## English models on Vulkan (2026-12-19)

One warm pass per Q8 model with NeMo 0.3.1 on the RTX 4060. The 19 problem clips include 7 Flow clips with 19 reference words. The 40 other Flow controls have 1,454 words. Six synthetic clips end in German. Times are median / p90 in ms for local HTTP and decoding. Memory is dedicated MiB for the test process after the 19 cases / highest sample across all 65. The installed v3 and Qwen runners stayed open. Windows varied how much GPU memory they held.

| Model                | Script / empty on 19 | Flow edits | Control edits | German kept | Case ms   | Control ms   | MiB          |
| -------------------- | -------------------: | ---------: | ------------: | ----------: | --------- | ------------ | ------------ |
| Parakeet TDT v3      |               19 / 0 |         18 |            82 |       3 / 6 | 24 / 73   | 101 / 279    | 742 / 1,113  |
| Parakeet TDT v2      |                0 / 0 |          2 |           124 |       0 / 6 | 29 / 54   | 106 / 287    | 729 / 1,099  |
| Parakeet CTC 1.1B    |                0 / 0 |          6 |           201 |       0 / 6 | 31 / 76   | 78 / 237     | 1,181 / 1,495 |
| Parakeet TDT 1.1B    |                0 / 0 |          3 |           157 |       0 / 6 | 39 / 144  | 124.5 / 366  | 1,181 / 1,406 |
| Nemotron English     |                0 / 2 |          4 |           162 |       0 / 6 | 255 / 674 | 961 / 3,379  | 941 / 1,056  |
| Nemotron 3.5 en-US   |                0 / 5 |         16 |           371 |       0 / 6 | 235 / 424 | 1,060 / 3,600 | 1,029 / 1,222 |
| v3 with 24 filters   |                1 / 1 |          2 |           130 |       3 / 6 | 29 / 55   | 94 / 327     | 742 / 952    |

The first recommendation was v3 with a warm CPU retry. The GPU second opinion above replaces it. A v2 retry would keep v3 on all 46 controls and German clips. Both retries matched six of the seven Flow clips. Only F507 differed. It had 2 word errors on v2 and 1 on CPU. The earlier CPU retry had no empty or wrong-script answers. CPU work took 173 / 405 ms. These are separate runs and exclude the first GPU pass. With v2 loaded, the sampled free memory at clip 19 was 1,772 MiB. Qwen held 2,975 MiB and v3 held 1,046 MiB.

Of the 42 extra control edits on v2, 24 came from word spacing and 4 matched the number spelling check. That check can ignore decimal points and percent signs. Two clips accounted for 35 of the 42 extra edits. The earlier 130 vs 75 comparison used NeMo on CPU. With en-US, Nemotron 3.5 dropped the German ending on four clips and kept a few German words on two. No clear translation. Canary needs a decoder this runner lacks.

The filter test now changes only the 24 depthwise weight tensors. Each sits after the gate and before batch normalization in one encoder layer. Undoing the normalization scale before writing FP16 gave the same error counts as the earlier folded test. These weights affect the words available to the decoder. The test does not show a separate language switch in the encoder.

## Blocking Cyrillic and Greek during GPU decoding (2026-12-19)

The earlier test set 1,720 output biases to −10,000 in a copy of the model. This time we used the original Q8 file. We built a scratch NeMo 0.3.1 speech library and used NVIDIA's Vulkan runner. We added negative infinity to those token scores on the GPU just before each TDT token choice. Blank, Latin and duration scores stayed unchanged.

One warm pass per setting on the same clips as below. On the 19 selected cases the mask cut script errors from 19 to 0 but left 4 empty answers. Word edits on the seven Flow cases fell from 18 to 11. The CPU retry had 1 edit and no empty answers. All 40 controls were identical with the mask off and on, with 82 edits. All six German results matched across settings and kept 3 of 6 phrases.

Median / p90 in ms for local HTTP and decoding were 41 / 92 off and 36 / 64 on for the 19 cases. On the 40 controls they were 152 / 395 and 113 / 403. These are separate runs with changing GPU load.

In a separate trace, a blocked token led on 39 of 280 steps. Blank then won 9 times, 7 on the empty clips. Its lead over the best allowed text token ranged from 0.20 to 4.59, median 1.61. None of the 9 were on the seven Flow cases. In another run, forcing text on 8 steps removed all four empty answers. The three with reference text still missed it. The fourth had no reference. Keep the CPU retry and preload.

## Why Parakeet v3 switches scripts (2026-12-19)

The biggest difference we found was how the two exports store 24 sound filters in the encoder. NeMo Q8 keeps these depthwise filters in FP16. Sherpa combines them with the next normalization step and rounds each layer to 8 bits. That turns 67,591 of 221,184 weights into zeros. The more precise filters still let this multilingual model pick the wrong language.

- Kept the same NeMo Vulkan runner and combined the same steps in both files. With NeMo filter values, 19 of 19 clips had Cyrillic or Greek letters. With Sherpa values, one did and one came back empty. Control edits rose from 83 to 130.
- Reversed the test in Sherpa on CPU. Both versions ran those filters with float math and kept the same input rounding. Restoring NeMo values raised the count from 0 to 11 of 19. This explains much of the gap. It does not explain every clip.
- Using NeMo's CPU audio features in Sherpa changed the count from 0 to 1, with two empty results. Both use the same 8,192 text tokens and blank ID. Lowering NeMo's limit from 10 to 5 symbols per frame still gave 19 of 19.

One warm pass per version on an RTX 4060. Used 11 installed clips, one dev clip and seven Flow clips selected for script errors. The 40 controls were other Flow clips. Count word edits against Flow after removing fillers. The two sets have 19 and 1,454 reference words. All rows kept 3 of 6 extra German phrases. Times are median / p90 in ms for the 19 cases and the 40 controls. NeMo includes local HTTP. Sherpa times only the decode call. Both exclude loading, warmup, retries, cleanup and paste. Other apps shared the GPU.

| Model and runner      | Script errors / 19 | Flow edits / 19 words | Control edits / 1,454 words | Case ms     | Control ms    |
| --------------------- | -----------------: | --------------------: | --------------------------: | ----------- | ------------- |
| NeMo 0.3.1 Q8         |                 19 |                    18 |                          82 | 118 / 172   | 202 / 547     |
| NeMo 0.3.1 FP16       |                 19 |                    18 |                          83 | 135 / 186   | 219 / 518     |
| NeMo nightly Q8       |                 19 |                    18 |                          82 | 89 / 123    | 159 / 356     |
| Sherpa 2.0.1 DirectML |                  0 |                     3 |                         158 | 429 / 692   | 633 / 1,651   |
| Sherpa 2.0.1 CUDA     |                  0 |                     2 |                         151 | 710 / 1,131 | 1,929 / 5,531 |

Keep the CPU retry and preload. Sherpa made fewer word errors on the seven selected Flow cases. It was slower and made more word errors on the 40 controls. The Dec 3 CUDA test also excluded setup. It used different clips. See the personal russian-words-prompt-2026-12-19 folder for counts, commands and the feature comparison patch.

## Background CPU load and cancelled recordings (2026-12-19)

The app reopened at 17:56:21 UTC after a model test. The GPU runner started at 17:56:25. The speech worker started at 18:35:15, on the first recording after launch. It was a normal first start. The earlier code only started the worker when needed. The first CPU retry in that worker paid a 4,391 ms load.

The 27,691 ms CPU-only case had a different cause. An empty recording stopped at 15:53:24.016. Its live job had a warm GPU. Cancellation killed the input worker and stopped the GPU server. The job finally ended at 15:53:32.370, during the next recording. At 15:53:35.600 the next batch ran with no GPU connection. The CPU model loaded from 15:53:33.446 to 15:54:00.439, overlapping the recording by about 2 s. Decoding took 1,542 ms. The logs do not explain why loading itself was so slow. Cancellation now leaves the GPU server up and starts a replacement worker.

Retried the 4 affected recordings in 2 worker sessions, in the same order as the logs. Used the original WebM, FFmpeg and real Sherpa CPU model. Replaced the GPU reply with a Cyrillic trigger and delayed it by each logged GPU time. Measured from the finish message to the worker reply. Median / max fell from 2,607.5 / 4,493 ms to 680 / 858 ms. Warm CPU decode alone was 429 / 611 ms. All 4 results matched history before and after. Background loading added 709 and 710 MiB to worker memory. Two simulated Latin GPU replies returned during the load. A retry during loading still waits for the remaining load time. See warm-replay.cjs and mock-preload.json in the personal russian-words-prompt-2026-12-19 folder.

### Live GPU check (2026-12-19)

Ran the same four clips and 15 other short Cyrillic cases through a separate NeMo 0.3.1 Vulkan runner on the RTX 4060. Used installed v3 Q8 weights and real CPU retries. Compared the 0.1.47 worker with the new worker after preload. Each ran the four recent cases in the same two sessions as above, then the other 15 in a third session. One pass per clip per version. Measured from the finish message to text, without cleanup or paste.

| Clips | Count | Before median / p90 / max ms | After median / p90 / max ms |
| --- | ---: | ---: | ---: |
| Recent retries | 4 | 1,679 / 3,109 / 3,109 | 463 / 628 / 628 |
| Other short clips | 15 | 436 / 658 / 2,445 | 284 / 622 / 624 |
| All | 19 | 467 / 2,750 / 3,109 | 307 / 624 / 628 |

All 19 texts matched exactly before and after. All triggered the Cyrillic retry. The first retry per session fell from 2,750 to 573 ms at the median (3 sessions). Background loads took 2,253–2,498 ms and added 697–698 MiB. Six already-warm cases were slower by 12–78 ms. Timing varied across runs. The clearest gain came from moving the initial load before release. See live-preload.json in the same personal folder.

## Slow CPU retries and Luna timeouts (2026-12-19)

Through 18:45 UTC the installed app saved 176 completed and 7 failed dictations today. Of 94 completed clips up to 10 s, 8 saved the CPU revision. Of 11 with no cleanup, 5 saved the CPU revision. Older versions do not log the first engine. GPU replay gave Cyrillic on 2 of those 3 older CPU clips.

Version 0.1.47 logged 90 completed dictations. Of 51 short clips, 46 ran only on GPU (median / p90 from stop to text 230.5 / 370 ms), 4 retried on CPU for Cyrillic (3,157.5 / 5,140 ms) and 1 used only CPU (27,691 ms, including a 26,993 ms load). The 39 longer clips took 440 / 807 ms. Two retries loaded the CPU model (3,870 and 4,391 ms). Two reused it. Of 89 GPU starts, 5 had Cyrillic, including 4 of 50 short clips. In the older Flow set it was 7 of 520, all in the 291 short clips. The samples differ.

The reported 79 s dictation took 33,067 ms from release to paste. The warm GPU spent 1,538 ms on 3 speech windows, mostly before release. It took 415 ms from release to text. Luna took 32,039 ms. The socket timed out after 15,018 ms. HTTP fallback and the rest of cleanup took about 17 s. Paste took 608 ms. The app did not log the first token or the cause of the timeout. Two of 25 timed Luna requests used HTTP after a socket timeout. Median / p90 over all 25 was 3,137 / 4,959 ms.

Replayed 19 short clips that gave Cyrillic on the installed NeMo 0.3.1 Vulkan runner and v3 Q8 weights, in a separate process on the RTX 4060. There were 11 installed clips, one dev clip without a reference and 7 Flow clips. Compare installed answers with past CPU text, ignoring punctuation, spaces and case. This checks consistency. There are no independent human transcripts. Count word differences against the 19 Flow words after removing fillers.

- The first GPU pass took 100 / 127 ms median / p90. The CPU retry added 373 / 1,477 ms (19 runs, one cold). Warm only it added 369 / 638 ms (18). It matched all 11 installed answers and had 1 Flow word difference.
- A GPU retry with 1 s of silence at the end added 135 / 233 ms. It matched 4 of 11 and had 5 Flow differences. Seven padding choices all missed words. A short synthetic English lead-in added 97 / 122 ms. It matched 8 of 11 and had 2 Flow differences. It dropped a word in one short clip.
- Accepting two or more words only when 0.5 and 1 s of leading silence gave the same Latin answer matched CPU on 7 clips. The other 12 still needed CPU. Adding those GPU calls to the measured CPU times when needed raised the estimated median to 534 ms (p90 857 ms). Going straight to Luna also lost quality. With the base prompt it kept Cyrillic on all 5 older short installed clips (2,344 / 2,724 ms).
- In a scratch copy we lowered the output scores of 1,720 Cyrillic and Greek tokens. All 40 Flow controls were unchanged and both runs kept 3 of 6 German spans. But 4 of 19 problem clips came back empty. Flow word differences went from 18 to 11, still above 1 with CPU. We kept the original model and retry.

Scripts and counts are in the personal russian-words-prompt-2026-12-19 folder. These are local decode times. They exclude loading the GPU runner, cleanup and paste.

## English speech written in Cyrillic (2026-12-19)

Of 1,289 installed and 240 dev history rows, 8 had Cyrillic in speech or final text. None had Greek. Six had up to five words and skipped cleanup. One long clip was already fixed in history. The reported 44-word clip went to Qwen with an empty field. No guard rejected its answer.

Replayed each raw text once per prompt, even for skipped clips. With a general rule to recover English by sound, Qwen 3.5 4B Q4_K_M on CPU kept Cyrillic on 5 of 8, down from 6. Luna kept it on 0, down from 6. Several short answers in Latin letters were still wrong. Without field context, Qwen missed the reported phrase with both prompts. Luna got it with both. Luna used the base prompt without the app's extra language instructions. The rule gave no confirmed new fix. We dropped the prompt, guard and skip changes.

With a blank field and one newline after the cursor, the old Qwen prompt reproduced the saved 44-word result exactly. The new prompt removed the Cyrillic but guessed the wrong words. Both answers passed the guards. The field log stores the length of the suffix, so the newline is an assumption.

All 20 paired Qwen controls and all 7 paired Luna controls gave the same text before and after. Both sets included 4 English sentences with a German word. Qwen kept the German word in 2 of 4 with either prompt. The login reached one hour after 31 Luna calls, leaving one control unpaired. Scripts and counts are in the personal russian-words-prompt-2026-12-19 folder.

Replayed all 7 installed clips through `transcribe` with the CPU model (ed5d74) and again with saved GPU text in place of a live GPU. Today's short retry matched earlier CPU results on all 5 short clips. One needed the extra second of silence. There are no independent human transcripts for those clips. The 2 long clips kept their GPU text. On CPU alone, the 30 s clip still had the wrong phrase, in Latin letters. The 60 s clip fell from 91 to 67 words. We did not extend the CPU retry.

In a later snapshot through installed row 1472, 2 of 479 completed Parakeet dictations since 0.1.34 had Cyrillic. Only 1 would move to Luna under the usual signed-in route. The longer one was already above 49 words. For the 44-word case, the earlier Luna request with the old base prompt took 1,905 ms and the logged Qwen cleanup took 1,639 ms. The 266 ms difference is a rough estimate from different runs and prompts.

Signed in to ChatGPT, dictation, Retry and Upload now use Luna when the final speech text has Cyrillic or Greek letters, even for 5 words or fewer. A draft alone does not trigger this rule. Signed out, the usual skip and local cleanup rules still apply. If Luna fails, the raw text stays. Luna can still miss a word, especially in a short clip.

The same NVIDIA v3 Q8 file on the CPU-only build of NeMo-Speech.cpp 0.3.1 wrote Cyrillic on all 7 affected app clips and all 7 affected Flow clips. This includes the reported phrase. It wrote none on 40 other Flow clips sampled across four lengths. With fillers removed, it differed from Flow on 18 of 19 words in the 7 clips and 75 of 1,454 in the other 40. The saved Vulkan run had 18 and 82 differences on those sets. Both kept 3 of 6 synthetic German phrases. We measured the first answer before the CPU retry. This points to the model export or the decoder. It does not tell us which one.

On the same CPU-only runner, Parakeet v2 Q8 and Nemotron 3.5 Q8 with English selected wrote no Cyrillic in the 7 app clips or the 47 Flow clips. V2 recovered the reported phrase with an extra article. Nemotron missed it. On the 7 affected Flow clips, v2 had 2 word differences and Nemotron had 12. On the other 40 clips they had 130 and 334. Neither kept any of the 6 German spans. The median and p90 for 47 clips were 760 / 3,214 ms for v2, 975 / 6,223 ms for Nemotron and 964 / 4,065 ms for v3. These are CPU results. Neither candidate has earned a full switch.

## Ask Luna for both parts of a split transcript (2026-12-18)

Follow-up to the two replays below. On Windows, the live GPU Parakeet v3 worker returned all 50 finished words in every draft after the cut. In four fake socket replays, the final message sent the last 10 words with the ID of the 50-word prefill. The two inputs together matched the complete request.

78 live Luna cleanups through the 0.1.44 socket, alternating the order in each pair. English defaults, current dictionary, empty field, priority, no reasoning. The first message used `generate: false`. Only the closing instruction in the continuation changed. We asked for both parts of the same transcript, from the first word to the last.

| Words sent early + remaining | Old wording lost the start | New wording lost the start |
| --- | --- | --- |
| 50 + 10 | 8/15 (runs 3, 4, 7, 8, 9, 12, 13, 14) | 0/15 |
| 63 + 31 | 0/12 | 0/12 |
| 58 + 31 | 0/12 | 0/12 |

All eight short replies had 9–10 words and no matching words from the first part in sequence. The app's length check caught all eight. No other reply had a gap of ten consecutive words. The original socket path was not logged.

From sending the continuation to completion, before any retry, median / p90 went from 1,595 / 1,789 ms to 1,672 / 1,766 ms (39 each). The old short replies finished early. For the 31 pairs with complete replies, median / p90 went from 1,665 / 1,789 ms to 1,678 / 1,766 ms. Median first token was 637 ms for both across all runs. Keep the prefill and the full-text retry.

## Luna returned only the ending (2026-12-18)

On Windows 0.1.43, one 38.1 s GPU Parakeet v3 dictation went from 60 words to 9. A replay of the saved audio cut at 29.95 s. The last 10 words matched the end of the original exactly. The old field check accepted the saved reply. The logs did not record whether Luna used a prefill or a guess.

Two Luna socket replays with the saved transcript and an empty field kept the earlier speech. Sending the first 50 words ahead gave 46 words back. A single message gave 44. Neither repeated the loss. A fake reply with only the ending reproduced the bug.

The new check flagged only this pair in 1,073 completed recordings. Nine matched a Luna outcome by save time. Three older pairs below half length had 14–17 input words and no recorded cleanup model.

## Mixed languages after a failed GPU start (2026-12-17)

The reported 20.5 s recording matched the saved mixed-language text on Parakeet v3 CPU (sherpa INT8, ed5d74). GPU v3 (Vulkan Q8, 541d1f) and English v2 produced English. All 11 local dictations that day in this snapshot used CPU v3. GPU speech was installed. We could not tell why it was unavailable. A failed start used to leave it off for the session.

We checked 688 completed local dictations. Hunspell en_US missed at least one word in 174/405 CPU v3, 79/229 GPU v3, 11/42 CPU v2 and 5/12 older v3 clips with no revision. Names and technical terms count too. With at least three eligible words and over 40% unknown in a sentence, the counts were 4, 1, 0 and 0. We checked words of three or more letters, using lowercase words if present. Six GPU clips had Cyrillic. Today's short-clip retry cleared it on five. The sixth lasted 60 s, outside the 10 s limit.

We replayed 38 saved WebM clips locally. After a simulated first start failure, we timed ten of them (99 s of audio) in both orders on an RTX 4060 Laptop. Each side had one cold run and 20 warm runs through `LocalSpeechModel.transcribe`, including FFmpeg. We advanced the retry timer and waited for the runner before timing. These times exclude background startup, cleanup and paste.

| After the failed start | Cold | Warm median | Warm p90 | Wrong language on four problem clips |
| --- | ---: | ---: | ---: | ---: |
| Stayed on CPU | 15,092 ms | 2,816 ms | 6,667 ms | 4 |
| Recovered GPU | 2,252 ms | 608 ms | 1,006 ms | 1 |

Both v3 builds kept a German place name in four real clips and the same three of six synthetic German examples. V2 lost all three. Trying v2 only above the 40% threshold on the CPU replay would catch two of the four errors and replace one correct German phrase. A separate v2 pass over 32 clips took a median 4,766 ms. We kept v3 and retry GPU startup in the background. This helps after a temporary failure. It cannot force English.

The pinned GPU runner (0.3.1) gave identical text with and without `language=en` on five clips. CPU modified beam search still failed on both clips tried for language errors. Adding silence did not fix the short clip both v3 builds missed.

## Parakeet GPU, Parakeet CPU and Whisper on 520 real clips (2026-12-12)

520 Wispr Flow WAV clips from 2026-12-01 to 12-11 (8,536 s: 80 under 3 s, 211 of 3–10 s, 153 of 10–30 s, 76 of 30 s or more). Each clip ran once per engine through the app's own worker code, so FFmpeg, cue removal and the 30 s windows were the same. Engines: NeMo Parakeet v3 Q8 on Vulkan (the app's GPU runner), Whisper large-v3-turbo Q5 on CUDA (whisper.cpp server, English mode) and the app's sherpa INT8 CPU model. RTX 4060 Laptop, with the dev app's own runners loaded on the same GPU. Nothing left the PC. The reference is Flow's saved speech text (509 clips have one). It is not a human transcript.

**Filler words decide the raw score.** Parakeet writes "uh" and "um" (922 in the GPU text, 823 on CPU). Flow's text has 29 and Whisper's 16. Cleanup removes them later. So score with fillers removed from every text.

| Against Flow, 18,878 words | NeMo GPU | Whisper | Sherpa CPU |
| --- | ---: | ---: | ---: |
| Word differences, all words | 2,142 (11.3%) | 1,394 (7.4%) | 2,501 (13.2%) |
| Word differences, fillers removed | 1,275 (6.8%) | 1,365 (7.2%) | 1,731 (9.2%) |
| Changed words | 716 | 663 | 928 |
| Extra words | 334 | 244 | 443 |
| Missing words | 225 | 458 | 360 |
| Under 3 s (71 clips) | 13.0% | 11.5% | 10.5% |
| 3–10 s (209 clips) | 8.5% | 7.7% | 9.3% |
| 10–30 s (153 clips) | 6.1% | 7.1% | 8.7% |
| 30 s or more (76 clips) | 6.3% | 7.0% | 9.4% |
| First word differs | 33 | 34 | 30 |
| Clips in Cyrillic letters | 7 | 0 | 0 |
| Empty text where Flow has text | 1 | 0 | 1 |
| Total time, median / p90 | 290 / 729 ms | 405 / 1,014 ms | 1,474 / 5,228 ms |
| Recognition request, median / p90 | 163 / 574 ms | 275 / 867 ms | — |

- Per clip, fillers removed: NeMo closer to Flow on 171, Whisper on 152, tie on 186. NeMo against sherpa: 197, 95, 217.
- On the 63 clips the user left unchanged in Flow (1,628 words): NeMo 6.7%, Whisper 7.7%, sherpa 8.8%.
- Whisper leaves out twice as many words as NeMo (458 against 225). Three Whisper clips have 30% fewer words than Flow, and no NeMo clip does.
- Person words that differ from Flow ("I" against "you" or "they"): NeMo 10 clips, Whisper 9, sherpa 7. A different count of "not" words: 14, 21, 19.
- Load time 3.8 s (NeMo) and 3.9 s (Whisper). GPU memory when loaded: about +750 MiB and +890 MiB.
- Six known error clips on Whisper, two runs each, the same result both times: both Cyrillic clips came out in Latin letters, the wrong person on one clip was right, and the extra first word on another was gone. Of that clip's two wrong phrases, one stayed wrong and the other came out in different words.

**Verdict: keep Parakeet on the GPU.** Whisper is not clearly better on the user's speech. It is about 115 ms slower at the median, drops more words, needs CUDA (NVIDIA only) and a second download (574 MB model, and a 735 MB runtime archive). Its real gains are no Cyrillic, which the second try below now covers, and no filler words. The earlier Whisper leads (2026-12-02 and 2026-12-03 below) may have the same cause. They were not scored again without fillers.

### Second try on the CPU for Cyrillic clips (built, e12a1140 and 5e7fe058)

All 7 Cyrillic clips are 1.2–4.6 s. The CPU model wrote every one in Latin letters: 18 word differences from Flow on the GPU, 1 on the CPU, none empty. So when the GPU text of a whole recording of up to 10 s has Cyrillic or Greek letters, the GPU worker decodes the same samples on the CPU model and takes that text.

- Through the new worker with the real runner and model: all 7 Flow clips and both known app clips came out in Latin letters, with the same text as the CPU run. The four known Latin clips kept their text and time.
- Cost: the first second try in a worker loads the CPU model. That took 4.7–7.2 s in all (4 runs; the load alone 4.4–4.6 s, 3 runs) and about 720 MB of memory. Later ones took 296–807 ms in all (15 runs), against 131–154 ms for the GPU alone on the two app clips (3 runs).
- 2026-12-14, after v0.1.33: one more 2.1 s app clip came out in Cyrillic, and the CPU model gave empty text on it, so the GPU text stayed. With 1 s of silence after the clip, the CPU model got it right. Silence is not a default: on a 1.2 s clip it turned the right word into empty text. So the second try now decodes once more with 1 s of silence after the clip, only when the CPU text is empty or has those letters too. Through the real worker with a fake GPU runner that gave the saved Cyrillic text: all 5 Cyrillic app clips came out in the right English words. Scripts: the personal russian-text-2026-12-14 folder (`chain.js`, `e2e.js`).
- The start beep in the recording (2026-12-14). The mic records the start beep from the speakers (echo cancellation is off), 200–500 ms into the clip. `recordedDictationCue.js` mutes it only when both notes have 80% of the energy in two frames each, exactly 12 frames apart. That found the beep in 105 of the last 400 app clips, and in 1 of the 5 Cyrillic ones. In real clips the notes are 10–14 frames apart. On the GPU (3 runs each, the same text every run), muting every frame of the first 0.8 s where a note had over 30% of the energy turned 3 of the 5 Cyrillic clips into English; the two 1.2 s "Done." clips stayed Cyrillic. Notch filters at the four cue pitches (Q 4 and 10) fixed none, so muting the frames matters, not the pure tone. The result is fragile: with a looser pair rule (one frame per note, score at least 0.6, 10–14 frames apart), muting frames over 0.5 fixed 2 of those 3 clips, over 0.3 fixed 2 (a different 2), over 0.2 fixed 1. False finds of each pair rule in plain speech (2 s windows after the first 3 s, 5,390 windows): score 0.6 → 18, 0.5 → 107, 0.4 → 495. Better next step, not built: find the beep from its play time (the app logs `cueScheduledMs` and `firstFrameMs`), so only frames near the known play time are checked. Scripts: the same folder (`variants.js`, `cuepos.js`, `fp.js`, `gpubeep.cjs`, `gpunotch.cjs`, `gpurule.cjs`).
- Signals that do not earn a retry (clips with Flow text, fillers left in): empty GPU text (9 clips, the CPU is empty on 8 too); every clip under 2 s on the CPU (18 against 17 differences once the Cyrillic clips are out); every clip under 3 s (44 against 48) or 5 s (worse); few words per second (6 clips, 7 against 5).

Scripts and numbers: the personal local-cleanup-models-2026-12-10/phase7 folder (`run520.cjs`, `score520.cjs`, `fillers2.cjs`, `retry-analysis.cjs`, `known.cjs`, `summary.txt`). No dictated text is included here.

## Made-up acronyms: Parakeet against Whisper turbo on app recordings (2026-12-17)

Parakeet writes all-caps words for normal words: "the PR" as DPR, "babysit" as BBC, "evals" as EVAs, "Opus" as OPUP. In 762 Parakeet dictations, 29 such uses in 23 dictations, plus 8 names squeezed into letters (Busy Peasy as BZPZ) and 5 wrong letters for a real acronym. Both Parakeet builds do it, and so does Canary 180M (also NeMo). Confidence does not catch it (see the DPR note: median 0.91 on the D token).

223 app recordings (150 random by length, all acronym and DPR clips) and 6 synthetic German clips, each engine through the app's worker code. Reference: a word vote of Parakeet GPU, Whisper turbo and Canary (pivot), plus a hand check of the 157 places where Parakeet and Whisper differ in 100 random clips.

| | Parakeet GPU | Whisper turbo | Whisper + dictionary prompt | Parakeet CPU |
| --- | ---: | ---: | ---: | ---: |
| Made-up acronyms left, of 27 known cases | 19 | 10 | 11 | – |
| Word errors against the vote (fillers removed) | 4.9% | 5.0% | 6.2% | 8.6% |
| Dropped words | 87 | 164 | 221 | 207 |
| Hand check: this engine right | 17 | 26 (21 without Cyrillic clips) | – | – |
| German phrases kept (3) | 3 | 1 | 3 | 3 |
| "Thank you." / "Bye." added at the end | 0 | 5 | 0 | 0 |
| GPU request median / p90 | 311 / 753 ms | 429 / 1,075 ms | 421 / 1,096 ms | – |
| GPU memory | about +750 MiB | about +900 MiB | same | – |

- The dictionary as Whisper's prompt (just the word list) stops the added endings and keeps German, but drops more words.
- Luna with both texts (12 chats): the app's cleanup prompt plus Whisper's text in `<second_transcript>` and one general rule fixed 5 of 6 made-up acronym spots; Parakeet's text alone fixed 0. It did not take Whisper's added "Thank you.".
- Verdict: keep Parakeet. Whisper as a second opinion for Luna is the promising fix (NVIDIA only, +0.9 GB GPU memory, a 1.25 GB download); it needs a larger Luna check before building. Whisper alone is not better overall, as on the 520 Flow clips above.

Scripts and numbers: the personal acronyms-2026-12-17 folder (`run.cjs`, `score.cjs`, `spans.cjs`, `acrreview.cjs`, `luna-both.cjs`, `report.md`). No dictated text is included here.

## Windows microphone start delay (2026-12-12)

Before the fix, 9 of 71 timed dev starts over seven days waited more than 1 s for the mic. This includes 7 of the 11 starts after the last restart. No installed-app timing logs covered those days. These are start events and can include a cancelled press.

The same USB microphone took about three seconds to open when the Windows default-input lookup failed. The system started PowerShell to compile a device lookup. The next press after the 30-second retry period could block on a new process. Presses inside that period used Chromium's default input.

One timed lookup took 4,493 ms. PowerShell startup took 2,305 ms, timer setup 13 ms, Add-Type 1,428 ms, the COM call and JSON 256 ms, and process exit 491 ms. The app timeout was 3,000 ms. This explains the delay before the recorder started. It does not show why machine load varied.

The recording path now takes the last good native result immediately. A stale result triggers a background refresh. An empty answer or timeout keeps the previous result. If no good result exists, recording starts on the browser default. This can differ from the Windows default on the first press. A forced retry skips the failed endpoint. Pinned mics stay pinned.

Five paired cold resolver replays used the same simulated 3,000 ms failure. Median and p90 wait fell from 3,003.05 and 3,003.32 ms to 0.13 and 0.64 ms. This measures the resolver only. Device enumeration, IPC and the actual microphone can still take time. The new start timing row records those stages and the first audio chunk on the renderer clock. See the personal local-cleanup-models-2026-12-10/phase6 folder for timing data, checks and off switches.

## 2026-12-12 — Parakeet live drafts and Luna read-ahead on Windows

Part A was bc87babd. Part B was df794e24. The RTX 4060 Laptop ran NeMo Parakeet v3 Q8 on Vulkan. B shared one audio stream between drafts and final text. All 41 GPU WAV finals matched A byte for byte. All 20 B WebM pairs matched with drafts on and off.

**The slow start came before live recognition.** The renderer waited 3,316 and 3,120 ms for a prepared mic. Prior medians were 17 ms on A (7 starts) and 1 ms on older builds (49 starts). Both slow starts used the Default alias on the same USB device. Both launched the Windows default-input lookup about 2,950 ms before audio began. Its timeout is 3,000 ms. A separate A lookup timed out in 3,072 ms and B succeeded in 2,974 ms. Cached calls took under 1 ms. Investigate using the browser default immediately while refreshing the native result in the background. The actual key press, pill paint and first chunk were not timestamped.

**Speech errors.** Both short Cyrillic cases repeated twice on Vulkan and twice on the same NeMo Q8 build on CPU. Normal sherpa CPU had no Cyrillic. All were under three seconds. No window cut or cleanup was involved. Two changes of meaning on a later dictation were already in raw GPU text. NeMo CPU repeated them. The usual CPU path still missed one clause. A narrow retry on an unexpected script in English-only mode is worth testing. Do not silently rewrite names or mixed-language text.

**Luna.** Six controlled pairs. One main release read in A. One early read and a release read in B. No guesses, duplicate A spare reads or retries. Real-time recorded audio. Same final text before cleanup. All 30 sends counted, including 18 reads. The token came from a real app dictation.

| Median in ms | A | B |
|---|---:|---:|
| Prefill hits | 2/6 | 4/6 |
| First draft | 3,380 | 3,317 |
| Wait for prefill | 95 | 0 |
| First token after send | 820 | 802 |
| Cleanup after raw text | 2,071 | 1,720 |
| Release to cleaned text | 2,278 | 2,021 |

B was faster on four pairs. The median paired change was −125 ms from release, +2 ms for cleanup and −7 ms for first token. The p90 from release was 2,652 to 2,668 ms. Six pairs are too few to claim a reliable cleanup gain. This test isolates reads. It cannot score guesses.

**Local CUDA cleanup.** Qwen3.5-4B Q4_K_M. On 20 clips per arm, median release to raw went from 514 ms without drafts to 300 ms with drafts. Cleanup went from 946 to 814 ms. There was no draft HTTP request still open at release in the natural runs. A forced overlap test on three pairs changed median paired release to raw by +27 ms. The worst pair added 402 ms. Local cleanup had no consistent slowdown.

On the six long clips also sent to Luna, local finished sooner on all six. Median release to cleaned text was 1,777 ms local and 2,021 ms Luna B. Median paired saving was 395 ms. These ran at different times with different GPU loads. This measures speed only. Keep the 50-word quality cutoff pending a quality check. Of 40 local attempts, two attempts on one short clip had empty speech and were rejected. No fallback calls.

Evidence is in the personal local-cleanup-models-2026-12-10/phase5 folder. See summary.txt, stats.json, methods.md and start-investigation.md. No dictated text is included here.

## Luna latency on 6–12 words (2026-12-01)

The app had no current debug log. Used saved release-to-text measurements from Parakeet for 15 dictations of 6–12 words. Replayed each raw text twice through the app's warm Luna socket with the default prompt, priority tier and effort none. The new Luna times and old Parakeet times give an estimate before paste. They are from separate runs.

| Stage | Median | p90 |
| --- | ---: | ---: |
| Parakeet after key release | 511 ms | 980 ms |
| Luna to first text | 958 ms | 2923 ms |
| Luna after first text | 175 ms | 228 ms |
| Full Luna request | 1110 ms | 3034 ms |
| Release to cleaned text (estimate) | 1886 ms | 3727 ms |

Fifteen of the 30 replies changed words after ignoring case, punctuation, and common fillers. A simulated 1.5 s cap on the whole cleanup request returned the raw text in 9/30 runs. Two of those nine had word edits in Luna's eventual reply. This does not tell us whether the edits were right. The cap moved the estimated release-to-text p90 to 2173 ms and the median to 1863 ms. A hard cap helps long stalls and gives up some cleanup. It does little for the usual wait.

After removing the dictation cues, the same 15 recordings had a median 300 ms of quiet at the end (100 ms RMS frames at −38 dB). Only 2/15 had a full second of quiet. This rough measure does not account for recognition time, so starting on quiet alone is unlikely to hide the usual Luna delay for short sentences.

### Choose the cleanup path before sending to Luna

The user wants to wait for the full cleanup whenever Luna is called. No deadline or late paste. The current ChatGPT sign-in rejected a test of GPT-5.4 mini with `model_not_found`. Across 57 recent raw Parakeet transcripts of 6–12 words, none repeated exactly. A saved-result cache would not help this sample.

Parakeet's greedy decode exposes a score for every token. One known word error scored very strongly, so use scores as one clue. On 37 older clips where a fresh decode matched the saved text exactly, a minimum token score of 0.7 selected 8 clips, including 1 where the saved cleanup changed words. Five of 42 older clips were excluded because the fresh decode differed.

Benchmarked Qwen3 0.6B Q8 on the laptop's RTX 4060 with Vulkan, warmed before timing. A short prompt passed 6/20 controls. Three examples raised that to 16/20, with failures on a spoken correction and a misheard word. With examples the same 15 saved short dictations ran twice, at 57 ms median and 72 ms p90. The model file is 639 MB and the first test process took 5.4 s to load. Warm results do not include startup or Parakeet.

Simulated a narrow shortcut. Require every Parakeet token score to reach 0.7 and the local reply to keep the same words after ignoring case, punctuation and common fillers. It selected 3/15 recent clips and 5/37 older clips, with no known word edits in those Luna replays or saved results. The older local runs took 59 ms median and 78 ms p90, one per clip. The cutoff was explored on a small sample. Agreement between raw and cleaned text cannot prove the audio was right. Any wider trial needs checked transcripts, and the rest of the dictations should receive the full Luna reply.

## A common word heard as another common word (2026-12-01)

On a 5-word dictation (Luna skipped by the 5-word rule), Parakeet wrote a common word in place of a sound-alike common word. The sentence still made sense. Multilingual v3 and English-only v2 both made the same error with greedy decoding. Their lowest word scores were 0.49 and 0.38 for the word before it, and 0.66 and 0.84 for the word itself. Luna kept the wrong word in 8/8 replays (4 with the app prompt, 4 with a short prompt), so skipping Luna cost nothing here. A 0.7 score gate would have sent this dictation to Luna, adding about 1 s for no fix. Neither a model switch nor Luna repairs an error like this. Only a user-specific hint could, such as a learned phrase correction. Script: `+ai/codebase-path-2026-12-01/`.

Parakeet hotwords (sherpa-onnx 2.0.1 contextual biasing) don't help either. They need `modified_beam_search`, and that decoder is broken for this TDT model. On 40 recent dictations, beam search (4 paths) changed 21 of them compared with greedy. It dropped whole last sentences or cut the text to a single word, wrote "Yeah." for short or empty clips, and erased a full dictation. A hotword for the right word, given as tokens with a boost of 1.5, 2 or 3, still left the wrong word. Beam search was also slower: median 950 ms against 802 ms for greedy. Script: `hotwords.cjs` in the same folder.

## Names that Parakeet mishears (2026-12-01)

Ran 186 requests through the app's Luna socket. Used one saved raw transcript and synthetic cases with real app names, literal phrases, and unclear context. Scored the name or phrase in each reply.

| Hint | Requests | Intended names recovered | Controls passed | Median / p90 |
| --- | ---: | ---: | ---: | ---: |
| Current prompt with sample dictionary | 29 | 2/10 | 19/19 | 894 / 1478 ms |
| Add the name to the full dictionary | 39 | 15/15 | 14/24 | 783 / 1186 ms |
| Full dictionary and a caution about names | 16 | 6/6 | 8/10 | 865 / 1528 ms |
| Hint only when a sound-alike appears | 36 | 13/13 | 21/23 | 872 / 1716 ms |
| Sound-alike hint gated by app wording and context | 20 | 6/7 | 12/13 | 919 / 1563 ms |
| Same gate with more specific context and one more app verb | 46 | 15/18 | 26/28 | 790 / 1127 ms |

The last gate fixed the saved sample 4/4 times. It passed all 36 examples used while tuning, then recovered 2/5 names and kept 3/5 controls on 10 new examples. The full dictionary recovered 5/5 names and kept 1/5 controls on those same 10. Plain dictionary hints can rewrite ordinary or unclear phrases. A sound match and stronger context reduce that risk, but can miss repairs and still make wrong guesses. Timings cover only the Luna request and varied between runs. The app code did not change.

## Spoken letters heard as words (2026-12-13)

A 2.1 s dev dictation compared two option letters. Parakeet GPU and CPU (2 runs each) wrote each letter as a sound-alike word and joined the second letter to the word before it. Whisper large-v3-turbo (2 runs) got the first letter and missed the second. Voxtral was not tested (429 on the saved key). Local Qwen cleaned it (short text) and wrote a different, confident phrase. Luna with the app prompt kept a wrong but closer phrase (2/2). Speech alone can't tell these apart, so the fix belongs in cleanup.

Luna, app prompt against the same prompt plus one CLEANUP bullet on spoken letters ("be" for B, "see"/"sea" for C, a letter joined to the next word; letters only when the sentence names options, labels, grades or a sequence). 10 inputs, 2 runs each, order alternated, 40 requests:

| Prompt | Targets fixed | Controls kept |
| --- | ---: | ---: |
| App prompt | 4/8 | 12/12 |
| App prompt + letters bullet | 8/8 | 12/12 |

- Both real outputs (Parakeet's and Whisper's) were fixed 2/2 with the bullet and 0/2 without it.
- Rejected by the user: the bullet lists specific sound-alikes, which doesn't scale (see Ideas the user rejected). The controls were also a tuning set.

### General prompt rules on Luna and Qwen (2026-12-13)

Three prompts, all with the dev dictionary: A = app prompt; B = A plus a general bullet (keep a repair close to how the phrase sounds, never add words only to make it read well, a sound-alike can be a word, letter, number, symbol or name, word breaks may be wrong); C = A plus only "a sound-alike can be a word, a letter, a number, a symbol, or a name". New synthetic set, written before any run: 25 misheard transcripts (letters, numbers, symbols, word breaks, sound-alike words, dictionary names) and 38 correct controls (real uses of be, see, sea, why, are, you, oh, eye, too, and the sound-alike words), all 6+ words. Plus the 40 newest real dev dictations of 6–49 words (no reference; compared with A). One run per prompt and input, order rotated. Luna on the socket; Qwen through the app's runner, spoken formatting and output guard.

| | Luna A | Luna B | Luna C | Qwen A | Qwen B | Qwen C |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Misheard fixed, of 25 | 21 | 21 | 20 | 14 | 14 | 14 |
| Controls kept, of 38 | 37 | 37 | 37 | 36 | 36 | 36 |
| Real: text differs from A, of 40 | – | 15 | 13 | – | 4 | 4 |

- **Neither general rule helps either model.** The real clip stayed wrong with every prompt on both. Luna's real differences are style noise (contractions, commas, quotes); Qwen is deterministic and changed 4. Not shipped.
- **Luna with `reasoning: { effort: "low" }`** (prompt A, same 63 inputs, interleaved with `none`): fixed 21/25 against 21/25, controls 36 against 37, total time median 754 against 771 ms, p90 1423 against 1002 ms. No gain, slower tail. Not shipped.
- **Qwen repairs much less than Luna** on short text: 14 against 21 of 25, with the same controls. Its misses: it keeps the nonsense word (4), picks the wrong letter (2), or drops the unclear word (3, e.g. a number word before "times faster"), which the guard lets through. The earlier blind tests (Local cleanup models, 2026-12-11) judged overall quality on real rows, where few words are misheard, so they showed a smaller gap.
- **A "dropped content word" guard rule doesn't work:** a repair also replaces words, so it can't tell a fix from a loss. Offline on these outputs it flagged 12/63 synthetic answers (only 3 were Qwen misses that Luna fixes) and 10/40 real dictations, each of which would wait about 1 s more for Luna.
- So the lever for short-dictation accuracy is the route (Qwen about 0.3 s, Luna about 1.4 s; see the 2026-12-11 table), not the prompt. The user keeps Qwen for short dictations: it was added because Luna is too slow (see Ideas the user rejected). Both other levers were already tested: Whisper against Parakeet on 520 Flow clips (top of this file: not better, slower) and 6 other local models (Local cleanup models, 2026-12-10: none safer than Qwen3.5-4B; a bigger quant spilled out of the 8 GB GPU). So no change is left to try at Qwen's speed on this PC.
- Scripts and raw results: `+ai/accuracy-b-over-c-2026-12-13/` (`engines.cjs`, `luna-letters.cjs`, `bench/bench.cjs`, `bench/cases.cjs`, `bench/score.cjs`, `bench/dropped.cjs`). Qwen needs the dev app closed (its runner holds the GPU memory).

## Replay of two missed terms (2026-12-01)

The saved speech result already had both errors. Luna kept them. Replayed one saved English WebM on the local CPU with the same cue removal as the worker. Ran normal, 90%, and 110% playback speed for each model and decoder. Each speed ran once.

| Model and decoder | Both terms recovered | Median / p90 decode |
| --- | ---: | ---: |
| Multilingual v3, greedy | 0/3 | 872 / 894 ms |
| Multilingual v3, beam with 8 paths | 0/3 | 1779 / 1809 ms |
| English-only v2, greedy | 1/3 | 924 / 946 ms |

English-only v2 recovered both terms at 90% speed, and one at each of the other speeds. The sample supports testing an English-only retry against more recordings. v3 is still needed for mixed-language dictation. Decode timing excludes audio conversion and model loading.

On a second saved English recording, Parakeet misheard a task status and Luna turned it into a different status. English-only v2 recovered the intended status at 90%, 100%, and 110% speed (3/3, median 5078 ms, p90 5079 ms). Multilingual v3 recovered it only at 110% (1/3, median 4347 ms, p90 5439 ms). Each speed ran once. Together, the two recordings show why one speed change is too little evidence for a new default.

On a 4.1 s recording, the multilingual model heard a different but plausible word, which Luna kept. English-only v2 got the intended word at normal speed. Both models got it right on the user's second take (5.1 s). One offline decode per model and take. This is a useful test of whether Luna can choose the right word when both readings make sense.

### Both Parakeet models in one Luna request

Ran two warm app workers at normal speed on Windows, with three runs per recording and mode. Wall time includes audio conversion and decode. The English-only worker added about 903 MB of warm working memory after the first clip.

| Recording | Multilingual only, median / p90 | Both workers in parallel, median / p90 |
| --- | ---: | ---: |
| Two missed terms | 2485 / 3474 ms | 4731 / 6072 ms |
| Misheard task status | 5681 / 6013 ms | 10439 / 11214 ms |

Ran 24 live Luna requests through the app socket, 12 per mode. The pair recovered 4 of 6 target phrases compared with 0 of 6 with multilingual alone. The target that neither worker recovered stayed wrong in both Luna replays. The pair passed 6 of 8 synthetic controls compared with 8 of 8 for multilingual alone. Both failures came from the same ambiguous control, where Luna chose the alternate even with instructions to keep the primary wording if unclear. Luna request median / p90 were 1416 / 2204 ms with one transcript and 1247 / 1833 ms with two. The small sample and request variation do not establish a Luna speed difference.

An optional accuracy retry keeps this cost and the risk of a wrong choice away from the first paste. With Luna skipped, use multilingual v3 for the first paste. No app code changed.

The user wants the correction to happen during normal dictation, so skip the manual retry design. Tested lower thread budgets with warm workers. Each mode ran three times per clip, starting both decodes at release. The text from each model was identical at each thread count.

| Recording | v3 alone, 8 threads | v3 with v2, 8 + 2 threads | v3 with v2, 4 + 4 threads |
| --- | ---: | ---: | ---: |
| Two missed terms | 1640 / 1720 ms | 2248 / 2655 ms | 2316 / 2728 ms |
| Misheard task status | 3819 / 4772 ms | 6017 / 8104 ms | 5440 / 7996 ms |

Median / p90 time until the multilingual result. The alternate was ready by then in 0/6 runs at 8 + 2 and 4/6 at 4 + 4. Both budgets slowed the primary. Test a real-time replay that starts work during capture before considering a second decoder for the normal flow.

### Which model should win an English tie?

Ran 80 live Luna requests with both labeled transcripts and one cleanup request per run. Each rule ran twice on three English recordings and seven synthetic controls. The latter include clearly supported words, ambiguous actions and quantities, and negation.

| Rule for conflicts | Target phrases recovered | Controls passed | Median / p90 |
| --- | ---: | ---: | ---: |
| Prefer multilingual when unclear | 4/8 | 12/14 | 1211 / 1895 ms |
| Prefer English-only when unclear | 6/8 | 7/14 | 1238 / 1883 ms |
| Prefer English-only for descriptive words and protect concrete details | 4/8 | 14/14 | 1317 / 1814 ms |
| Same protections and classify only the words that differ | 4/8 | 14/14 | 983 / 1550 ms |

Only the broad English-first rule recovered the disputed adjective on the newest recording (2/2). It also broke controls for a workflow state, a quantity, an action and a time qualifier. The two narrower rules kept every control but missed the adjective in both runs. These cases are too few to decide which model should be the primary for all-English speech. Use independently checked recordings before changing that choice.

## Local Parakeet, Mistral off (2026-11-20)

The user turned Mistral off (paid now), so every dictation runs on Parakeet, then Luna. Without Mistral's live text, the Luna prefill and the cleanup guesses never run (they live in the streaming path only), so Luna reads the whole text after Parakeet ends.

### More decoder threads: kept

The real worker (FFmpeg and decode of the whole file) on 60 saved dictations, two passes, one worker process per thread count, order turning on each clip. Same text on all 120 runs.

| Audio length | 4 threads (before) | 6 threads | 8 threads |
| --- | ---: | ---: | ---: |
| Up to 5 s | 494 ms | 325 ms | 381 ms |
| 5 to 15 s | 797 ms | 701 ms | 593 ms |
| 15 to 30 s | 1709 ms | 1460 ms | 1286 ms |
| 30 to 60 s | 3513 ms | 2717 ms | 2419 ms |
| Over 60 s | 8426 ms | 6935 ms | 6493 ms |
| Total | 310 s | 263 s | 237 s (−24%) |

Medians. The PC was slower this day than on 2026-11-18 (4 threads, up to 5 s: 494 ms against 220 ms then), so compare the columns, not the days. An in-process run with 2–12 threads agreed (12 threads: −26% total, little better than 8). Built: `numThreads` is half the logical cores, at least 4 and at most 8 (`parakeetWorker.js`). On the i9-14900HX (32 logical cores) that is 8.

### Decoding at each pause: ruled out (worse text)

Idea: decode a piece at each 400 ms pause (pieces of at least 5 s), so at release only the words since the last pause are left. Offline, the decode left after release fell from a median of 827 ms to 333 ms. But the text got worse on the user's own speech:

- Reference: 60 history rows transcribed by live Voxtral (`provider = 'mistral-realtime-streaming'`), their raw text, 3249 words. Errors against it: today (30 s windows) 360 (11.1%); pieces of at least 3 s 555 (17.1%), 5 s 507 (15.6%), 8 s 447 (13.8%); 5 s with 600 ms pauses 517 (15.9%). With 5 s pieces, 34 clips got worse and 5 better.
- On public audio it looked fine: the one-speaker LibriSpeech passage kept 3–4 errors of 267, and the ten-speaker stress clip fell from 26 to 2 of 189 (cuts at speaker changes). So test pause rules on the user's speech, not only on LibriSpeech.
- Parakeet needs the context of the whole sentence for this accented speech. Differences against today's text alone (15%) do not say which text is better; a reference is needed.

### Skipping Luna on short text: not built

From 347 history rows (raw against cleaned text): on dictations of up to 8 words (14% of all), Luna changed real words (not only case and punctuation) in 12 of 50 (24%). Up to 3 words: 0 of 11 changed, but that is only 3% of dictations. So skipping Luna would lose real fixes for little gain.

Checked again 2026-11-23 on 443 rows (Voxtral and Parakeet), up to 5 raw words, ignoring case, punctuation and "uh"/"um". 22 rows have cleaned text equal to the raw text. They are mostly from 2026-11-21 to 11-23, when the ChatGPT sign-in was broken and cleanup never ran, so they say nothing. Of the 11 rows that Luna changed, 5 had real word changes, all at 4–5 words. Some were real fixes ("A bit about redesign intro" → "A bit about redesigning the intro"; a repeated "let's connect" removed), others only rewording. Up to 3 words: no real change in 3 rows. So a cut at 3 words is safe; at 5 words it drops some fixes. Script: `short.js` in `+ai/short-skip-2026-11-23/`.

### Shorter cleanup prompt: not built (small, noisy gain, different text)

- Test: the app's prompt (3178 chars) against a 7-line prompt (about 600 chars). We used 6 of the user's raw texts (10, 11, 19, 23, 50 and 125 words) and ran each 3 times, 36 requests in all. Each request ran after its own `generate: false` warmup, and the order alternated each round.
- Median of all 18 per prompt: first token 1160 ms with the full prompt and 1107 ms with the short one. Whole answer: 1688 ms and 1430 ms. Paired by text and round, the short prompt saved a median of only 68 ms, ranging from 2057 ms slower to 2021 ms faster. So the noise is much bigger than the gain.
- Per text, the short prompt was 100–500 ms sooner to the first token on texts of 10–23 words. On the 125-word text it was slower (first token 2145 ms against 865 ms), and on 50 words they were the same.
- The cleaned text changed in 4 of 6 texts, and the short prompt cut more on long texts (545 against 597 chars at 125 words). So a shorter prompt would need an accuracy check, for little speed.
- **So the prompt length is not why Luna is slow.** The first token takes about 1.1 s even right after a warmup, with any prompt. That is time on OpenAI's side. Script: `luna-prompt.cjs` in the task folder (`+ai/speed-ideas-2026-11-20/`).

## Local Parakeet (2026-11-18)

### Wait after release on saved dictations

On Windows, the app's warm local model took a median of **0.46 s** after release to return raw text. The p90 was **3.06 s** over 72 replays. We used 34 saved dictations from that day and two older long dictations, from 1.14 to 220.50 seconds. Each recording ran twice. Four short recordings returned empty text on both runs. These timings include audio conversion and recognition. Luna and paste run later.

| Audio length | Recordings | Median wait | p90 wait |
| --- | ---: | ---: | ---: |
| Up to 5 s | 14 | 0.22 s | 0.38 s |
| Over 5 to 15 s | 11 | 0.51 s | 0.73 s |
| Over 15 to 30 s | 3 | 1.24 s | 1.61 s |
| Over 30 to 60 s | 5 | 2.54 s | 3.06 s |
| Over 60 s | 3 | 6.41 s | 13.18 s |

We then ran the same worker twice per clip on one short control and five long recordings. The control took 0.14 s when reading the completed file and 0.23 s when fed at recording speed. On the five long recordings (30.72 to 122.16 seconds), the median wait fell from **3.65 s to 1.02 s**. The nearest-rank p90 fell from **8.38 s to 1.37 s**. All six pairs returned exactly the same raw text, including punctuation. This checks agreement with the current worker. The recordings had no human reference in this test.

The replay sent the original WebM bytes in 250 ms groups to the existing worker. The worker kept the same quiet cuts near 30 seconds, so it could finish earlier pieces while the rest of the audio was arriving. The 122-second recording took 8.38 s after release as a completed file and 0.73 s when fed progressively. The test used a Windows pipe and a simulated release.

In 0.1.17 we also tested the Electron recorder with a test microphone playing recorded speech. In one 70-second run, two pieces reached the real decoder before release. The result and audio were saved 1.66 s after release. Reading the same complete audio with the warm worker took 4.39 s and gave identical text. Cleanup was off. In a separate 39-second run, we forced the first live write to fail. The full recording still produced the same text and was saved to history.

### First dictation after launch

Loading the local worker while the mic records cut the wait after release from **3.043 s to 0.339 s** at the median on this PC. The 90th percentile went from **4.383 s to 0.504 s**.

Used the same 3.505-second public clip (LibriSpeech 6930-75918-0000) with eight fresh workers per mode. For the early start, called `warm()` at the start of the clip, waited its real duration, then timed `transcribe()` to raw text. Each worker transcribed the clip twice. All 32 transcripts matched the reference. The second, already-warm decode took a median of 0.293 s before and 0.350 s after. This change saves model loading time on the first use. It does not speed up the decoder itself. A late fallback or a very short recording gives the worker less time to load before release.

### Time to cleaned text

We replayed seven public English clips (2.02 to 3.71 seconds) on this PC with the app's local Parakeet worker and Luna cleanup on the ChatGPT plan. On the six warm runs, the median was **0.23 s for Parakeet**, **1.76 s for cleanup** and **2.08 s from release to cleaned text**. The combined times ranged from 1.23 to 3.40 s. On the first run, with no early worker start, the same steps took 4.34 s and 1.56 s. These timers start at simulated key release and end before paste.

Mistral realtime returned HTTP 429 on this account. An isolated Electron check using the real IPC handler took 1.72 s for the refused connection. The next attempt took 1 ms using the saved retry time. When Mistral omits a retry time, the app waits five minutes before trying the stream again.

### Speed and quality across speakers

On 30 saved English dictations, we compared raw local Parakeet with archived live Voxtral output at 800 ms (the closest saved setting to the app's 720 ms). Against the same 1,486-word Mistral batch reference, Parakeet had 149 word differences (10.0%) and live Voxtral had 92 (6.2%). Parakeet was farther from the reference on 19 clips, closer on five and tied on six. The 3.8-point gap measures agreement with Mistral batch. Its reference may favor Voxtral and has no human correction. Both engines matched all 118 words in four scripted synthetic recordings. A new live Voxtral attempt at 720 ms returned HTTP 429.

**2026-11-22: v2 (English only) against v3. 0.1.21 shipped v2; 0.1.22 went back to v3, since the user may say some German words and wants Luna cleanup to fix wrong-language parts instead.** v3 guesses the language and has no setting to fix it. On one 27.5 s English dictation it wrote "the kontrakt", "situationen", "En nu kan" and "landlåren". On the user's last 12 dictations (8 threads, sherpa-onnx-node 2.0.1), v2 wrote that clip as clean English, got "Parakeet" right where v3 wrote "Park it", and matched v3 on the rest. v2 kept more "uh" fillers (cleanup removes them) and took about 8% longer (1,547 ms against 1,433 ms on the 27.5 s clip). The numbers below are for v3.

Luna check (2026-11-23, gpt-6-luna, effort none): the default `cleanupPrompt` already wrote that v3 clip back as English, kept "Anmeldung", "Bürgeramt", "Girokonto" and a German quote, and left clean English as it was. A draft rule telling Luna the speaker dictates in English gave the same results, so the prompt was not changed.

Tested the app's `LocalSpeechModel.transcribe` on Windows 11, on an Intel Core i9-14900HX with four CPU threads. Used NVIDIA Parakeet TDT 0.6B v3, the pinned int8 sherpa-onnx export, with sherpa-onnx-node 2.0.1. The timer included the worker, FFmpeg audio conversion and recognition. It ended when raw text was ready. [Model](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8)

The short test used 20 public English audiobook clips from 20 speakers, totaling 121.775 seconds. Each clip was between 1.98 and 17.32 seconds. We compared the raw words with the human reference after removing case and punctuation. [LibriSpeech dataset](https://www.openslr.org/12/)

| Short recordings | Word errors / reference words | Word error rate |
| --- | ---: | ---: |
| 10 clean clips | 3 / 189 | 1.59% |
| 10 harder clips | 13 / 108 | 12.04% |
| All 20 clips | 16 / 297 | 5.39% |

- The first 3.505-second clip took 3.213 seconds after starting the process with the model on disk. After that, 40 runs took a median of 459 ms and a p90 of 1,053 ms. Total audio duration divided by total warm processing time was 10.54. Every clip gave the same text on both passes.
- All three clean-clip errors were spelling variants. The harder clips included mistakes on names and ordinary words. This sample measures short English reading. It does not score punctuation or measure cleanup and paste.
- A 97.76-second passage made of 12 consecutive clips from one speaker took 5.33 seconds warm. It had 3 word errors out of 267 (1.12%).
- A 76.25-second stress clip made by joining ten unrelated speakers took 8.36 seconds and had 25 errors out of 189 (13.23%). Reducing the longest chunk from 30 seconds to 20, 16 and 12 seconds gave 22, 54 and 29 errors on that clip.
- A live Mistral Voxtral 3 realtime connection returned HTTP 429 before any audio was sent. The earlier Mistral timings below used different recordings and references.

## Local speech model comparison (2026-12-02)

Ran five local models on Windows. The CPU runs used eight threads on an i9-14900HX with sherpa-onnx-node 2.0.1. Whisper large-v3-turbo Q5_0 used whisper.cpp b5907 on the RTX 4060 Laptop GPU. Whisper and Canary used English mode.

Each model ran 70 clips twice, in forward and reverse order. The set had 20 public LibriSpeech clips with human transcripts, 48 saved dictations of 1.7–28.3 s with archived Voxtral transcripts, and two clips for a known sound-alike error. The saved transcripts can contain mistakes, so their score measures word differences. Both passes gave identical text for each model. All speech recognition ran on the laptop.

| Model | Public word errors | Saved word differences | Warm median | Warm p90 |
| --- | ---: | ---: | ---: | ---: |
| Parakeet v3, CPU | 16 / 297 (5.4%) | 192 / 1245 (15.4%) | 1488 ms | 2861 ms |
| Parakeet v2, CPU | 8 / 297 (2.7%) | 188 / 1245 (15.1%) | 2774 ms | 4196 ms |
| Canary 180M Flash, CPU | 14 / 297 (4.7%) | 140 / 1245 (11.2%) | 2493 ms | 5596 ms |
| Moonshine Base v2, CPU | 19 / 297 (6.4%) | 196 / 1245 (15.7%) | 726 ms | 2177 ms |
| Whisper large-v3-turbo, GPU | 22 / 297 (7.4%) | 119 / 1245 (9.6%) | 227 ms | 374 ms |

Warm times are from 96 runs on the saved dictations. They start with prepared 16 kHz audio and end at raw text. Model loading, audio conversion, cleanup, and paste are separate. On the 12 saved clips under 5 s, the median was 140 ms for Whisper and 456 ms for Parakeet v3.

Whisper was closer to the archived text than Parakeet v3 on 32 of 48 clips and farther away on five. (2026-12-12: this lead may be filler words that Parakeet writes and the archived text leaves out. See the 520-clip test at the top.) It had the most errors on the public set. Moonshine returned empty text on three saved dictations. All five missed the intended word on the short sound-alike clip. The other clip had no confirmed reference for that phrase.

Scripts and aggregate scores are in `+ai/local-speech-benchmark-2026-12-02/`.

## Parakeet on the RTX 4060 (2026-12-03)

The same 41 Wispr Flow WAV files ran twice per engine with the same cuts. The CPU and Whisper times are from the earlier replay of this set. These are warm recognition times, before cleanup or paste. Word differences count changes against Flow's saved raw text, which can have its own errors.

| Model and device | Median | p90 | Word differences |
| --- | ---: | ---: | ---: |
| Parakeet v3, Sherpa CPU | 1653 ms | 9568 ms | 312 / 2561 (12.2%) |
| Parakeet v3, Sherpa CUDA | 3470 ms | 21890 ms | 301 / 2561 (11.8%) |
| Parakeet v3 Q8, NeMo Vulkan | 246 ms | 1286 ms | 272 / 2561 (10.6%) |
| Whisper large-v3-turbo, CUDA | 259 ms | 1120 ms | 193 / 2561 (7.5%) |

Sherpa used the app's INT8 ONNX weights in both runs. Its CUDA profile showed both CPU and GPU work. The Vulkan runner used NVIDIA's Q8 GGUF export. Vulkan changed 38 of the 41 transcripts compared with Sherpa CPU and kept the same text across its two runs. The Vulkan runtime is about 22 MB, and the model is about 714 MB. The Sherpa CUDA archive alone is about 597 MB and also needs CUDA libraries.

Selected Vulkan for the optional Windows x64 app setting. It keeps Parakeet and the existing recording cuts. Whisper stayed closest to Flow in this test. (2026-12-12: with filler words removed, Parakeet was closer on 520 clips. See the top.) All replays used the audio stored on the PC.

In Electron, a 60-second test recording used the GPU before release and returned raw text 383 ms after release. A separate 38-second test killed the GPU runner during capture. The CPU replay saved the complete audio and returned raw text after 15.7 s, including CPU startup. Both saved transcripts matched a new decode of their saved audio.

Scripts and aggregate results are in `+ai/gpu-dictation-2026-12-03/`.

### Accuracy against human transcripts

Replayed 20 LibriSpeech clips twice per engine on the same laptop. Both engines used the same prepared 16 kHz audio. The CPU used Sherpa INT8. The RTX 4060 used NeMo Vulkan Q8. Accuracy scores use the first pass. Both passes gave the same text.

| Parakeet version | Word errors | Warm median | Warm p90 |
| --- | ---: | ---: | ---: |
| Sherpa CPU | 16 / 297 (5.4%) | 1565 ms | 3217 ms |
| NeMo Vulkan GPU | 14 / 297 (4.7%) | 113 ms | 172 ms |

The GPU had fewer errors on three public clips, more on two, and tied on 15. Both versions missed the known word on the short dictation that triggered this check. On Flow's formatted text, the GPU had 503 word differences out of 2425 words, down from 518 on CPU. These scores cover raw recognition, before cleanup and paste.

Scripts and scores are in `+ai/gpu-release-quality-2026-12-03/`.

## Earlier live Voxtral measurements

1. Mistral: the app sends `input_audio.end` and waits for `transcription.done` (`stopMs` in the app log).
2. Luna cleanup on the ChatGPT plan socket (`lunaMs`).
3. Focus check and paste (`focusCheckMs`, `pasteHelperMs`).

In the October replay, Mistral took about 1.0 s with the old 1200 ms delay. Cleanup and paste followed.

## Mistral (2026-10-31)

### Delay, real mic (30 of the user's recordings, each run twice, real silence before release kept)

| `STREAMING_DELAY_MS` | Release to done (median) | p90     | Word errors vs batch | First 3 words right |
| -------------------- | ------------------------ | ------- | -------------------- | ------------------- |
| 1200 (old default)   | 982 ms                   | 1336 ms | 5.8%                 | 50/60               |
| 800                  | 850 ms                   | 1199 ms | 6.2%                 | 44/60               |
| 480                  | 734 ms                   | 1000 ms | 6.1%                 | 48/60               |

- Mistral is almost deterministic: the same file gave the same final 27–30 times out of 30 across the two passes. So small accuracy differences are real, not noise.
- 480 is about 250 ms faster than 1200 and costs about 0.3 points of word error. 800 is slower than 480 and has the most first-word errors, so it is the worst choice.
- Not tested yet: the app sends the dictionary as `context_bias`; these runs did not. It may help the lower delays.
- Server speed changes during the day: the second pass was about 100 ms slower at 1200.

### Delay sweep, real mic (2026-10-31, same 30 recordings, one pass, all delays in the same session)

| `STREAMING_DELAY_MS` | Release to done (median) | p90     | Word errors vs batch | First 3 words right |
| -------------------- | ------------------------ | ------- | -------------------- | ------------------- |
| 1200 (old default)   | 874 ms                   | 1100 ms | 5.8%                 | 25/30               |
| 480                  | 612 ms                   | 935 ms  | 6.1%                 | 24/30               |
| 400                  | 562 ms                   | 770 ms  | 6.3%                 | 24/30               |
| 320                  | 627 ms                   | 1149 ms | 6.9%                 | 22/30               |
| 240                  | 494 ms                   | 783 ms  | 8.3%                 | 21/30               |
| 160                  | 496 ms                   | 704 ms  | 9.2%                 | 19/30               |
| 80                   | 497 ms                   | 661 ms  | 10.8%                | 18/30               |

- Mistral rejects a delay of 0; 80 is accepted.
- Speed stops improving below about 240: Mistral needs about 0.5 s to finish after release whatever the delay.
- Errors rise fast below 400 (6.3% → 6.9% → 8.3% → 10.8%).
- Raised to 720 on 2026-11-07 (not measured): in daily use the user got bad text too often at 480. The model works in 80 ms steps (Voxtral Realtime paper, arXiv 2602.11298), so use multiples of 80. Expect about 80–100 ms more wait after release than 480 (from the 480/800/1200 rows above).
- Sweet spot: 400–480. Chosen: 480, set in `mistralRealtimeStreaming.js` on 2026-10-31. 480 vs 400 speed (50 ms) is inside the day-to-day noise of about 100 ms; the accuracy gap (91 vs 94 wrong words) is real, since Mistral is deterministic.
- 320 had one 3.4 s outlier, so its median is noise.
- The 1200 and 480 accuracy matched the morning runs (28/30 and 30/30 same finals). Next time, run only 1200 as the speed baseline next to the new delays, and reuse old results for accuracy.

### Facts about the live text

- The live deltas, joined, always equal the final text (180/180 real runs, 96/96 synthetic). The final never re-decodes words.
- At the moment of release the text is complete only 8/60 times. It becomes complete a median of 310–350 ms before `transcription.done`. That is the most an early send to Luna can save.
- The text trails the voice: the last delta arrives a median of 1.1 s (delay 1200), 1.0 s (800) and 0.8 s (480) after speech ends.

### Ruled out

- `input_audio.flush` at release instead of `input_audio.end`: no clear gain (72 synthetic runs, medians 635–716 ms vs 649–870 ms). A flush in the middle of speech duplicated a word in the next part.
- Mistral `turn_detection` (`turn.end`): it lags like the text; at `turn.end` the text was still missing a word.
- "No new text for X ms" as the early-send trigger: on real speech only 21–56% of sends had the full text (the user's rule needs at least 50%). New text keeps coming in bursts with long gaps.

## Early send to Luna (the user's rule: at least 50% of early sends must have the full text)

Lag rule: after release, send once the time is at least local speech end + delay + M, and no new text came for 150 ms. Speech end comes from mic level (mean abs sample > 300 on 16-bit PCM). On a miss (final differs from the sent text), drop the early answer and send the final as today.

| Delay | M   | Sent early | Full text when sent | Mean saving per dictation |
| ----- | --- | ---------- | ------------------- | ------------------------- |
| 1200  | 200 | 39/60      | 74%                 | 188 ms                    |
| 1200  | 400 | 27/60      | 85%                 | 154 ms                    |
| 480   | 400 | 51/60      | 67%                 | 194 ms                    |

- The hit rate depends on server speed: at 1200 with M=0 it fell from 83% to 52% between two passes. Use M=400 to stay safely above 50%.
- Transport (2026-11-01, `luna-transport.cjs`): the early request needs a second socket, see Luna below. HTTP and `response.cancel` are ruled out. The user is fine with Luna running twice on a miss (it is cheap).
- Built (2026-11-01, not yet live-checked), with delay 480, M=400, Q=150:
  - `audioManager.js` keeps the end of the last 25 ms of mic audio above level 300, and the time of the last new words. After release it sends the live text once, through `chatgptSocketEarly`.
  - `chatgptResponsesSocket.js` cleans it on a second ("spare") socket, warmed up at dictation start like the main one. The cleanup request uses that answer only when its user message is exactly the same; otherwise it runs on the main socket as before (with the prefill).
  - Log: "Early cleanup sent" (`afterReleaseMs`), and `early` in `CHATGPT_PLAN_SOCKET`: `hit`, `miss`, `failed` (the early request failed, so the main socket ran) or `none`. `log-timings.cjs` shows both.
  - Not sent on the first dictation after launch (no prompt to reuse yet), or when the final text comes first.
- Replay test (2026-11-01, `early-cleanup-replay.cjs`, now `cleanup-replay.cjs` mode `early`, the app's own socket code, 13 recordings ≤ 30 s, each run once with and once without early cleanup, one run at a time): **no gain**.
  - Early answer used (6): median +43 ms (slower). Wrong text (1): −554 ms. Not sent, so both runs did the same (6): −117 ms, which is the noise between two runs.
  - Why: Mistral now ends only 410–470 ms after release (delay 480), and the early cleanup went out at a median 371 ms, so it is only 40–100 ms ahead. And Luna on the spare socket gets the whole text with no prefill (1306 ms after sending), while the main socket only gets the rest after its prefill.
  - The lab estimate (about 190 ms saved) assumed Mistral ends 600–700 ms after release and did not count the prefill, which came later.
  - Running two copies at once (the first try) made both slower: parallel requests slow Luna down. Run the copies one after the other.
  - Real dictations agree (dev mode with the early cleanup, debug log, 2026-11-01, 10 dictations of 4–35 s): sent in 4, used in 2 (`hit`), wrong text in 1, and in the first it did nothing (no prompt yet, though "Early cleanup sent" was still logged). In the other 6 Mistral's final text came first (`stopMs` 401–509). Release → paste with a hit: 1693 and 1776 ms; with the prefill only: 1701–1928 ms on similar lengths. Mistral was slow once (`stopMs` 1364), and that one was a miss.
  - The run stopped on a network error (`ENOTFOUND api.mistral.ai`) after 13 of 21 files; the script now skips such a file instead.

## Luna (ChatGPT plan, Responses API)

- Luna is now the biggest part of the wait. For a 60-word transcript on a warm socket (16 runs, 2026-10-31): first token after a median of 978 ms, whole answer after 1933 ms.
- The socket runs one request at a time. A wrong early request on it would block the real one.
- Ways to send a second request (`luna-transport.cjs`, 2026-11-01, one run, about 3 tries each):
  - `response.cancel` does nothing on the Responses socket: the response ran to the end (52 deltas, `response.completed`). So a wrong early request on the main socket would block the real one.
  - A second socket works in parallel: with both busy at once, first token 566–946 ms and whole answer 1342–1835 ms on each, about the same as one warm socket alone (616–845 ms / 1356–1385 ms).
  - HTTP is much slower: first token 1558–2575 ms (new connection or reused), whole answer 2718–4407 ms.
  - A new socket's first request is slower (first token 1083 ms), so a second socket must be warmed up too.
- Prefill works (`luna-prefill.cjs`, 16 rounds, 2026-10-31). Send the first ~35 words as a user message with `generate: false`, then the rest as a second user message with `previous_response_id`:
  - Luna kept the first part every time (16/16), and the cleaned text was the same as with one request.
  - First token: median 826 ms vs 978 ms (about 150 ms sooner, sooner in 13/16 rounds). Whole answer: 1770 ms vs 1933 ms.
  - The `generate: false` call itself took 240–640 ms. It must end before the final request is sent, since the socket runs one at a time, so send it while the user speaks or while Mistral catches up.
  - Not tested: a larger prefix (most of the text, as in a real dictation), or several prefill calls as the text grows.
- Built (2026-10-31, live-checked in 0.1.7 on 2026-11-01): at key release `stopStreamingRecording` sends the words Mistral has so far, minus the last word (it may be cut in half), through `chatgptSocketPrefill`. `chatgptResponsesSocket.js` sends it with the last cleanup prompt and `generate: false`. If the final user message starts with that text, the cleanup sends only the rest, continuing the prefill. Otherwise it sends the whole message. The log line `CHATGPT_PLAN_SOCKET` has `prefilled: true` when it was used.
- The plan has a usage limit (error `subscription_sharing_usage_limit_exceeded`). On 2026-10-31 all 5 real dictations hit it: the socket failed after about 0.6 s, the app then tried HTTP for another 1.3–2 s, which fails the same way, and pasted the raw text. Release to paste took 3.0–4.0 s. Don't run Luna tests while the limit is reached; they fail and may use quota.

## Real dictations (installed app 0.1.6, debug log, 2026-10-31, 5 dictations, cleanup failing on the usage limit)

- Release → Mistral final (`stopMs`): 0.7–1.8 s (old delay 1200).
- Release → paste (`toPasteMs`): 3.0–4.0 s, mostly the failed socket + HTTP tries.
- Paste (`pasteMs`): 174–201 ms. The split (`Paste steps timing`) is not in 0.1.6.

## Real dictations (installed app 0.1.7, delay 480, prefill, debug log, 2026-11-01)

- 4 dictations (2, 1.4, 82 and 10 s long). The first after launch has no warm socket and no prefill (both need an earlier cleanup in the same app session).
- Mistral `stopMs`: 581–736 ms (was 0.7–1.8 s at delay 1200).
- Prefill works live: used on the 82 s and 10 s dictations (`prefilled: true`), not on the 1.4 s one. No socket failure.
- `lunaMs`: 1341 (cold), 1006 (warm), 2771 (82 s, prefilled), 1466 (10 s, prefilled). Release → paste: 1949, 1589, 3510, 2095 ms.
- Paste 181–466 ms: focus check 98–341 ms (the first dictation is the slowest), paste helper 82–123 ms.

## Real dictations (installed app 0.1.10, prefill + early cleanup, debug log, 2026-11-01, 25 dictations of 2–41 s)

- Mistral `stopMs`: median about 620 ms (431–1906; one batch fallback after a realtime timeout).
- Prefill (12 cleanups used it): `prefillWaitMs` was 0 in 11 of 12. The prefill (median about 290 ms) had ended before Mistral did. Once it was 927 ms: a 2.5 s dictation whose prefill took 1415 ms. `restChars` 64–85, and 51 of them are the closing `</transcript>` text, so Luna had only the last word or two left to read.
  - **So a rolling prefill has almost nothing left to save**: at most the rare slow prefill (1 in 12 here).
- Luna with the prefill (`lunaMs`, from the cleanup request to the full answer): median about 1560 ms (1280–2594). This is now most of the wait, and the reading is already done, so it is mostly Luna writing the answer.
- Early cleanup: sent 17 times, 11 hits (65%), 6 misses. **Hits are not faster**: from the early send to the answer took a median of about 2370 ms (1360–3840), against about 1560 ms for a prefilled cleanup, because the spare socket reads the whole text with no prefill. The early send is only 50–600 ms ahead of Mistral, so this eats the head start. The longest dictations (23–41 s) took 2.2–3.8 s on a hit.
- Release → paste: about 2.5 s with a hit and about 2.5 s with the prefill (similar lengths: median 9.5 s and 10.3 s). Same result as the replay: no gain.

## Cleanup guesses on prefilled spare sockets (built 2026-11-01, released in 0.1.11)

- The user's idea: Luna is cheap, so keep several prefilled sockets and guess the end of the sentence, even before key release.
- Built: 3 spare sockets. While the user speaks, the spares read the text every 15 words (rolling prefill, skipping the main socket, whose prefill at release already ends before Mistral does). A 50 ms loop from the start of the recording sends a guess to a free spare once speech end + 880 ms passed and no new words came for 150 ms, and again each time the text changed. A guess continues its spare's prefill, so Luna reads only the last words. The cleanup uses the first guess with exactly its text.
- Replay (`cleanup-replay.cjs`, 21 recordings ≤ 30 s, each once per mode, order turning, 2026-11-01):

| Mode                     | Release → cleaned vs base | Hits | Guesses (median) | Before release |
| ------------------------ | ------------------------- | ---- | ---------------- | -------------- |
| `guess` (+880 ms)        | **−414 ms** (all 21)      | 14   | 2                | 1              |
| `guess-fast` (+630 ms)   | −320 ms                   | 19   | 3                | 2              |
| control (did nothing, 3) | +6 ms                     |      |                  |                |

- On a hit (`guess`), Luna's answer came 1568 ms after Mistral's final text, against 2026 ms in base: the guess went out a median 417 ms after release, about 380 ms before Mistral's final text, and read only the last words. The 4 misses had their last guess before release (the user spoke on); they used the main socket like base.
- `guess-fast` hits more often, but saves less. Kept +880 ms.
- **Luna's first token is most of its time**: in this replay, 1.38–1.48 s from request to first token (median), even with only ~70 characters left to read, and about 0.3 s more to write the answer. So the earlier guess from the 0.1.10 logs ("mostly writing") was wrong. `firstTokenMs` is now in the app log (0.1.11) to check it on real dictations.

## Local cleanup models on the GPU (2026-12-10)

Research only, no app change. Full report, scripts and plan: `only-whispers-+personal/+ai/local-cleanup-models-2026-12-10/` (`report.md`, `plan.md`). PC: RTX 4060 Laptop 8 GB, Vulkan. Reviewed by a GPT 6.2 Sol helper (text-free copy); its fixes are in the report (R7).

Speed of the cleanup request only, warm server, 15 short (6–12 words) and 15 long (50+ words, up to 252) saved dictations, 3 runs each (45 per band), median / p90 from sending the request until the stream closes. These are the tested setups only:

| Model and runtime | Short | Long | GPU memory |
| --- | ---: | ---: | ---: |
| Qwen3.5-4B Q4_K_M, llama-server b13146 Vulkan, plain decoding | 283 / 350 ms | 1518 / 4123 ms | 2886 MiB |
| Same with speculative decoding and Parakeet loaded | 324 / 394 ms | 1100 / 2283 ms | 2900 MiB |
| Qwen3.5-2B Q4_K_M, llama-server Vulkan, short prompt | 206 / 249 ms | 1037 / 2410 ms | 1496 MiB |
| Same model family (int4 ONNX), Foundry Local WebGPU | 1306 / 2121 ms | 8919 / 19872 ms | 2077 MiB |
| OpenWhispr Text Edit 2B, llama-server CPU, 8 threads (15 per band) | 1589 / 2139 ms | 8894 / 19461 ms | – |

- The Luna numbers above in this file came from other inputs and dates, so the time saved before paste was not measured. A direct claim needs a small same-input test in the app.
- The 850-token cleanup prompt stays cached in llama-server (`--parallel 1`); first token after 50–140 ms. Most of the time is writing the answer.
- Speculative decoding (`--spec-type ngram-cache`) saves 30–45% on long dictations; on short ones the effect varies by model. For the 4B it changed 9 of 90 replies (not judged), so the plan ships plain decoding first.
- With Parakeet loaded on the same GPU, the LLM times showed small changes in this test (separate runs, used one after the other). GPU memory in use with both and the desktop: 6103–6215 MiB of 8 GB.
- node-llama-cpp was about as fast as llama-server (same text 30/30) but is bigger and runs in the app process. One-time observations: a new llama.cpp build took 20.6 s on its first request (likely the Vulkan shader compile); node-llama-cpp 11.7 s once.
- CPU-only is too slow for cleanup. Foundry Local's CUDA engine needs a system CUDA 12 + cuDNN 9 install (not tried).

Quality, blind judging by Opus helpers of saved history rows where the outputs differ. Fairest comparison, the same 40 rows: Luna rated higher on 13, Qwen3.5-4B (app prompt) on 6, tied on 21 (Luna 30 good / 2 fail; 4B 22 good / 1 fail). On the Flow clips the 4B was good in 18 of 33 and failed in 2. Other local models were rated lower in their packs (Qwen3.5-2B short prompt, OpenWhispr Text Edit 2B, 0.6–0.8B fine-tunes). Fail counts are too small to compare fail rates with Luna. The clear pattern: local models edit less, so fillers, rough sentences and misheard names stay.

- Word-difference scores against Luna were misleading: they ranked the models that change least as best. Use blind judging for quality.
- Rule checks (32 synthetic): OpenWhispr 2B 32/32, Qwen3.5-4B 26/32 (2 of 5 self-corrections kept, spoken "period" and "new paragraph" kept as words). With a short prompt the 4B once followed an instruction inside the text; with the app prompt it never did.
- Recommendation (phase 1, replaced below): local cleanup as an opt-in next to Luna. The route is chosen at recording start and kept (no race, no deadline, no Luna prefill or guesses in local mode). After a local failure: Luna or raw text, as a user setting.

### Follow-up: speed and quality by length (2026-12-11)

Same folder, `report.md` R2 follow-up and R11/R12. No new Luna calls.

Luna in the app, cleanup request to result, from the debug logs (2026-10-31..11-02, 138 calls; words estimated from the result length), against local Qwen3.5-4B Q4_K_M on llama-server Vulkan, plain decoding (45 requests per band), median / p90 ms:

| Words | Luna | Qwen3.5-4B | Qwen3-4B-2507 | Qwen3-4B-2507, CUDA + spec |
| --- | ---: | ---: | ---: | ---: |
| 6–12 | 1395 / 1975 | 320 / 386 | 177 / 245 | 95 / 158 |
| 13–25 | 1397 / 1968 | 463 / 600 | 298 / 426 | 105 / 206 |
| 26–49 | 1486 / 1757 | 845 / 1033 | 631 / 825 | 184 / 418 |
| 50–99 | 1868 / 2513 | 1400 / 1685 | 1077 / 1424 | 290 / 730 |
| 100+ | 2393 / 9828 | 3221 / 5282 | 2028 / 4705 | 790 / 1635 |

- CUDA is at most 16% faster than Vulkan per request (decode is limited by memory speed). Ollama (same engine) is no faster. Q8_0 4B spilled out of GPU memory on Vulkan (8 t/s).
- Qwen3.5-4B is slower than the plain-attention Qwen3-4B-2507 mainly when reading the new transcript (time to first token 139 vs 32 ms) and from a bigger output layer; its hybrid kernels are about 3% of decode time on Vulkan. Speculative decoding helps plain-attention models 3–4x, Qwen3.5-4B only about 1.3x.
- Quality by length, blind and paired (Opus judges, 60 rows per band per reference): up to 12 words no clear difference from Luna or Wispr Flow in this sample (a small gap could be missed); 13–49 words Luna is a little better (good vs minor, no Qwen3.5-4B fails on the Luna set; a fragile lead, one flipped row removes it) and no clear difference from Flow; 50+ words Luna (26 rated higher, 0 lower, 23 tied) and Flow are clearly better. Fillers, names and sentence count gave no clear extra signal beyond length, but those groups are small. Luna's times in the table are saved successful calls from an older build, with words estimated from the answer length.
- History data: rows from 2026-11-21/22 (ChatGPT sign-in outage, commit `3eac49e9`) are marked as cleaned but are most likely not Luna output (44 of 46 unchanged); leave them out of any Luna comparison or training. Live Mistral dictations are never marked as cleaned.
- Recommendation (waiting for the user): once downloaded, route by length by default: under 50 words local, 50+ Luna. The mode is fixed at recording start, before any warm-up; the route is fixed when the live text passes 49 words or once the final text is known after key release; no text goes to Luna before the route is Luna. "Never use Luna" or signed out: local, or raw text when the runner is down, also for Retry and upload.

### In the app: CUDA, guard and quality (2026-12-11)

Branch `local-cleanup`. Notes, logs and patches: same folder, `phase2/notes.md`.

- **Vulkan was slow in about half of the server starts** on this RTX 4060: 6–7 tokens/s instead of 60–67 (5 of 8, 3 of 6, 0 of 4 starts per batch), and a slow server stayed slow. Same from plain Node and with the app's flags and env; cause not found (some slow starts had ~1.1 GB in shared memory, some had none). CUDA (b13146, same model and flags) was fast in 22 of 22 starts; 6 alternating pairs: Vulkan slow 3/6, CUDA 0/6. So the app ships CUDA 12.4, NVIDIA only. The slow condition was gone after about 14:40 that day, so later Vulkan controls were all fast.
- CUDA in the dev app, 10 runner starts × 3 cleanups through the app's IPC and prompt: 30/30 at 59–70 tokens/s, 230–675 ms, ready in 4.6–5.4 s. GPU memory: cleanup 2973 MiB, GPU speech with its model 797 MiB, whole GPU peak ~6.1 of 8 GB.
- GPUs without ready-made CUDA code (forced with `CUDA_FORCE_PTX_JIT=1`) take 2.5–5.3 min on the first start and every start without `APPDATA` (no code cache). With `APPDATA` later starts take ~6 s.
- GPU speech (`gpuSpeech.js`, Vulkan) was fast in 6 starts, but the Vulkan controls were fast at the same time, so it is not settled. Repeat when the slow condition is back.
- Output guard on the phase-1 outputs (shipping model, outage rows left out): good rows wrongly rejected 3 of 201, fails caught 4 of 8.
- Spoken "new line": the model joined dictated lines unless the request says to keep them. With that note (added only when the transcript has a line break) 6 of 6 break checks pass; an answer with fewer lines than dictated is rejected. Rule checks on the local path: 26/32, the same misses as phase 1 apart from two dictionary words the dev app lacked; spoken punctuation 2/2.
- Held-out Luna-set rows (6–49 words, none judged before), shipped local route: 122 of 129 cleaned locally, 7 rejected by the guard (5 negation, 1 added words, 1 number). Blind Opus judge on 60 rows where the local text differs from Luna: local 26 good / 31 minor / 3 fail, Luna 41 / 15 / 4; paired, Luna better on 18, local on 7, same on 35. Local edits less (more "minor"), with no more fails.

## Is speech cut at key release? (2026-12-11)

Idea from the Hex app (anomalyco/hex): keep recording 200–600 ms after key release until 160 ms of quiet. Today both paths stop the audio at once on release (`stopRecording` and `_finalizeStreamingRecording` in `audioManager.js`), and no audio from before key-down is kept.

Scanned all 640 saved recordings (631 decoded, start and stop cues removed, 20 ms frames). Quiet at the end: median 260 ms, p25 140 ms, p10 60 ms. 38 had no quiet frame at the end. 19 (3%) had loud sound in at least 8 of the last 10 frames, close to their speech level. Of those 19, 14 have a transcript, and 13 of those end with a complete sentence. The sound is likely breath, a trailing sound or the key click. One looks cut or trailed off. 5 have no text. Script: `+ai/release-tail-2026-12-11/` (`tail.cjs`, `last-words.cjs`).

Verdict: a release tail would add 40–200 ms to every dictation to save about 1 in 600. Not worth it. Not checked by listening.

## Field context: text around the cursor (2026-12-16)

Cleanup now sees up to 500 characters before the cursor and 200 after it (CLAUDE.md, Field context). Eval: `fit-eval.cjs` in `only-whispers-+personal/+ai/field-context-build-2026-12-16/`, 70 Luna chats. It used 12 real raw transcripts (6–40 words), each one sent once with no context and once with each of 4 made-up English fields. It also used 6 foreign fields and 4 mixed fields.

| Field | Starts lowercase | Ends with a period | Backstop rejected | Median ms |
|---|---|---|---|---|
| Mid sentence, text after | 7/12 (+4 start with "I") | 5/12 | 2 | 1028 |
| Mid sentence, end of field | 8/12 (+3 "I") | 11/12 | 1 | 900 |
| After a full sentence | 0/12 | 11/12 | 0 | 821 |
| Empty | 0/12 | 12/12 | 0 | 776 |
| No context (control) | | | 0 | 936 |

- Each rejected answer added 5–13 words, some taken from the field. That is the case the backstop (`fieldContextRejection`, `different_text`) is for, and the raw text was pasted instead. None of the 12 no-context answers would be rejected by the same rule.
- Foreign fields (German, Italian, Spanish; the English gate turned off for the test): Luna translated or mixed the language. The backstop caught 3 of 6. The gate keeps these fields out in the app.
- Mixed fields (English with a German word): no rejection, and both German words the speaker said were kept.
- English gate (`gate-check.cjs`, free): 38 of 39 English fields pass (the miss was a test artifact). 28 of 29 non-English fields are blocked; one French line passed because its words are also English ("message", "bureau").
- The paste no longer changes the case or the final period (user, 2026-12-16: "As long as it is the AI to decide and not some script with heuristic"). A Hunspell first-word rule and a period rule ran for a day; on saved answers and history they made no wrong change, but they were removed for that reason. The paste fits only the spacing.
- Prompt round 2 (`fit-eval-2.cjs`, 42 Luna chats, the same 12 transcripts found again as the 12-row window that best matches the saved controls): a stronger `FIELD_CONTEXT_SUFFIX` (output is inserted at the cursor, the app never fixes case or punctuation, one example). "Text after": lowercase start 7/12 → 10/12 (+2 "I"), ends with a period 4/12 → 0/12 (any end punctuation 5 → 1, a "?"), backstop 2 → 1 (a translation). "End of field": lowercase 8/12 → 12/12, ends with a period 9/12 (right, the field ends there). Controls (no context) unchanged: 12/12 start with a capital, 9 end with a period, 11 with any end punctuation. "Hey Marco " (6 chats): 4 lowercase, 1 "I", 1 capital ("What …?"), the model's call.
- But round 2 lowercased the pronoun in 3 answers ("i checked"). Round 3 (`fit-eval-3.cjs`, 7 chats, only the transcripts whose control starts with "I") names "I", "I'm", "I'll", "I've" as never lowercased: 0 of 7 lowercase "I". One "text after" answer then ended with a period, with the same words as in round 2: run-to-run variation. Total 49 chats; the final prompt was not rerun on all 36 cases.
- Speed replay (`cleanup-replay.cjs`, mode `context` against `guess`): not measured. Mistral answered 429 to every stream on 2026-12-16. Run it again when Mistral works.

### Prompt rounds 0–5 (2026-12-17, 290 Luna chats, no change kept)

Scripts: `prompt-rounds/` in the folder above (`run-round.cjs`, `score.cjs`, `qwen-run.cjs`). Tuning set: 36 cases from the 12 transcripts above (12 "text after", 12 "end of field", 6 "Hey Marco ", 6 after a full stop), plus 6 selection cases (a word selected mid-sentence, the dictation starts with it; 2 made-up transcripts, one of them 52 words). Saved no-context answers serve as the controls. Held-out set: 12 other history transcripts in new fields (colon, list item, comma, "Hi John ", a capital or a digit after the cursor, a URL, code, an empty field), frozen and run only in R0 and R5.

- R1: selection note in the intro, "start lowercase even when the transcript … is several sentences long", "later sentences start with a capital", a selection example. R2: the "I" exception first, the "later sentences" line removed, an "I" example. Both made lowercase "i" (2 each) and dropped the selected word once.
- R3 = R0 + 3 small notes (selection runs straight into the output, "period or a question mark", "even when the field is in another language"). R4 = R3 + "that sentence ends inside after_cursor, which already has its end mark". R5 = R4 again.
- R4 and R5 used the same prompt and still differ by 2 lowercase "i" and 2 end marks: the noise between runs is as big as any change. On held-out, R5 ended 2 more answers with a period before text that goes on (0/3 against 2/3), so the current prompt stays.
- Selection: on the current prompt all 6 selection cases (with the 52-word one) start lowercase and keep the word once. A real failure on 2026-12-17 (0.1.37, 56 words, "Is that " + selected "the", Luna wrote "The") could not be traced: the `Field context` line is a debug log, so at the default level it is never written.
- Local Qwen (one-off server, same args, temperature 0, no spoken formatting): the same answers for both prompts. It mostly ignores the cursor rules (lowercase start 1/7, no end mark before text that goes on 0/3), and the backstop rejects 4 of 12 answers, so those paste raw or go to Luna.

| Tuning set (42 cases) | R0 | R1 | R2 | R3 | R4 | R5 |
|---|---|---|---|---|---|---|
| Lowercase start (mid sentence, selection) | 30/30 | 28/30 | 28/30 | 29/30 | 30/30 | 28/30 |
| Capital start (I, names, after a full stop) | 13/13 | 10/12 | 8/11 | 14/14 | 14/14 | 11/13 |
| No end mark when the text goes on | 12/14 | 12/14 | 9/14 | 12/14 | 12/14 | 14/14 |
| End mark at the end of a field | 27/28 | 28/28 | 27/28 | 27/28 | 28/28 | 27/28 |
| Selected word kept once | 6/6 | 5/6 | 5/6 | 6/6 | 5/6 | 6/6 |
| Lowercase "i" | 0 | 2 | 2 | 0 | 0 | 2 |
| Rejected by the backstop | 2 | 1 | 0 | 1 | 0 | 0 |
| Words differ from the no-context answer | 17/41 | 19/41 | 15/41 | 16/41 | 16/41 | 16/41 |

| Held-out set (12 cases) | R0 Luna | R5 Luna | R0 Qwen | R5 Qwen |
|---|---|---|---|---|
| Lowercase start | 7/7 | 7/7 | 1/7 | 1/7 |
| Capital start | 1/2 | 1/2 | 3/3 | 3/3 |
| No end mark when the text goes on | 2/3 | 0/3 | 0/3 | 0/3 |
| End mark at the end of a field | 7/8 | 8/8 | 8/8 | 8/8 |
| Lowercase "i" | 0 | 0 | 0 | 0 |
| Rejected by the backstop | 0 | 0 | 4 | 4 |

Most "words differ" cases change 1 word, the same in every field type (a stable second cleanup choice). The 2 big ones are the one non-English transcript, translated in an English field.

### Local Qwen rounds (2026-12-17, free, kept: example turns)

`qwen-run2.cjs` sends what `local.ts` sends (spoken formatting, the line-break note, both guards, the app's server args, temperature 0) on a one-off `llama-server`, stopped after. Same sets as above; controls are local no-context answers. Temperature 0 makes a run repeatable, so a 1-case change is still treated as noise only because the sets are small.

| Tuning set (42) | q0 (current) | q1 rule after the transcript | q2 q1 + "never repeat field words" | q3 3 example turns | q4 assistant prefill | q5 = q3 again |
|---|---|---|---|---|---|---|
| Lowercase start | 6/30 | 13/30 | 7/30 | 7/30 | 1/30 | 7/30 |
| No end mark when the text goes on | 2/14 | 1/14 | 2/14 | 2/14 | 2/14 | 2/14 |
| End mark at the end of a field | 26/28 | 26/28 | 26/28 | 26/28 | 26/28 | 26/28 |
| Selected word kept once | 3/6 | 1/6 | 1/6 | 3/6 | 0/6 | 3/6 |
| Rejected (local guard or backstop) | 1 | 6 | 2 | 1 | 33 | 1 |

| Held-out set (12) | q0 | q5 (example turns) |
|---|---|---|
| Lowercase start | 1/7 | 0/7 |
| No end mark when the text goes on | 0/3 | 0/3 |
| End mark at the end of a field | 8/8 | 8/8 |
| Rejected | 4 (different_text, much_longer ×2, added_words) | 0 |
| Median request time | 529 ms | 484 ms |

- Qwen 3.5 4B does not follow the case and period rules, whatever the wording: q1 lowercased more only by copying the text before the cursor (all 6 rejections were field words). A prefill of the answer with before_cursor made the server echo it (33 rejected); cutting the echo would rewrite the output, so it was dropped.
- Kept: the 3 example turns (`fieldExamples` in `local.ts`, only with a field context). They stop the field copying on held-out (4 → 0 rejected), with no slower median (tuning 406 → 416 ms, held-out 529 → 484 ms). The no-context request is unchanged. Case and period on the local path stay the model's weak spot; a long dictation (50+ words) goes to Luna anyway.

### Local Qwen rounds 2 (2026-12-17, free, kept: JSON position first + 8 examples)

q0–q4 had thinking off and only 4 ideas, so more were tried with `qwen-run3.cjs` (same sets, same rules: prompt or request only, temperature 0, the app's answer budget unless noted). The exact text of every variant and all numbers: `field-context-build-2026-12-16/prompt-rounds/local-variants-report.md` in the personal folder.

| Tuning set (42) | Lowercase start /30 | No end mark /14 | Selection /6 | Rejected | Median ms |
|---|---|---|---|---|---|
| q3 3 example turns (before this round) | 7 | 2 | 3 | 1 | 362 |
| q6 EXAMPLES header says "no field context" (conflicting rules) | 6 | 2 | 3 | 1 | 425 |
| q7 short prompt (core rules + cursor rules only) | 1 | 1 | 2 | 24 | 533 |
| q8 one line with a ⟦HERE⟧ marker | 12 | 2 | 4 | 4 | 441 |
| q9 JSON: `position` first, then `text` | 23 (3 lowercase "i") | 2 | 4 | 2 | 683 |
| q10 thinking on, budget 256 | 7 | 3 | 0 | 9 | 4540 |
| q11 8 example turns | 8 | 2 | 5 | 3 | 437 |
| q12 q9 + 8 JSON example turns | 18 | 2 | 6 | 2 | 568 |
| q13 q9 + an `ending` decision (`goes_on`/`ends`) | 16 | 3 | 1 | 6 | 837 |
| q14 q13 + 8 JSON example turns | 18 | 2 | 6 | 1 | 611 |
| q16 q12 as shipped (app budget) | 19 | 2 | 6 | 2 | 560 |

| Held-out set (12) | q3 | q16 |
|---|---|---|
| Lowercase start | 0/7 | 3/7 |
| No end mark when the text goes on | 0/3 | 0/3 |
| End mark at the end of a field | 8/8 | 7/8 |
| Rejected | 0 | 0 |

- Kept: q16 (`JSON_RULES`, `fieldExamples` with a `position`, `response_format` json_schema in `localCleanup.js`). Only `text` is pasted, as written; a request without a field context is unchanged.
- Delay on the same server, q3 against the same request: +91 to +152 ms (4 pairs), about +30%. It comes from the 8 examples and the JSON wrapper.
- The end mark is not fixed by any prompt. Asked to decide `ending` first (q13, q14), Qwen picked `goes_on` right in 10 of 12 cases and still ended 9 of those with a period. The decision is right; the text does not follow it.
- Thinking makes each request about 4 s slower and does not help. A short prompt makes Qwen copy field text (24 rejected).

### Local Qwen keeps fillers (2026-12-17, free, kept: a filler line + fillers in 4 examples)

Qwen 3.5 4B left "uh" or "um" in some short dictations, although the cleanup prompt says to remove fillers. Only the request was changed (system prompt, example turns, note); nothing edits the answer. Runner: the app's real `local.ts` with its exact request, sent to my own llama-server (the app's binary, model and args, temperature 0, `-ngl 20` because the GPU was shared; the same for every variant). Scripts, sets, exact variant texts and all numbers: `qwen-fillers-2026-12-17/report.md` in the personal folder.

Sets: the 191 completed history dictations of 3 to 49 words with uh/um/er/erm/hmm (odd ids tuning 86, even ids held-out 105); 41 dictations with "like"/"you know" labeled by hand (18 filler uses, 29 real); 20 made-up look-alikes ("I like it", "do you know him"). Each ran without a field context and with one of 3 made-up English contexts. q16 sets for the field-context scores.

| Tuning | uh/um left /86 (none / ctx) | Filler like left /18 | q16 lowercase /30 | Selection /6 | q16 rejected |
|---|---|---|---|---|---|
| Before | 3 / 8 | 6 / 9 | 22 | 5 | 3 |
| Note "Delete every filler word (uh, um, er, hmm)" when the transcript has one | 1 / 0 | 6 / 10 | **14** | 5 | 0 |
| Filler line at the end of the system prompt (with a like/you know clause) | 1 / 4 | 4 / 8 | 22 | 5 | 1 |
| 4 plain examples without a field context | 3 / - | - | - | - | - |
| Fillers in 4 of the 8 field examples | 3 / 5 | 6 / 4 | 21 | 5 | 2 |
| 2 more filler examples (10 turns) | 3 / 5 | 6 / 7 | **18** | 5 | 2 |
| Line with like clause + fillers in examples | 0 / 0 | 4 / 5 | 22 | **4** | 1 |
| **Kept: short uh/um line + fillers in examples** | **0 / 0** | 6 / 4 | 21 | 5 | 1 |
| Same, line before the JSON rules | - | - | 20 | 5 | 0 |

| Held-out | uh/um left /105 (none / ctx) | Rejected | q16 lowercase /7 | End mark /8 |
|---|---|---|---|---|
| Before | 7 / 13 | 5 / 5 | 3 | 7 |
| Kept | 3 / 3 | 5 / 5 (same reasons) | 4 | 7 |

- Kept (`local.ts`): `FILLER_RULE` ("Filler words: always delete uh, um, er, erm and hmm, wherever they are in the transcript, also at the start.") ends the system prompt in both modes, after `JSON_RULES` with a field context; 4 field example transcripts got a filler (one with a real "like" kept in its answer).
- A note in the user message fixes fillers but breaks lowercase: all 8 lost cases were ones where it fired. The same line before the JSON rules also costs lowercase. The like/you-know clause made Qwen drop a leading "we" that replaced a selected "we", in both runs.
- No variant dropped a real "like" or "you know" in the look-alikes (0 of 20). No-end-mark-when-text-goes-on stayed 2/14.
- Left: a sentence-initial "Uh," in long dictations (3 + 3 held-out), and filler "like" without a field context (6 of 18, unchanged).
- Noise: a repeat of the old request on q16 gave the same scores, rejected 2 against 3.

## Compressed recordings and Parakeet (2026-12-16)

Saved recordings were Chrome Opus, stereo, about 129 kbps (704 files, 158 MB, 9,786 s). Both channels hold the same signal (left minus right at −63 to −84 dB). 30 of them (1,123 s: 3 under 1 s, 7 short, 10 median, 10 longest) were copied and re-encoded with the app's ffmpeg-static 6.1.1, then each copy ran once through the app's `LocalSpeechModel` on the CPU (sherpa INT8, no GPU runner). Word edits against the original's text, fillers removed (2,002 words). Scripts: `only-whispers-+personal/+ai/compress-recordings-2026-12-16/`.

| Copy | Size | Word edits |
|---|---:|---:|
| Same file, second run | 100% | 0.00% |
| Lossless 24-bit FLAC | – | 2.85% |
| 16-bit WAV | – | 4.30% |
| Stereo Opus 128k | 76.5% | 2.95% |
| Mono Opus 64k | 49.3% | 2.85% |
| Mono Opus 48k | 37.7% | 5.00% |
| Mono Opus 32k (8 kHz cutoff / plain) | 25.2% / 25.4% | 5.99% / 6.24% |
| Mono Opus 24k (8 kHz cutoff / plain) | 19.3% / 19.4% | 6.39% / 9.09% |
| Mono Opus 16k / 12k | 13.6% / 10.5% | 8.49% / 10.09% |

- **Parakeet's text moves with inaudible changes.** The FLAC copy decodes to the same 16 kHz samples within −135 dB (float rounding), with the same 30 s cut points and the same cue removal, and still changes 2.85% of words. So two recordings of the same speech can't be compared word for word below about 3–4%.
- 0.1.38 kept new recordings as mono Opus 64k on this result. The GPU test below showed it was wrong, and 0.1.39 keeps recordings as recorded.
- `-application voip` was no better than the default `audio`. At 12k–32k voip, one 2.7 s clip came back empty.

## Compressed recordings on the GPU (2026-12-17)

The CPU test above hid the effect: sherpa INT8 changes about 3% of words even for a lossless copy. The GPU runner (nemo-speech Vulkan) gives the same text for the same file every time, so it shows what re-encoding does. 100 real recordings (34 short, 34 medium, 32 long, 2,162 s, 4,486 words), each copy run once through `LocalSpeechModel`. Exact = same text as the original. Word edits against the original's text, fillers removed. History = the 704-file history at that setting (original 158.2 MB).

| Copy | GPU exact | GPU word edits | CPU exact | CPU word edits | History |
|---|---:|---:|---:|---:|---:|
| Same file, second run | 100 | 0.00% | 100 | 0.00% | 158.2 MB |
| Lossless 24-bit FLAC | 96 | 0.04% | 61 | 3.36% | 799 MB |
| Mono Opus 64k (0.1.38) | 69 | 1.03% | 43 | 3.56% | 79.7 MB |
| Mono 96k / 128k / 160k | 75 / 78 / 79 | 0.69 / 0.74 / 0.60% | – | – | 122 / 163 / 205 MB |
| Mono 96k CBR | 83 | 0.40% | 47 | 3.91% | 121 MB |
| Mono 128k CBR | 85 | 0.65% | 47 | 3.52% | 161 MB |
| Stereo 64k / 96k / 128k / 160k | 61 / 70 / 83 / 77 | 1.74 / 1.47 / 0.82 / 0.80% | – | – | 68 / 93 / 125 / 159 MB |
| Left channel only 64k / 96k / 128k | 68 / 74 / 76 | 0.87 / 0.51 / 0.78% | – | – | 80 / 122 / 163 MB |

- **No Opus setting comes near the lossless copy.** The best is 85 of 100, and it is bigger than the original. The original is already lossy Opus, so any new Opus encode moves the samples Parakeet hears (−25 dB error at 64k, −33 dB at 160k; FLAC −110 dB), and the GPU model flips words that were a close call.
- The changes include changes of meaning, which FLAC never made: "why" → "what", "correcting" → "collecting", "these things" → "this thing", words dropped or added.
- Other options changed little: `-vbr constrained`, `-frame_duration 60`, the left channel only, or the average of both channels. Lossless storage (FLAC) is 5 times bigger than the original.
- So 0.1.39 keeps recordings as recorded, and the history was restored from the backup (704 files, hash and modified time checked). Scripts and results: `only-whispers-+personal/+ai/compress-recordings-2026-12-16/phase6/`.
- The next section measures against Wispr Flow's text instead, and 0.1.42 compresses again.

## Compressed recordings against Wispr Flow's text (2026-12-18)

The user wants compression with the smallest loss. The yardstick is Flow's saved text (the 520-clip set above: 509 clips with text, 18,878 words, fillers removed), not our own text. Each Flow WAV was first encoded like a Chrome recording ("today": stereo Opus 128k CBR, 48 kHz, 60 ms frames, 129 kbps), then re-encoded the way the app would. Engines: the app's GPU worker (nemo-speech Vulkan, with its CPU second try) and the CPU worker. Pass = the mean of 3 encodes (the setting, and the same with the volume moved by ±0.5%) is at most 5% above today's mean of 3. Size = MB per minute on 15 real app recordings (today 0.974).

| Setting | MB/min | GPU word diff | Change | CPU word diff | Change | Pass |
|---|---:|---:|---:|---:|---:|---|
| Today (stereo Opus ~130 kbps) | 0.974 | 6.62% | 0 | 9.25% | 0 | – |
| **Mono 32k, 16 kHz input (0.1.42)** | **0.255** | 6.81% | +2.9% | 9.61% | +3.9% | **yes** |
| Mono 24k, 16 kHz input | 0.196 | 6.94% | +4.7% | 9.97% | +7.8% | no (CPU) |
| Mono 24k voip | 0.198 | 6.73% | +1.7% | 10.64%* | +15% | no (CPU) |
| Mono 20k, 16 kHz input | 0.166 | 6.84% | +3.2% | 10.36%* | +12% | no (CPU) |
| Mono 16k, 16 kHz input | 0.137 | 6.92% | +4.4% | 10.72%* | +16% | no (CPU) |
| Mono 24k voip, 16 kHz input | 0.195 | 6.97% | +5.2% | – | – | no |

\* one encode. Single GPU encodes (no means): mono 24k / 32k / 40k / 48k / 64k at 48 kHz 7.0 / 7.0 / 7.1 / 6.8 / 6.7%, 32k CBR 7.1%, 32k voip 7.1%, 32k at 24 kHz 6.9%, 12k at 16 kHz 6.9%, MP3 32k 6.9%, AAC 48k 6.7%, Vorbis 48k 6.8%, AMR-WB 6.9% (0.184 MB/min), FLAC 16 kHz 6.62% (1.0 MB/min). The raw Flow WAV: 6.66%.

- **16 kHz input is the best per bit.** Parakeet reads 16 kHz, so `-ar 16000` spends no bits above 8 kHz. Plain mono 32k at 48 kHz failed (7.03%, +6.2%).
- **One encode is not enough on the GPU.** The same setting with the volume moved by 0.5% scored up to ±3% apart, and smaller settings sometimes beat bigger ones. The same file twice gives the same text (520 of 520), so the noise comes from the encode, not the runner.
- **The CPU model decides.** It goes down step by step with the bitrate: 9.4 / 10.0 / 10.4 / 10.7% at 32k / 24k / 20k / 16k (first encode). Today's 3 encodes were 9.32 / 9.33 / 9.11%.
- Meaning changes against today's text (clips with a changed number, "not", person or name): mono 32k at 16 kHz input 43 of 520 on the GPU (a 0.5% volume change alone gives 7–8) and 72 on the CPU (42–49). Many number changes are only the form ("ten" → "10"). Meaning errors against Flow barely move: GPU 138 → 142, CPU 160 → 161.
- The user's history (793 files) on 2026-12-18: 721 stereo files compressed, 71 files that 0.1.38 had made mono left alone, 1 kept (a 0.18 s clip just under the 0.9 correlation check). 173.7 MB → 51.7 MB. All decode, same length (0 ms), same modified time, no orphans. A copy of the originals (173.7 MB) is in `phase7/history/originals-2026-12-18/`.
- Scripts and results: `only-whispers-+personal/+ai/compress-recordings-2026-12-16/phase7/`.

## Cleanup after Nano, and custom instructions (2026-12-22)

Nano and Kiita text goes through Qwen or Luna again, like Parakeet text. All runs used the app's own path (`audioManager` to the output guard) on the RTX 4060 Laptop with Nano loaded too.

- **Qwen does not make Nano text worse.** 100 saved Nano texts, no custom instructions, changed texts graded blind: 47 changed, 5 clear fixes, 3 new errors, 8 bad on both sides, 31 fine on both sides. The guard rejected none. A Qwen request took 0.53 s (median) and 0.90 s (p90). So the length rules stay.
- **Custom instructions with two Qwen requests** (replaced on 2026-12-27, see "One Qwen request with custom instructions"). Test: 20 invented dictations (lists, code blocks, no final period, British spelling, fixed names, and traps such as quoted commands), rules locked first, 10 kept unseen.
  - The old wording ("only when they fit") passed 4 of 10. In one request, stronger wording put bullets on single sentences or made Qwen skip its normal cleanup.
  - Two requests (clean first, then only apply the instructions) passed 9 of 10 unseen cases. The miss kept a final period. No words were lost or added.
  - With an instruction saved, the second request took 0.59 s (median). The final guard rejected none of the 73 Nano texts that got an answer (the test server stopped after a timeout).
  - The final guard lets the second request change only words the instructions name. Before that, a review showed it accepted lost words such as "no" and "only".
  - Several rules at once are too much for Qwen: about 1 of 6 realistic sets came out fully right. It skipped a rule or the guard kept the clean text. So Luna applies the instructions when the user is signed in.
  - **Not measured: Luna with custom instructions.** The user skipped the live Luna test to release sooner. Only the route to Luna is tested, with a fake Luna.
- **No live drafts for Nano and Kiita.** They decode one window at a time. A decode took about 0.7 s, so a draft still running at release would delay the final text. Changed later the same day, see "Live drafts for Kiita".
- **GPU memory:** Nano and Qwen together used 4.9–5.1 GB of 8 GB, with 2.8–3.1 GB free.
- Scripts and results: `only-whispers-+personal/+ai/dictation-selection-2026-12-22/cleanup-step/`.

## Live drafts for Kiita (2026-12-22)

Kiita stops a running draft when the final audio comes, so Luna gets live words again without Mistral. Kiita runs on Qwen's llama.cpp b13146 with the strict checks on. RTX 4060 Laptop, Blender open, saved recordings played at real speed with the app's draft rules (from 3 s, as when Luna cleans alone).

| Release to speech text, ms | Clips | Without drafts, median / worst | With drafts, median / worst |
| --- | --- | --- | --- |
| About 27 s, all runs | 18 | 736 / 5,628 | 720 / 4,598 |
| About 27 s, card under 40% busy before the clip | 8 | 710 / 1,384 | 720 / 4,598 |
| About 27 s, card 40–97% busy before the clip | 4 | 2,013 / 5,628 | 1,374 / 2,425 |
| About 10 s, all runs | 16 | 385 / 2,270 | 359 / 2,721 |

The two "busy" rows come from the 12 clips where the load was read before the clip.

- **The final text was the same in all 34 pairs.** On the app's own path (worker and FFmpeg) it was the same in 7 of 7 recordings, 4 of them with a draft stopped at release.
- **Drafts do not make the speech text faster by much.** They are for Luna: release to clean text was 2,889 ms without early sends, 2,107 with early reads and 1,373 with a right guess (18 sends, 3 clips of 58–77 words).
- In 3 of 34 pairs the text came more than 0.5 s later with drafts (1.7, 1.8 and 3.6 s). A draft was running at release in one of them. The other two hit a moment when the card was busy, which also happened without drafts (5.6 s). So the app gives no drafts while the last finished decode took over 1 s. This happened in 7 of 34 clips.
- **A stop costs little.** 25 forced stops: 10 ms (median), 258 ms (worst), always the right text after it.
- **Same text as Kiita in 0.1.57** (b13581): 24 of 24 clips, card 94–98% busy. Median 0.1.57 / now: short 258 / 350 ms, 10 s 200 / 225 ms, 27 s 610 / 500 ms.
- **Strict checks:** none of 77 real recordings (105 pieces) was rejected. When a check does reject audio, Kiita answers with its normal repair and keeps running.

## Kiita against Nano (2026-12-22)

**Before three fixes, Kiita was 2 to 3 times slower than Nano, at any load. Now it is about 1.1 to 1.2 times slower on a busy card, and as fast as Nano while Blender works on the processor** (see "The two fixes" and "The third fix" below).

Before the fixes: same clips in turns, RTX 4060 Laptop, load read before each clip. "New" is the build on b13146, "0.1.57" the shipped one. Median / worst in ms:

| Load before the clip | Clip | Pairs | Nano | Kiita, new | Times slower (median) |
| --- | --- | --- | --- | --- | --- |
| Under 40% | all | 88 | 87 / 504 | 208 / 2,400 | 2.0 |
| 90% or more (Blender) | about 3 s | 29 | 135 / 295 | 289 / 1,106 | 2.0 |
| 90% or more | about 6 s | 25 | 154 / 264 | 392 / 1,210 | 2.4 |
| 90% or more | about 10 s | 11 | 221 / 283 | 655 / 1,173 | 3.4 |
| 90% or more | about 20 s | 13 | 341 / 2,317 | 1,386 / 4,687 | 3.0 |
| 90% or more | all | 78 | 171 / 2,317 | 449 / 4,687 | 2.5 |

- The 0.1.57 Kiita is the same: 2.0 times (65 pairs) and 2.5 times (27 pairs).
- **Kiita on the CPU** (8 threads), median: 3 s 259, 6 s 473, 10 s 885, 20 s 1,639 ms, worst 1,698. One run of 21 clips.
- **Why.** Too much work on the processor, not the waits for the card. All CUDA calls of both programs were counted. Clips of 11 and 19 s, medians:
  - One text step: Nano 1.2 to 2.6 ms, Kiita 5.9 to 6.5 ms. Nano sends a step as one stored card job. Kiita built each step again and sent 150 small jobs. Its 4 waits cost only 0.4 ms on a quiet card and 3 ms on a busy one.
  - The word times for the Dictionary check: 130 to 400 ms on the processor for each clip, even when no Dictionary word was heard. Nano has no such part.
  - The old test of several steps per visit (`CRISPASR_COHERE_V2_KSTEP`) could not show a gain: that code still waits for each write and read of each step.
- **The two fixes** (`kiita.patch`): the card stores the text step and runs it as one job, with one wait. And the word times skip a sum that is the same for all choices. A text step now takes 1.1 to 1.3 ms, the word times under 1 ms. Same clips in turns with Nano, median / worst in ms:

  | Load before and after the clip | Clip | Pairs | Nano | Kiita, fixed | Times slower (median) |
  | --- | --- | --- | --- | --- | --- |
  | 90% or more | about 3 s | 14 | 112 / 215 | 183 / 396 | 1.29 |
  | 90% or more | about 6 s | 10 | 167 / 313 | 210 / 449 | 1.17 |
  | 90% or more | about 10 s | 7 | 202 / 225 | 251 / 293 | 1.30 |
  | 90% or more | about 20 s | 8 | 280 / 331 | 343 / 523 | 1.21 |
  | 90% or more | all | 39 | 175 / 331 | 246 / 523 | 1.22 |
  | Under 40%, Blender works on the processor | all | 40 | 79 / 559 | 353 / 1,951 | 2.96 |
  | The same, a later run | all | 19 | 120 / 331 | 907 / 1,784 | 8.10 |

- **While Blender works on the processor, Kiita gets little processor time.** Blender uses 10 to 13 of the 32 threads then, and the whole processor is at about 63%, so it is not full. In one run with both programs in turns (10 clips each), Kiita's thread was on a small core in every phase and got 0.1 to 0.6 billion cycles per second. Nano's was on a large core and got 1.8 to 2.4. In that run Kiita needed 855 to 1,339 ms, Nano 112 to 527. Why Windows places them so differently is not known. In later runs Nano was on small cores too.
- **The third fix** (start of `kiita.cpp`): Kiita sets its own priority to "above normal" and turns off Windows power throttling for itself. If Windows refuses, it runs as before (checked with a build in which both calls fail: same texts). Shipped builds in turns, median / worst in ms, "times slower" from the medians:

  | Moment | Pairs | Nano | Kiita without | Kiita with | Times slower without / with |
  | --- | --- | --- | --- | --- | --- |
  | Blender fills the processor (90% or more), clips under 5 s | 13 | 304 / 464 | 645 / 1,484 | 330 / 864 | 2.12 / 1.09 |
  | The same, 5 to 15 s | 24 | 287 / 500 | 509 / 1,274 | 320 / 741 | 1.78 / 1.12 |
  | The same, over 15 s | 13 | 609 / 770 | 803 / 1,195 | 428 / 775 | 1.32 / 0.70 |
  | The same, all | 50 | 329 / 770 | 552 / 1,484 | 344 / 864 | 1.68 / 1.05 |
  | Card at 90% or more | 28 | 212 / 391 | 240 / 550 | 241 / 507 | 1.13 / 1.13 |

  - It was faster than the build without it in 45 of the 50 pairs on a full processor, and in 14 of 28 on a full card.
  - Kind of core, share of the time on a small one in four runs (the first two with my own load of 12 threads, the last two with Blender): with the fix 0, 0, 10 and 6%, without it 62, 2, 14 and 15%, Nano 47, 100, 60 and 93%.
  - Processor time in the first of these runs: 1.29 billion cycles per second with it, 0.45 without. In the others 1.3 against 0.8 and 1.1 on a full processor, and the same (2.2 and 2.1) when it was not full.
  - Kiita used 0 ms of processor time in 8 s of waiting. One dictation costs about 0.4 billion cycles, that is about 0.2 s on one of the 32 threads.
  - Another app (5 ms of work, again and again) took as long as before while Kiita wrote texts without a pause: median 103 ms without Kiita, 102 and 105 with the old and the new build on a full processor, and 61, 67 and 70 in a quieter run. Blender's own speed was not measured, since its load changes by itself every few seconds.
  - What is left: the sound step starts up to 8 new threads two times per clip and waits for the slowest. In the run with the largest gap that was 170 to 330 ms of waiting for 5 ms of work. `CRISPASR_MEL_SERIAL=1` would stop it. Not tried.
- **Kiita has more work on the processor than Nano:** the sound step (12 to 21 ms, 371 on a small core), the search for Dictionary words (12 to 29 ms, up to 144) and the start of the encoder's 1,800 card jobs. Before the fixes it was 5.7 times slower than Nano in those moments.
- **Texts.** Same text for all 21 test clips in every run. In 78 pieces of real recordings, 4 texts were different. In 2 the old build ran out of its 1 s for the Dictionary check, and the new one does not. In the other 2 the stored step changes 1 and 2 words (of 21 and 68), also without the Dictionary, and always in the same way. It is rounding: the raw scores differ by about 0.1 in every clip, and the text only changes where the two best words are 0.002 to 0.016 apart (checked step by step on 4 changed and 2 unchanged clips).
- **The changed texts are not better or worse as a group.** Checked against Nano's text and the saved texts of the app, without knowing which was which: of the 2 changed pieces one is equal and one is worse by a word. The 100 clips of the older study: 1 changed text, better by a word but still wrong, so 22 clear errors as before. 77 more recordings: 2 changed, one equal and one worse (5 of 8 words in a clip of 2.9 s).
- **The strict checks rejected nothing**: 0 of 68 pieces of real recordings, and 0 of the clips above.
- **The Dictionary check** writes the text a second time in 10 of 68 pieces, and changed the text in 3. On a busy card it added 581 ms (median), 1,016 at worst. It now ends after 1 s, and the first text stays. That happened in 1 of 68 pieces, and that piece lost its Dictionary change.
- **Real use is worse than these tests.** The user's 8 dictations with Kiita took 394 to 8,667 ms. In 3 of them our own tests ran on the card. The other 5: 1,563, 1,109, 394, 1,312 and 4,665 ms (median 1,312). Nano had a median of 428 ms and a worst case of 5,475 over 39 dictations.
- **Too little processor time is the likely cause of the slowest ones**, not proven for the installed app. In such a moment an 11 s clip took 1.6 to 1.8 s in our test with an idle card, against 0.3 to 0.6 s. In the 4,665 ms dictation the steps without the card were slow too: 2.4 s more before the text was ready, and 1.6 s for the paste. Slow cases came before Kiita as well: 12.0 s on 21 Dec, 4.5 s with Nano on 22 Dec.
- **Do not load several test programs at once.** Four of them (2.4 GB), together with Blender, pushed 1.3 GB of the user's Qwen off the card.
- **Blender alone can push Qwen off too.** With Blender at about 6 GB and no test running, only 91 MiB of Qwen's 2.7 GB stayed on the card. It fits the 6.5 s that Qwen needed at 19:10 UTC, but nothing measured the card at that moment.
- **Qwen's slow answers do not come from long texts.** Milliseconds per word (median): 63 on 21 Dec (146 runs), 70 on 22 Dec before 16:00 UTC (13), 151 after it (21). It took 3,405 ms for 6 words and 1,359 for 39.
- **Qwen was slow before Kiita too.** Median / worst: 1,118 / 19,693 ms on 21 Dec (178 runs), 1,731 / 4,084 with Nano on 22 Dec from 16:00 UTC (8), 2,745 / 7,419 in the first dictations with Kiita (7, two of them during our own test), 1,359 / 3,405 in the next ones (5).
- **Qwen is now the bigger part of the wait.** Dictations with Qwen, 19:48 to 20:37 UTC (6): Kiita 127 to 597 ms, Qwen 950 to 3,405 (median about 1,250), paste 364 to 553, release to paste 1,545 to 4,548.
- **Does Qwen lack processor time in the same minutes?** Probably not, see the priority test below. `llama-server` runs at normal priority without its own power throttling setting, like Kiita before the third fix. So the same thing can happen to it. We saw only one real answer up close, and there it used 2.4 s of processor time in 1.0 s, on a quiet PC. No dictation came while Blender filled the processor and we watched.
- **What happens to Qwen's time when Blender pushes it off the card? Only one case.** With 953 of about 2,720 MiB on the card, Qwen took 1,146 ms for 4 words, and all of it was back on the card within about 5 s. We have no time for an answer at 91 MiB. In 596 looks at the card on that evening, less than 1,000 MiB of Qwen was on it in 135. Our own test programs were loaded in part of them.
- **A higher priority for Qwen: tried, not used** (2026-12-22). `llama-server` one step above normal against normal, same text one after the other, saved short dictations, RTX 4060 Laptop, card about 90% busy with Blender.
  - Full processor (own load on all 32 threads), three clean runs, 46 pairs: median 387 against 388 ms, 719 against 937 at the 90th percentile, faster in 31 of 46, median ratio 0.98. Two runs before it: 0.85 (17 pairs) and 0.99 (18 pairs, while other tests of ours ran).
  - Processor about 61 to 63% busy, 75 texts: 1 to 3% faster. Turning off power throttling as well gained nothing more.
  - Same text in every pair. Another app and Kiita were not slower at the median. Their slowest cases were a bit slower in one run (another app 99%: 96 against 87 ms, Kiita 90%: 382 against 321 ms).
  - So we found no sign that its priority makes Qwen slow in real use. The likely cause left is the card: Blender fills it or pushes Qwen off. Not proven.

## Qwen calls of 5 to 19 s (2026-12-23)

From the app's logs: 273 Qwen calls, 20 to 23 Dec, RTX 4060 with 8 GB. Median 1,144 ms, p90 2,270, p95 3,405, worst 19,693.

- **The switch to Luna after 4.5 s, built on 23 Dec, was removed on 28 Dec.** The user wants only the number of words to pick the model, never the time. Now a slow answer of Qwen is used. Without an answer after 17.6 s (4 words) to 20.6 s (49 words), the raw text is pasted. 4.5 s now only means that the call logs the state of the card.
  - What it changes, from the logs of 23 to 27 Dec (the days with the switch, 224 dictations): 18 Qwen calls took over 4.5 s, and 14 of them went to Luna. By the new rule 15 of the 18 answers are used (4.6 to 14.7 s). The other 3 calls took 40 s or more, so they now give the raw text after 18 to 19 s. The card was full in all 3 (227 to 352 MiB free).
  - A longer text reaches Qwen only when nobody is signed in or after Luna failed. Its limit is higher: 24 s for 100 words, 37 s for 300, at most 60 s.
- **9 calls (3.3%) took 5.5 s or more.** No call was between 4,086 and 5,497 ms. So the limit was 4.5 s: a normal call does not reach it.
- **It is not endless writing.** The call that failed at 18.6 s had a limit of 121 tokens, about 2 s of writing at the normal speed. A longer answer ends as "incomplete", not as a timeout.
- **It is not one long wait behind an old request.** The slow call at 10:11:38 UTC came 10 s after an answer of 646 ms.
- **The likely cause is another program on the card, not proven.** Another project rendered full-size frames in Blender. The 12,846 ms call ran from 10:09:27.6 to 10:09:40.5, inside a frame that took 27 s and was saved at 10:09:40. The 18.6 s call ran inside the next film-size frame (10:11:28 to 10:12:16). On 22 Dec all 5 calls over 4.5 s had two or more frames saved within a minute, but so had 19 of the 25 faster ones. A call at 10:10:42 took 617 ms during a frame of the same size, and nothing read the card's memory in those seconds. From 23 Dec a slow call logs it.
- **A third call, again during Blender renders (23 Dec, 0.1.60).** It ran from 11:01:24.8 to 11:01:45.4 UTC and hit its 20.6 s limit. Blender saved pictures at 11:01:24, 11:01:33 and 11:01:53. In a later render, at 11:04, the Windows counters showed Blender at 95% of the card with 3,495 MiB on it, and 2,124 MiB free without Qwen. Qwen needs about 3 GB, Kiita 0.6 GB and Blender 3.5 GB. With Windows and the browser that is more than the 8 GB card has. Nobody read the card at 11:01, so it stays the likely cause.
- The full test suite ran from 10:10:53 to 10:11:59. It can add to the second slow call, not to the first. A full processor alone did not slow Qwen down in the test above.
- **After a slow call the next one is mostly normal** (1,691 ms after the 12.8 s one). So a slow answer does not stop the runner. Only a call without an answer in time does. The restart then needs 3 GB free, which Blender often takes.
- **Replay of the 273 calls with the 4.5 s limit** (Luna after a failed Qwen call: median 1,662 ms, 4 cases, 1,002 to 2,932): 9 go to Luna. Worst wait 21.4 s before, about 6.2 s after. Median and p90 stay the same. Since 28 Dec these 9 wait for Qwen again.

### Qwen off the card, and a small request at each recording start (2026-12-25)

Test on an RTX 2060 with 6 GB. It ran the app's own `localCleanup.js` with its own llama-server and model, and another CUDA program that took and freed card memory. Each round had "speech" (1 s on a free card, else 4 to 10 s) and then one short cleanup.

- **Windows moves an idle Qwen off the card when another program needs the memory. It stays off after that program ends.** The installed app's idle Qwen went from 2,719 to 59 MiB. About an hour later, with 5.4 GB free on the card, it still had 59 MiB there. Only the next request can bring it back.
- **Why the early load did not help:** `primePrompt` sent nothing when the rules were the same as in the last request. In the logs of that laptop this was so for about 91 of 119 Qwen calls. In the others the rules had changed, so a request went out.
- **The fix:** on a fast card, each recording start sends the one-token request, also with the same rules. A slow device still skips it.

| Card | Without: total (reading) | With: total (reading) | The small request |
| --- | --- | --- | --- |
| free, Qwen on it | 569–648 ms (151–186), 8 runs | 574–662 (148–186), 4 runs | 137–173 ms |
| Qwen on it, other program ended at the start | 845–966 (409–504), 3 runs | 816–829 (347–351), 2 runs | 143–201 ms |
| Qwen partly off (about 1,580 MiB left), other program ended at the start | 1,202 (779), 1 run | 933 (460), 1 run | 1,589 ms |
| Qwen partly off, other program still working | 1,620 (1,191), 1 run | not measured | |
| Qwen on it, other program working | 1,807–3,938 (416–670), 6 runs | 1,614–3,830 (376–785), 5 runs | 399–430 ms |

- **Cost when nothing is wrong:** about 0.15 s of card work at the recording start. Nothing changed after the key release when the small request had ended before it, as in all rounds here.
- **With Qwen on the card, it does not help while another program keeps the card busy.** The two ways took about the same time.
- **Not measured:** a Qwen that is fully off the card, more than one run of the partly-off rows, the small request while Kiita writes, and fast cards other than NVIDIA, which send the request too. The gain there (1,202 to 933 ms) is a sign, not a proof. The full-card test also pushes the installed app's Qwen off, so do not run it beside an app that someone uses.
- **Is there time before the release?** The request waits for the field read (median 434 ms, p90 1,404, 191 reads). The recordings that Qwen cleaned had a median of 9.4 s, and 13 of 120 were shorter than 3 s. Sending it before the field read would win about 0.4 s there, but it needs a second request when the rules change. Not done.
- **A very short dictation can wait behind the small request**, since the server does one request at a time. By the times above that is about 0.15 s on a free card and 0.4 s on a busy one. The wait counts in the time limit of the answer.
- **Not every slow call has this cause.** Of 8 calls over 4.5 s on that laptop, 3 were long texts at the normal 52 to 60 tokens/s. One wrote only 9 tokens/s on a busy card.

## FFmpeg's start (2026-12-26)

Laptop with an RTX 2060, installed app 0.1.78. The speech worker started a new FFmpeg for each recording. In the timing log three dictations waited 3.2, 5.1 and 7.7 s for the end of their sound. In all three FFmpeg got its start less than 0.5 s before the stop. With at least 1.5 s before the stop (75 recordings), the wait was never over 0.45 s.

- **The first start of a new FFmpeg file is slow**, since Windows checks it: 3.0 to 5.8 s in the first rounds, and about 1.0 to 1.3 s in the last ones (table, with the 0.4 s of the recording). The second start takes 0.06 to 0.43 s. The 3.2 s one was the first dictation after an app update. The 7.7 s one, a minute later, is not explained.
- **Fix in 0.1.79: one FFmpeg always waits.** It holds 28 MB and uses no processor time. The next one starts 2 s after a text, since a slow start holds up the worker. 23 of 186 recordings began sooner than that and start their own, as before.

| The app's own worker, stop to the whole sound at Kiita (median / p90 / max) | 0.1.78 | With a waiting FFmpeg |
| --- | --- | --- |
| Processor at 69 %, 0.2 s recording, 18 each | 12 / 19 / 21 ms | 11 / 12 / 14 ms |
| Processor at 100 %, no time before the stop, 14 each | 89 / 137 / 141 ms | 25 / 28 / 42 ms |
| First start of a new FFmpeg file, 0.4 s recording, 8 s after the worker's start, 3 each | 570, 863, 939 ms | 23, 26, 32 ms |

- **Higher priority helps the waiting one.** FFmpeg alone at 100 % processor: 55 / 94 / 216 ms with normal priority, 41 / 60 / 83 ms above normal.
- **Whole recordings through the pipe give the same samples:** 120 of 120 saved recordings, one new MediaRecorder sound, and seven other kinds of WebM and Matroska.
- **It locks `ffmpeg.exe`.** Without the stop before an update the file could never be replaced (12 of 12). With it, the file was free at once in 53 of 54 tries, and after 0.5 s in one. 42 of them came right after a cancel. After a kill of the app it was free in 11 to 14 ms.
- **Small programs:** the first start of a new paste helper or text monitor takes 40 to 156 ms, against 3 to 6 ms for a known file. That does not explain focus checks of 3 s. In the log 3 of 14 first field reads after an update took over 2 s, against 5 of 174 others. Not built: starting them once at launch. Since 0.1.79 the timing log splits the focus check into its two programs.
- **Not explained:** in 12 recordings, 8 of them the first after an update, the job reached the worker 0.3 to 2.6 s late.

## Known issues to fix later

- Luna can lose a "not" that stands just before words from the field, and no check sees it. Made-up example, said: "do not send the quarterly report to john before lunch". Field and answer: "Send the quarterly report to John before lunch." The field check finds all the words of the answer in the speech, in the same order. Qwen has a check for this (`negation_changed`), Luna has none. Not measured: how often Luna does it, and how many good answers of Luna that check would refuse.
- On a usage-limit (`subscription_sharing_usage_limit_exceeded`) or sign-in error, the socket fails and `chatgptPlan.ts` still tries HTTP, which fails the same way. That adds 1.3–2 s before the raw text is pasted. The user called this an exception, to handle later.

## Ideas the user rejected

- A "no change" marker from Luna (almost never happens).
- Prompt hints that list specific words or sound-alikes, such as the spoken-letters bullet (2026-12-13). The user: a list doesn't scale to a 100,000-word vocabulary. Prompt changes must be general rules.
- Asking Luna for an edit list instead of the full text (complex tasks are slower).
- Sending short dictations back to Luna for accuracy (2026-12-13). The user: Qwen was added because Luna is too slow.

## Open questions

- Prefill: how much does it save when the prefix is most of the text, sent at release?
- Early cleanup: the replay and 25 real dictations in 0.1.10 found no gain (see Early send and Real dictations 0.1.10), because the spare socket had no prefill. Replaced by cleanup guesses on prefilled spares in 0.1.11.
- Rolling prefill: the 0.1.10 logs show the prefill at release already ends before Mistral (wait 0 in 11 of 12), so on the main socket it would save almost nothing. It is useful on the spare sockets, where guesses go out before or right after release (see Cleanup guesses).
- Next: check the guesses on real dictations (0.1.11 logs: `early`, `guessesSent`, `earlySentMs`, `firstTokenMs`). Then Luna's first token (about 1.4 s): is it the server, the prompt length, or `service_tier`?
- Next idea: a rolling prefill (send the text to Luna in parts with `generate: false` while the user speaks), so at release only the last words are left. It would help every dictation, not only a right guess. Not tested yet: test it with the replay (SKILL.md section 4).
  - Plan (2026-11-01): while the user speaks, each time the live text grew by about 15 words and no prefill is running, prefill the whole text so far again (it replaces the last one, so the cleanup still has the two tested parts: prefill + rest). In the renderer only (`audioManager.js`, the `onPartial` listener), through the existing `chatgptSocketPrefill`. At release: test sending the prefill as today (`rolling`) or skipping it after a rolling one (`rolling-skip`). Test first with `cleanup-replay.cjs` (modes `rolling`, `rolling-skip`, `rolling-early`).
  - Step 0, built on 2026-11-01 (released in 0.1.10): `CHATGPT_PLAN_SOCKET` logs `prefillWaitMs` (how long the cleanup waited for the warmup and the prefill), `prefillMs` and `restChars` (text left after the prefill). The wait is the most a prefill sent earlier can save at release; `log-timings.cjs` shows all three.
  - The user (2026-11-01): more requests on the plan are fine. A `generate: false` request adds no output tokens, so the number of requests is not a reason to reject an idea.
- Paste: why is the first focus check slower (341 ms vs 98–181 ms)? Partly the rest before it: the same check took 289 to 391 after a rest and 245 right after another one (2026-12-24). A sleeping Chromium tree does not explain it: that check fails, it is not slow.
- Socket fallback: how often does it fail and fall back to HTTP? (Warning `ChatGPT socket failed, using HTTP` in `errors.log`.)
- Does `context_bias` change the accuracy of the lower delays?
