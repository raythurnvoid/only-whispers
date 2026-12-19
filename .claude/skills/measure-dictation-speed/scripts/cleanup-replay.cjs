// Replays real recordings through the app's own cleanup sockets (src/helpers/chatgptResponsesSocket.js),
// once per setup ("mode") per file, one run after the other. The order of the modes turns by one on
// every file. Never run modes at once: parallel requests slow Luna down, which the app never does.
//   base:        prefill at release only, no cleanup guesses
//   guess:       the app since 0.1.11: base + cleanup guesses on the spare sockets, from the start
//                of the recording (speech end + 880 ms, then 150 ms with no new words, again each
//                time the text changed) + a rolling prefill of the spares every ROLLING_STEP words
//   guess-fast:  guess, but speech end + 630 ms (more guesses, sooner)
//   route:       local cleanup on, signed in (local-and-luna, src/utils/cleanupRoute.ts): up to
//                49 words go to the local model (LocalCleanup, spoken formatting, output guard);
//                from 50 words, or once the live text passed 49 words before release, guess.
//                Nothing goes to Luna before that. A failed or rejected local answer goes to Luna
//                once. Needs the local model: LOCAL_CLEANUP_USERDATA = the app's userData folder
//                that holds local-cleanup/ (close the app first, it uses the same runner files).
//                Run with Node 26 (`vp env exec node` picks it in the repo folder, not here).
// LUNA_CAP (default 30): at most this many Luna requests (cleanups and guesses) in the whole
// run. A run that would need more prints `skipped`.
// The modes from before 0.1.11 (early, rolling...) need the socket module of that time (git log).
// Audio goes to Mistral at real-time speed (50 ms chunks, delay 480). Prints one JSON line per run
// with the time from release to the cleaned text. `changed: false` means the mode did the same as
// base on that file (the control group). Analyze with analyze-replay.cjs.
// Needs a fresh ChatGPT token: if it expired, dictate once in the app (never refresh here).
// Run from a folder outside the repo.
// Usage: node cleanup-replay.cjs <wav folder> [maxSeconds=30] [modes=base,guess]
const fs = require("fs");
const path = require("path");
const Module = require("module");
const { REPO, fromRepo, mistralKey, chatgpt, checkWorkDir } = require("./common.cjs");
const WebSocket = fromRepo("ws");
const prompts = require(path.join(REPO, "src/locales/en/prompts.json"));

checkWorkDir();
const [folder, maxArg = "30", modesArg = "base,guess"] = process.argv.slice(2);
const modes = modesArg.split(",");
const auth = chatgpt();
if (auth.expires - Date.now() < 60000) {
  console.error("ChatGPT token expired. Dictate once in the app, then run again.");
  process.exit(1);
}

// The app's values (audioManager.js, mistralRealtimeStreaming.js). Change them here when the app changes.
const DELAY_MS = 480;
const AFTER_SPEECH_MS = { guess: 480 + 400, "guess-fast": 480 + 150, context: 480 + 400 };
const QUIET_MS = 150;
const SPEECH_LEVEL = 300;
const ROLLING_STEP = Number(process.env.ROLLING_STEP || 15);
// The `context` mode: a fixed English field, cursor in mid sentence (500 characters before it,
// the most the app sends). Set in main(), from the app's fieldContextBlock and FIELD_CONTEXT_SUFFIX.
const FIELD = {
  before:
    "Hi all, quick update before the call tomorrow. I went through the numbers from last week with Lukas and most of them look fine, but the shipping costs for the northern region are still higher than we planned in the spring budget. The supplier says the new contract starts next month, so the prices should go down after that. I also talked to the warehouse team about the late deliveries, and they think the main problem is the old scanner software they use at the loading dock, which keeps crashing and ",
  selected: "",
  after: "",
  atStart: false,
  atEnd: true,
};
let fieldBlock = "";
let rulesPrompt = "";
// Same text as wrapCleanupTranscript and cleanupTranscriptStart (src/config/prompts/index.ts).
const wrap = (text, block = "") =>
  `${block}<transcript>\n${text}\n</transcript>\n\nOutput only the cleaned transcript.`;
const transcriptStart = (text, block = "") => `${block}<transcript>\n${text}`;
// Same as cleanupPlanPrompt (src/services/ai/chatgptPlan.ts), which the app warms the sockets with.
const planPrompt = (instructions = prompts.cleanupPrompt) => ({
  model: "gpt-6-luna",
  instructions,
  reasoning: { effort: "none" },
  service_tier: "priority",
});
const body = (text, instructions) => ({
  ...planPrompt(instructions),
  input: [{ role: "user", content: [{ type: "input_text", text }] }],
  store: false,
});
// The live text without its last word, which may still be cut in half (as the app's prefill).
const prefillText = (text) => {
  const live = text.trimStart();
  return live.slice(0, live.lastIndexOf(" ") + 1);
};
const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;
// The route's limit (LOCAL_CLEANUP_MAX_WORDS in src/utils/cleanupOutput.ts), with words
// counted the same way (Intl.Segmenter, as isLongDictation and isShortDictation do).
const LOCAL_MAX_WORDS = 49;
const segmenter = new Intl.Segmenter("und", { granularity: "word" });
const appWords = (text) => [...segmenter.segment(text)].filter((s) => s.isWordLike).length;
const LUNA_CAP = Number(process.env.LUNA_CAP || 30);
let lunaCalls = 0;
// Counts every Luna request; past the cap it throws, and the run prints `skipped`.
const luna = (send) => {
  if (lunaCalls >= LUNA_CAP) throw Object.assign(new Error("Luna cap reached"), { cap: true });
  lunaCalls += 1;
  return send();
};

// One copy of the app's socket module, with the token read (not refreshed) from the app's store.
const socketPath = path.join(REPO, "src/helpers/chatgptResponsesSocket.js");
function loadSocketModule() {
  delete require.cache[socketPath];
  const original = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (parent?.filename === socketPath) {
      if (request === "./chatgptAuth")
        return { getAccessToken: async () => auth.access, onStatusChange() {} };
      if (request === "./debugLogger") return { debug() {} };
    }
    return original.call(this, request, parent, isMain);
  };
  try {
    return require(socketPath);
  } finally {
    Module._load = original;
  }
}

const loadPcm = (file) => {
  const buf = fs.readFileSync(file);
  return buf.subarray(buf.indexOf("data") + 8);
};

async function replay(file, copy, mode, local) {
  // undefined: no guesses, no rolling prefill
  const afterSpeech = AFTER_SPEECH_MS[mode === "route" ? "guess" : mode];
  const routed = mode === "route";
  let crossed = false; // route: the live text passed LOCAL_MAX_WORDS before release
  const block = mode === "context" ? fieldBlock : "";
  const instructions = mode === "context" ? rulesPrompt : prompts.cleanupPrompt;
  const pcm = loadPcm(file);
  copy.warmup(planPrompt()); // dictation start
  // The app sends the rules prompt once, when the field context is first read.
  if (mode === "context") copy.setPrompt(planPrompt(rulesPrompt));
  const ws = new WebSocket(
    "wss://api.mistral.ai/v1/audio/transcriptions/realtime?model=voxtral-mini-transcribe-realtime-3",
    { headers: { Authorization: `Bearer ${mistralKey()}` } }
  );
  let text = "";
  let textAt = 0;
  let speechEndAt = 0;
  let released = false;
  let finished = false;
  // Rolling prefill (audioManager.js _rollCleanupPrefill): one at a time, the whole text so far.
  let rollingPrefills = 0;
  let rollingWords = 0;
  let rollingInFlight = false;
  const rollPrefill = () => {
    const start = prefillText(text);
    if (routed && !released && appWords(text) > LOCAL_MAX_WORDS) crossed = true;
    if (routed && !crossed) return;
    if (!afterSpeech || released || rollingInFlight) return;
    if (wordCount(start) - rollingWords < ROLLING_STEP) return;
    rollingInFlight = true;
    rollingWords = wordCount(start);
    rollingPrefills += 1;
    // A prefill does not generate, so it is not counted as a Luna request.
    copy.prefillTranscript(transcriptStart(start, block), { rolling: true }).finally(() => {
      rollingInFlight = false;
    });
  };
  // Cleanup guesses (audioManager.js _sendCleanupGuess), checked every 50 ms.
  const guessTimes = [];
  let lastGuess = "";
  const tryGuess = () => {
    const now = performance.now();
    if (!afterSpeech || finished || !speechEndAt || (routed && !crossed)) return;
    if (now < speechEndAt + afterSpeech || now < textAt + QUIET_MS) return;
    const live = text.trim();
    if (!live || live === lastGuess || lunaCalls >= LUNA_CAP) return;
    lastGuess = live;
    guessTimes.push(now);
    luna(() => copy.sendEarly(wrap(live, block)));
  };
  const done = new Promise((resolve, reject) => {
    ws.on("message", (data) => {
      const e = JSON.parse(data.toString());
      if (e.type === "session.updated") ws.emit("ready");
      if (e.type === "transcription.text.delta") {
        text += e.text || "";
        textAt = performance.now();
        rollPrefill();
      }
      if (e.type === "transcription.done") {
        resolve({ at: performance.now(), text: (e.text ?? text).trim() });
      }
      if (e.type === "error") reject(new Error(JSON.stringify(e.error)));
    });
    ws.on("error", reject);
  });
  ws.on("open", () =>
    ws.send(
      JSON.stringify({
        type: "session.update",
        session: {
          audio_format: { encoding: "pcm_s16le", sample_rate: 16000 },
          target_streaming_delay_ms: DELAY_MS,
          language: "en",
        },
      })
    )
  );
  // A network error rejects done, so it must also end the wait for "ready".
  done.catch(() => {});
  await Promise.race([new Promise((resolve) => ws.once("ready", resolve)), done]);

  // Like the app, a 50 ms chunk is sent once its audio has been heard.
  const t0 = performance.now();
  const loop = setInterval(tryGuess, 50);
  for (let i = 0, n = 0; i < pcm.length; i += 1600, n++) {
    const wait = t0 + (n + 1) * 50 - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const chunk = pcm.subarray(i, i + 1600);
    const samples = new Int16Array(
      chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.length)
    );
    for (let start = 0; start < samples.length; start += 400) {
      const part = samples.subarray(start, start + 400);
      let sum = 0;
      for (const sample of part) sum += Math.abs(sample);
      if (sum / part.length > SPEECH_LEVEL) speechEndAt = t0 + n * 50 + (start + part.length) / 16;
    }
    ws.send(JSON.stringify({ type: "input_audio.append", audio: chunk.toString("base64") }));
  }
  const releaseAt = performance.now();
  released = true;
  ws.send(JSON.stringify({ type: "input_audio.end" }));

  const start = prefillText(text);
  if (start && (!routed || crossed)) copy.prefillTranscript(transcriptStart(start, block));

  const final = await done;
  finished = true;
  clearInterval(loop);
  ws.close();
  let route = "luna";
  let result = {};
  // The app cleans nothing up to 5 words (isShortDictation).
  if (routed && appWords(final.text) <= 5) route = "none";
  else if (routed && !crossed && appWords(final.text) <= LOCAL_MAX_WORDS) {
    // The local provider (src/services/ai/inferenceProviders/local.ts): spoken
    // formatting, the line-break note, the trim and the output guard.
    route = "local";
    const input = local.applySpokenFormatting(final.text);
    const note = /[^\n]\n[^\n]/.test(input)
      ? "\n\nThe speaker dictated the line breaks in the transcript. Keep every line break."
      : "";
    try {
      const answer = await local.runner.clean(prompts.cleanupPrompt, wrap(input) + note);
      const cleaned = answer.replace(/[ \t]+\n/g, "\n");
      const reason = local.localCleanupRejection(input, cleaned);
      if (reason) throw new Error(reason);
    } catch (error) {
      route = `local-then-luna: ${error.message}`;
    }
  }
  if (route !== "local" && route !== "none") {
    result = await luna(() =>
      copy.createResponse(body(wrap(final.text, block), instructions), 30000, false, 6000)
    );
  }
  return {
    mode,
    route,
    file: path.basename(file),
    seconds: +(pcm.length / 32000).toFixed(1),
    words: wordCount(final.text),
    changed: mode !== "base" && guessTimes.length > 0,
    stopMs: Math.round(final.at - releaseAt),
    // When the guesses went out, in ms after release (negative: before).
    guessMs: guessTimes.map((at) => Math.round(at - releaseAt)),
    early: result.early,
    rollingPrefills,
    firstTokenMs: result.firstTokenMs,
    prefilled: result.prefilled,
    prefillWaitMs: result.prefillWaitMs,
    prefillMs: result.prefillMs,
    restChars: result.restChars,
    cleanedMs: Math.round(performance.now() - releaseAt),
  };
}

// The app's local runner and the renderer's spoken formatting and output guard (TypeScript).
async function loadLocal() {
  const original = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === "./sidecarPidFile") return { write() {}, clear() {} };
    return original.call(this, request, parent, isMain);
  };
  try {
    const { LocalCleanup } = require(path.join(REPO, "src/helpers/localCleanup.js"));
    const runner = new LocalCleanup(process.env.LOCAL_CLEANUP_USERDATA);
    const { pathToFileURL } = require("url");
    const ts = (file) => import(pathToFileURL(path.join(REPO, file)).href);
    const { applySpokenFormatting } = await ts("src/utils/spokenFormatting.ts");
    const { localCleanupRejection } = await ts("src/utils/localCleanupGuard.ts");
    // As the dictation window does in the app: the runner starts once cleanup is on.
    await runner.setCleanupOn(true);
    await runner.starting;
    if (!runner.isReady()) throw new Error(`Local cleanup did not start (${runner.problem})`);
    // Like the app's warm-up at dictation start: the prompt is cached once.
    await runner.clean(prompts.cleanupPrompt, wrap("hello this is a test"));
    return { runner, applySpokenFormatting, localCleanupRejection };
  } finally {
    Module._load = original;
  }
}

let local = null;
(async () => {
  const copy = loadSocketModule();
  if (modes.includes("context")) {
    const { pathToFileURL } = require("url");
    const ts = (file) => import(pathToFileURL(path.join(REPO, file)).href);
    fieldBlock = (await ts("src/helpers/fieldContext.js")).fieldContextBlock(FIELD);
    // Read from the file: importing prompts/index.ts pulls in the settings store.
    const index = fs.readFileSync(path.join(REPO, "src/config/prompts/index.ts"), "utf8");
    const suffix = index.match(/export const FIELD_CONTEXT_SUFFIX = `([\s\S]*?)`;/)[1];
    rulesPrompt = `${prompts.cleanupPrompt}\n\n${suffix}`;
  }
  local = modes.includes("route") ? await loadLocal() : null;
  // One cleanup, so later dictations have a prompt to warm, prefill and send early with.
  await luna(() => copy.createResponse(body(wrap("hello this is a test")), 30000, false, 6000));
  const files = fs
    .readdirSync(folder)
    .filter((f) => f.endsWith(".wav"))
    .map((f) => path.join(folder, f))
    .filter((f) => fs.statSync(f).size / 32000 <= Number(maxArg));
  for (const [index, file] of files.entries()) {
    const turn = index % modes.length;
    for (const mode of [...modes.slice(turn), ...modes.slice(0, turn)]) {
      try {
        console.log(JSON.stringify(await replay(file, copy, mode, local)));
      } catch (error) {
        const result = error.cap ? { skipped: error.message } : { error: error.message };
        console.log(JSON.stringify({ mode, file: path.basename(file), ...result }));
      }
    }
  }
  console.error(`Luna requests: ${lunaCalls} of ${LUNA_CAP}`);
  await local?.runner.shutdown();
  process.exit(0);
})().catch(async (error) => {
  console.error(error.message);
  // The PID file is stubbed out, so the app would not find a server left running.
  await local?.runner.shutdown();
  process.exit(1);
});
