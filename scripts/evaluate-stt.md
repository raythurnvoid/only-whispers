# Compare speech models on your dictations

Only the desktop app in development mode (`vp env exec pnpm run dev`) can add, change or remove reviews. In History, play a recording and open **More actions** → **Review spoken words** (Developer only). Save exactly what you said or confirm no speech for silence. Review a mix of routine recordings and mistakes. Reviewing only mistakes will make everyday accuracy look worse.

The development app saves reviews in `transcriptions-dev.db`. The command below reads `transcriptions.db`, so it scores existing reviews in the regular profile. Packaged apps keep those reviews and still let you edit the displayed transcript.

`--profile` changes the folder only. Pointing it at the development folder does not select `transcriptions-dev.db`. To score development reviews, use a separate test profile with a consistent database snapshot named `transcriptions.db` and the matching recordings in `audio/`. Keep the regular profile untouched. Even with `--predictions`, the script skips rows without audio.

Run this command from the project folder.

```sh
vp env exec node scripts/evaluate-stt.js
```

The command reads your local history and replays reviewed audio with the installed Parakeet model. It uses no network and prints totals without transcripts. You can review completed recordings and recordings where the model returned no words. If you spoke and it missed everything, type what you said in History. Only retained audio can be replayed. Microphone, connection and other failures without a model result do not count. Reviewed recordings made before the app began saving original model results count toward candidate-only scores.

The report groups clips by the original app version, speech model and candidate model. Word error rate (WER) counts added, missing and changed words per 100 reference words. It ignores case and treats punctuation as word breaks, except for apostrophes inside words. When all references in a group are silent, the report gives edit counts and leaves the rate empty. The original time runs from key release to raw text. Replay time measures processing a saved clip and includes loading the model on the first run.

You can also check for changes before reviewing any words.

```sh
vp env exec node scripts/evaluate-stt.js --agreement --show-mismatches
```

This compares raw model outputs for the 30 newest unreviewed recordings with a saved original result. It reports how often they disagree. Both models can make the same mistake. Find a mismatch in History by its local date and time. The audio filename also ends in its history ID. Set `--limit N` to change the sample size. To repeat a sample after more dictations, pass its reported `throughId` with `--through-id N`. Review changes and your normal history retention still affect which clips are available.

To compare a different model, use `--list-inputs` to print each selected recording's ID and local audio path. Run that model on those files and save its raw results as one JSON object per line. For example, a model result can look like this.

```json
{ "id": "recording-id-from-list", "model": "name-and-version", "text": "raw model output" }
```

Pass the file to `--predictions <path>` using the same sample options. This scores the supplied results without running Parakeet. Missing predictions and missing audio are counted separately. Use `--profile <folder>` to read a different profile containing `transcriptions.db` and `audio/`.

## Private eval data

The optional `eval-data` submodule pins a version of the private eval data. If your GitHub account has access, fetch it from the project folder.

```sh
git submodule update --init eval-data
```

Open `eval-data/README.md` for the available datasets. The Wispr Flow manifest pairs each recording with its raw and formatted text. Use the raw text to score agreement and the formatted text for cleanup evals. The history command above reads the Only Whispers profile.
