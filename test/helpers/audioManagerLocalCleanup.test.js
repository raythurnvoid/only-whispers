const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Made-up dictations: 30 words (local) and 101 words (Luna).
const SHORT =
  "um so I think we should move the team meeting to thursday afternoon because most of the people are out on friday and we still need to review the budget";
const LONG = `${SHORT} we could also ask the design team to bring a few examples of the changes they would like to make and invite someone from support to explain what customers have been asking for since we sent the last update so that everyone has the details they need for tomorrow after that we can plan the next release together and write the notes for the customer call on monday morning before lunch`;
const firstWords = (text, count) => text.split(" ").slice(0, count).join(" ");
const BEFORE_LUNA = firstWords(LONG, 75);
const START_LUNA = firstWords(LONG, 76);
const AT_LIMIT = firstWords(LONG, 100);
// A good local answer: the same words, with a capital and a period.
const tidy = (text) => `${text[0].toUpperCase()}${text.slice(1)}.`;
const LUNA_TEXT = tidy(LONG);
const TRANSLATED =
  "Bitte schick mir den Bericht morgen früh vor dem Mittagessen. Danach können wir die nächste Besprechung für Montag planen und die Unterlagen für die Kunden vorbereiten. " +
  "Wir müssen die nächsten Schritte noch einmal gemeinsam besprechen und festlegen wer die offenen Fragen beantwortet bevor die neuen Kollegen in der kommenden Woche mit ihrer Arbeit beginnen.";
const LOCAL_FAILED = "hooks.audioRecording.errorDescriptions.localCleanupFailed";
const LOCAL_RULES =
  "Remove uh, um, er, erm and hmm when used as fillers, even at the start. Keep them when they carry meaning.\n\n" +
  "Start by copying the transcript word for word. Then remove fillers and stutters, apply spoken punctuation and formatting, and replace clear self-corrections with the final version. Keep every other word, including short replies and uncertainty.";

// About 25 s in CI, too close to the limit of 30 s in package.json. Each subtest keeps that limit.
test("local cleanup routing", { timeout: 60_000 }, async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-local-cleanup-",
    mockModules: {
      // Info lines are kept, so a test can read the cleanup timing log.
      // Every line is kept too, so a test can check no field text is logged.
      "/utils/logger":
        "const all = (...args) => globalThis.__allLogs?.push(args); export default { debug: all, info(...args) { all(...args); globalThis.__infoLogs?.push(args); }, warn: all, error: all, logReasoning: all };",
    },
  });
  t.after(() => {
    delete globalThis.__infoLogs;
    delete globalThis.__allLogs;
  });
  const timingLogs = () =>
    globalThis.__infoLogs.filter(([message]) => message === "Luna cleanup timing");
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const baseSettings = {
    cleanupMode: "providers",
    cleanupProvider: "openai",
    cleanupModel: "gpt-6-luna",
    cleanupInstructions: "",
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
  };
  // Any Luna request over HTTP is recorded and fails.
  let calls = [];
  let now = 100;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push({ name: "fetch", args: [init?.body] });
    throw new Error("no network in tests");
  });

  // Every electronAPI call is recorded in order. An unknown ChatGPT call is
  // recorded too, so no Luna call can hide.
  const installApi = ({ ready, signedIn, local, field, lunaText = LUNA_TEXT, socketFails }) => {
    calls = [];
    globalThis.__infoLogs = [];
    globalThis.__allLogs = [];
    const record =
      (name, fn) =>
      async (...args) => {
        calls.push({ name, args });
        return fn(...args);
      };
    const api = {
      localCleanupReady: record("localCleanupReady", () => ready),
      cancelCleanupReads: record("cancelCleanupReads", () => {}),
      logCleanupOutcome: record("logCleanupOutcome", () => {}),
      logDictationProgress: record("logDictationProgress", () => {}),
      chatgptStatus: record("chatgptStatus", () => ({ signedIn })),
      getChatGPTAccessToken: record("getChatGPTAccessToken", () => "plan-token"),
      localCleanupWarmup: record("localCleanupWarmup", () => {}),
      cancelLocalCleanup: record("cancelLocalCleanup", () => {}),
      chatgptSocketPrefill: record("chatgptSocketPrefill", () => ({ success: true })),
      chatgptSocketEarly: record("chatgptSocketEarly", () => ({ success: true })),
      captureFieldContext: async () => (typeof field === "function" ? field() : field),
      chatgptSocketResponse: record("chatgptSocketResponse", () => {
        now += 45;
        return {
          success: !socketFails,
          error: socketFails,
          text: lunaText,
          prefilled: true,
          prefillSends: 7,
          early: "hit",
          sentAt: 123,
          requestMs: 900,
          prefillWaitMs: 12,
          firstEventMs: 120,
          firstTokenMs: 340,
        };
      }),
      localCleanupRequest: async (systemPrompt, text, options) => {
        now += 210;
        calls.push({ name: "localCleanupRequest", args: [systemPrompt, text, options] });
        // A real request takes time, so a Luna request at the same time would show.
        await new Promise((resolve) => setTimeout(resolve, 20));
        calls.push({ name: "localCleanupSettled" });
        if (local === "fail") return { success: false, error: "Local cleanup is not ready." };
        if (local === "timeout") return { success: false, ready: true, timedOut: true };
        if (typeof local === "function")
          return { success: true, ready: true, model: "qwen", text: local(text) };
        if (local === "reply")
          return {
            success: true,
            ready: true,
            model: "qwen",
            ngram: false,
            text: "Sure, I can help you with that.",
          };
        const transcript = text.match(/<transcript>\n?([\s\S]*?)\n?<\/transcript>/)?.[1] ?? text;
        // "spaces": a Markdown line break (spaces before the newline).
        const reply =
          local === "dash"
            ? tidy(transcript.trim()).replace(" meeting to", " meeting\u2014to")
            : local === "spaces"
              ? tidy(transcript.trim()).replace("\n", "  \n")
              : tidy(transcript.trim());
        // With a field context the runner answers in JSON.
        return {
          success: true,
          ready: true,
          model: "qwen",
          ngram: false,
          text: options?.json
            ? JSON.stringify({
                position: local === "mid" ? "mid_sentence" : "new_sentence",
                text: reply,
              })
            : reply,
        };
      },
    };
    window.electronAPI = new Proxy(api, {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key === "string" && /chatgpt/i.test(key)) return record(key, () => ({}));
        return undefined;
      },
    });
  };
  const count = (name) => calls.filter((call) => call.name === name).length;
  const lunaCalls = () =>
    calls.filter(
      (call) => call.name === "fetch" || (/chatgpt/i.test(call.name) && call.name !== "chatgptStatus")
    );
  // A cleanup on Luna (a prefill or a guess only reads or guesses ahead).
  const lunaCleanups = () =>
    calls.filter((call) => call.name === "fetch" || call.name === "chatgptSocketResponse");
  const indexOf = (name) => calls.findIndex((call) => call.name === name);

  // One streaming dictation, as useAudioRecording and the live stream drive it:
  // the mode is fixed at the start, the live text grows (each update rolls the
  // prefill), the guess loop runs, then the key is released.
  const dictate = async ({
    ready = true,
    signedIn = true,
    local = "clean",
    speech = [],
    final,
    batch = null,
    // Live text that arrives after release, while a mic swap settles.
    lateText = null,
    // The next recording resets the shared route while this one awaits.
    resetRoute = false,
    // What captureFieldContext answers (a function for a late answer); undefined: no capture.
    field,
    lunaText,
    socketFails = false,
    settings = {},
    // The field context of a recording that starts while this one awaits.
    nextRecordingField,
    prepareOnly = false,
  }) => {
    useSettingsStore.setState({ ...baseSettings, ...settings });
    installApi({ ready, signedIn, local, field, lunaText, socketFails });
    let result;
    let showedCleanup = false;
    // The cleanup model the pill names, in order.
    const providers = [];
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      startTiming: { recordingId: crypto.randomUUID() },
      voiceAgentRequested: false,
      pendingCleanupFailure: null,
      getEffectiveSttLanguage: () => "en",
      isDictionaryEcho: () => false,
      finalizeChineseScript: async (text) => text,
      streamingFinalText: "",
      streamingPartialText: "",
      _streamingSpeechEndAt: performance.now() - 5000,
      _streamingTextAt: 0,
      _cleanupGuess: {
        text: "",
        prefillWords: 0,
        prefilling: false,
        releasedAt: null,
        liveDecodes: 0,
        rollingPrefills: 0,
      },
      streamingCleanupFns: [],
      micRecovery: { stop() {} },
      finishStreamingFallbackSegment: async () => {},
      mergeRecordedSegments: async () => ({ size: 10 }),
      awaitStreamingTextSettled: async () => {
        now += 75;
        manager.streamingFinalText = final;
      },
      getStreamingProvider: () => ({
        awaitsFinalTranscript: true,
        failsOverToBatch: batch !== null,
        stop: async () => ({ success: true }),
      }),
      getStreamingProviderName: () => "mistral-realtime",
      shouldUseStreaming: () => false,
      // The batch request itself is not under test: its text goes through
      // processTranscription, as processWithOpenAIAPI does.
      processWithOpenAIAPI: async (_blob, _metadata, wasCancelled) => ({
        success: true,
        text: await manager.processTranscription(batch, "mistral", wasCancelled),
        rawText: batch,
        source: "mistral",
      }),
      onStateChange: (state) => {
        if (state.isCleaningUp) {
          showedCleanup = true;
          providers.push(state.cleanupProvider);
        }
      },
      onTranscriptionComplete: (value) => {
        result = value;
      },
    });
    if (resetRoute) {
      manager.consumeToneStyle = async () => {
        manager.cleanupRoute = null;
      };
    }
    if (nextRecordingField) {
      manager.consumeToneStyle = async () => {
        window.electronAPI.captureFieldContext = async () => nextRecordingField;
        manager.beginFieldContextCapture();
        await new Promise((resolve) => setImmediate(resolve));
        return null;
      };
    }
    manager.isReasoningAvailable = async () => true;
    const modePromise = manager.beginCleanupMode();
    // As useAudioRecording does: right after the mode, never for the assistant.
    if (field !== undefined) manager.beginFieldContextCapture();
    const mode = await modePromise;
    if (prepareOnly) return manager;
    const routes = [];
    for (const live of speech) {
      manager.streamingPartialText = ` ${live}`;
      manager._rollCleanupPrefill();
      routes.push(manager.cleanupRoute);
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (lateText) {
      manager._streamingMicSwapPromise = new Promise((resolve) =>
        setImmediate(() => {
          manager.streamingPartialText = ` ${lateText}`;
          manager._rollCleanupPrefill();
          resolve();
        })
      );
    }
    const loop = setInterval(() => manager._sendCleanupGuess(), 50);
    manager._sendCleanupGuess();
    await manager._finalizeStreamingRecording(null);
    clearInterval(loop);
    return { mode, routes, result, showedCleanup, manager, providers };
  };
  const growing = (text) =>
    [10, 20, 30, 75, 76, 101]
      .map((n) => firstWords(text, n))
      .filter((s, i, all) => s !== all[i - 1]);

  await t.test("(a) short dictations clean up locally without opening Luna", async () => {
    for (const signedIn of [true, false]) {
      const run = await dictate({ signedIn, speech: growing(SHORT), final: SHORT });
      assert.equal(run.mode, signedIn ? "local-and-luna" : "local-only");
      assert.deepEqual(lunaCleanups(), [], `no Luna cleanup in ${run.mode}`);
      assert.deepEqual(lunaCalls(), []);
      assert.equal(count("localCleanupRequest"), 1, `one local request in ${run.mode}`);
      assert.equal(run.result.text, tidy(SHORT));
      assert.equal(run.result.cleanupFailure, undefined);
    }
  });

  await t.test("Qwen and Luna strip added em dashes only from cleanup", async () => {
    const local = await dictate({ final: SHORT, local: "dash" });
    assert.equal(local.result.text, tidy(SHORT).replace("meeting to", "meeting, to"));
    const luna = await dictate({
      final: LONG,
      lunaText: LUNA_TEXT.replace("meeting to", "meeting\u2014to"),
    });
    assert.equal(luna.result.text, LUNA_TEXT.replace("meeting to", "meeting, to"));
    const raw = SHORT.replace("meeting to", "meeting\u2014to");
    const fallback = await dictate({ final: raw, signedIn: false, local: "fail" });
    assert.equal(fallback.result.text, raw);
    for (const mark of ["\u2014", " em dash "]) {
      const spoken = await dictate({
        final: LONG.replace("meeting to", "meeting" + mark + "to"),
        lunaText: LUNA_TEXT.replace("meeting to", "meeting\u2014to").replace(
          "friday and",
          "friday\u2014and"
        ),
      });
      assert.equal(
        spoken.result.text,
        LUNA_TEXT.replace("meeting to", "meeting\u2014to").replace("friday and", "friday, and")
      );
    }
  });

  await t.test("(b) Mistral warms Luna at 76 but only the final count decides cleanup", async () => {
    const run = await dictate({ speech: growing(LONG), final: LONG });
    assert.ok(run.routes.every((route) => route === null));
    const prefills = calls.filter((call) => call.name === "chatgptSocketPrefill");
    assert.equal(count("chatgptSocketWarmup"), 1);
    assert.ok(indexOf("chatgptSocketWarmup") < calls.indexOf(prefills[0]));
    assert.ok(prefills[0].args[0].endsWith(BEFORE_LUNA + " "));
    assert.deepEqual(prefills[0].args[1], { rolling: true });
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(count("chatgptSocketResponse"), 1);
    const [warm] = calls.find((call) => call.name === "chatgptSocketWarmup").args;
    const [body] = calls.find((call) => call.name === "chatgptSocketResponse").args;
    assert.deepEqual(
      warm,
      {
        model: body.model,
        instructions: body.instructions,
        reasoning: body.reasoning,
        service_tier: body.service_tier,
      },
      "warm with the actual cleanup prompt"
    );
    assert.equal(run.result.text, LUNA_TEXT);
    // One timing line per Luna cleanup, with counts and times but no dictated text.
    const timings = timingLogs();
    assert.equal(timings.length, 1, "one timing line per Luna cleanup");
    const [timing] = timings;
    const { cleanupMs, ...fields } = timing[1];
    assert.equal(typeof cleanupMs, "number");
    assert.deepEqual(fields, {
      recordingId: run.result.timing.recordingId,
      liveDecodes: 0,
      rollingPrefills: prefills.filter((call) => call.args[1]?.rolling).length,
      releasePrefillWords: 100,
      // No field read in this test.
      fieldContext: "off",
      prefillSends: 7,
      prefilled: true,
      early: "hit",
      prefillWaitMs: 12,
      firstTokenMs: 340,
    });
    assert.ok(fields.rollingPrefills >= 1);
    assert.equal(timing[2], "reasoning");

    for (const speech of [growing(AT_LIMIT), growing(LONG)]) {
      const below = await dictate({ speech, final: AT_LIMIT });
      assert.deepEqual(lunaCleanups(), [], "100 words stay local even after a longer draft");
      assert.equal(count("localCleanupRequest"), 1);
      assert.equal(below.result.text, tidy(AT_LIMIT));
    }

    const late = await dictate({ speech: growing(BEFORE_LUNA), final: BEFORE_LUNA, lateText: LONG });
    assert.deepEqual(lunaCalls(), [], "75 words and a late draft never open Luna");
    assert.equal(late.result.text, tidy(BEFORE_LUNA));
  });

  await t.test("(l) Luna reads ahead only while it may still clean", async () => {
    useSettingsStore.setState(baseSettings);
    for (const [mode, route, reads] of [
      ["local-and-luna", null, false],
      ["local-and-luna", "luna", false],
      ["local-and-luna", "local", false],
      ["luna-only", "luna", true],
      ["local-only", "local", false],
      ["local-only", null, false],
      ["none", null, false],
    ]) {
      installApi({ ready: true, signedIn: true, local: "clean" });
      const manager = Object.assign(Object.create(AudioManager.prototype), {
        cleanupMode: mode,
        cleanupRoute: route,
        isProcessing: false,
        streamingFinalText: SHORT,
        streamingPartialText: "",
        _streamingSpeechEndAt: performance.now() - 5000,
        _streamingTextAt: 0,
        _cleanupGuess: {
          text: "",
          prefillWords: 0,
          prefilling: false,
          releasedAt: null,
          liveDecodes: 0,
          rollingPrefills: 0,
        },
      });
      manager._rollCleanupPrefill();
      manager._sendCleanupGuess();
      await new Promise((resolve) => setImmediate(resolve));
      const label = `${mode} with route ${route}`;
      assert.equal(count("chatgptSocketPrefill"), reads ? 1 : 0, label);
      assert.equal(count("chatgptSocketEarly"), reads ? 1 : 0, label);
    }
  });

  // Parakeet's draft drives the prefills. Each step is one live decode. A pause
  // means the decoded audio ends 1 s after the last speech. `liveText` answers
  // each decode; the test sets the clock fields the timer and analyser would.
  const liveDictate = async ({
    signedIn = true,
    field,
    steps = [],
    liveText,
    keepTimer = false,
    beforeRelease = async () => {},
  }) => {
    useSettingsStore.setState(baseSettings);
    installApi({ ready: true, signedIn, field, local: "clean" });
    const decoded = [];
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      voiceAgentRequested: false,
      isRecording: true,
      isProcessing: false,
      audioChunks: [],
      _batchSegments: [],
      _receivedAudioData: true,
      recordingMimeType: "audio/webm",
      streamingFinalText: "",
      streamingPartialText: "",
      micRecovery: { stop() {} },
      teardownSpeechGate() {},
      cleanupPreview() {},
      mergeRecordedSegments: async (segments) => new Blob(segments),
      processAudio: async () => calls.push({ name: "processAudio" }),
    });
    manager.liveLocalRecording = { draftId: 73 };
    manager._captureStart = performance.now() - 60000;
    window.electronAPI.transcribeLiveText = async (id) => {
      calls.push({ name: "transcribeLiveText" });
      decoded.push(id);
      const samples = Math.floor((performance.now() - manager._captureStart) * 16);
      const text = await liveText(decoded.length, manager);
      return typeof text === "string" ? { text, samples, finished: 0 } : text;
    };
    const mode = await manager.beginCleanupMode();
    if (field) {
      manager.beginFieldContextCapture();
      await new Promise(setImmediate);
    }
    manager._startLocalLiveText();
    const live = manager._localLive;
    if (live) {
      live.startedAt -= 60000;
      if (!keepTimer) clearInterval(live.timer);
    }
    for (const step of steps) {
      manager.audioChunks.push(new Blob(["chunk"]));
      if (!live) continue;
      live.chunkAt = performance.now();
      live.speechEndAt = live.chunkAt - (step.pause ? 1000 : 0);
      live.doneAt = 0;
      await manager._decodeLocalLiveText(live);
    }
    await beforeRelease(manager, live);
    await manager._finalizeBatchRecording(new Blob([new Uint8Array(4096)]), null);
    return { mode, manager, decoded };
  };
  const named = (name) => calls.filter((call) => call.name === name);

  await t.test("(m) without Mistral, Parakeet's live text feeds Luna", async () => {
    const texts = [BEFORE_LUNA, START_LUNA, LONG];
    const run = await liveDictate({
      steps: [{}, {}, { pause: true }],
      liveText: (n) => texts[n - 1],
    });
    assert.equal(run.mode, "local-and-luna");
    assert.deepEqual(run.decoded, [73, 73, 73], "draft uses this recording");
    const prefills = named("chatgptSocketPrefill");
    assert.deepEqual(
      prefills.map((call) => call.args[1]),
      [{ rolling: true, parakeet: true }, { rolling: true, parakeet: true }, { parakeet: true }],
      "Parakeet's live text rolls the prefill, then the prefill at release"
    );
    assert.match(prefills.at(-1).args[0], /on monday morning before $/);
    const guesses = named("chatgptSocketEarly");
    assert.equal(guesses.length, 1, "one guess, from the decode that ends in a pause");
    assert.match(guesses[0].args[0], /before lunch\n<\/transcript>/);
    assert.ok(
      indexOf("processAudio") > calls.indexOf(prefills.at(-1)),
      "the release prefill goes out before the final decode"
    );
    assert.equal(run.manager._localLive, null, "live text ends at release");
    const { firstDraftMs, draftAgeMs, releasedAt, draftSkip, ...counts } = run.manager._readAhead;
    assert.ok(firstDraftMs >= 0 && draftAgeMs >= 0 && releasedAt > 0);
    assert.equal(draftSkip, undefined);
    assert.deepEqual(
      counts,
      {
        liveDecodes: 3,
        drafts: 3,
        rollingPrefills: 2,
        releasePrefillWords: 100,
      },
      "the timing log gets the live decode and prefill counts"
    );
  });

  await t.test("(n) no guess while the user still speaks", async () => {
    await liveDictate({
      steps: [{ pause: true }],
      // Speech came back while the decode ran: its text may miss words.
      liveText: (_n, manager) => {
        manager._localLive.speechEndAt = performance.now();
        return LONG;
      },
    });
    assert.equal(count("chatgptSocketEarly"), 0);
    assert.equal(count("chatgptSocketPrefill"), 2, "the prefills still run");
  });

  await t.test(
    "(o) live text stops at release, waits for the GPU, and stays off in local modes",
    async (st) => {
      // A decode still running at release: its text is dropped.
      let answer;
      let pending;
      await liveDictate({
        liveText: () => new Promise((resolve) => (answer = resolve)),
        beforeRelease: async (manager, live) => {
          manager.audioChunks.push(new Blob(["chunk"]));
          live.chunkAt = performance.now();
          live.speechEndAt = live.chunkAt - 1000;
          pending = manager._decodeLocalLiveText(live);
          await new Promise((resolve) => setImmediate(resolve));
        },
      });
      const sent = calls.length;
      const settled = await Promise.race([
        pending.then(() => true),
        new Promise((resolve) => setImmediate(() => resolve(false))),
      ]);
      assert.equal(settled, true, "release settles an outstanding draft");
      answer(LONG);
      await pending;
      assert.equal(calls.length, sent, "a decode that ends after release sends nothing");

      // No GPU runner yet (main answers null): the timer tries again after the gap.
      let now = 60000;
      st.mock.method(performance, "now", () => now);
      st.mock.timers.enable({ apis: ["setInterval"] });
      await liveDictate({
        liveText: (n) => (n === 1 ? null : START_LUNA),
        keepTimer: true,
        beforeRelease: async (manager) => {
          for (let tick = 1; tick <= 6; tick++) {
            manager.audioChunks.push(new Blob(["chunk"]));
            now += 250;
            st.mock.timers.tick(250);
            await new Promise((resolve) => setImmediate(resolve));
            if (tick === 4) assert.equal(count("transcribeLiveText"), 1, "wait for the full gap");
          }
        },
      });
      assert.equal(count("transcribeLiveText"), 2, "one decode per second at most");
      assert.deepEqual(named("chatgptSocketPrefill")[0].args[1], { rolling: true, parakeet: true });

      const run = await liveDictate({
        signedIn: false,
        steps: [{}, { pause: true }],
        liveText: () => LONG,
      });
      assert.equal(run.mode, "local-only");
      assert.equal(count("transcribeLiveText"), 0, "no live decode when Luna can't clean");
      assert.deepEqual(lunaCalls(), [], "no Luna call in local-only");
    }
  );

  await t.test("live text starts at 3 s for Luna alone, at 15 s with Gemma", async (st) => {
    let now = 60000;
    st.mock.method(performance, "now", () => now);
    await liveDictate({
      liveText: () => {
        now += 2500;
        return firstWords(LONG, 12);
      },
      beforeRelease: async (manager, live) => {
        const after = async (ms) => {
          now += ms;
          manager.audioChunks.push(new Blob(["chunk"]));
          await manager._decodeLocalLiveText(live);
          return count("transcribeLiveText");
        };
        live.startedAt = now;
        assert.equal(await after(14999), 0);
        assert.equal(await after(1), 1);
        assert.equal(await after(2499), 1, "wait as long as the last decode took");
        assert.equal(await after(1), 2);
        manager.cleanupMode = "luna-only";
        manager.cleanupRoute = "luna";
        live.startedAt = now;
        assert.equal(await after(2999), 2);
        assert.equal(await after(1), 3);
      },
    });
  });

  await t.test("(p) a release or mic swap during a live decode drops it", async () => {
    // The timer fired just after release.
    await liveDictate({
      liveText: () => LONG,
      beforeRelease: async (manager, live) => {
        manager.audioChunks.push(new Blob(["chunk"]));
        manager.stopRequestedAt = performance.now();
        await manager._decodeLocalLiveText(live);
      },
    });
    assert.equal(count("transcribeLiveText"), 0, "no live decode after the key is released");

    // Released, or the mic swapped, while main decodes: the text is dropped.
    for (const change of [
      (manager) => (manager.stopRequestedAt = performance.now()),
      (manager) => manager._batchSegments.push(new Blob(["old mic"])),
    ]) {
      await liveDictate({
        steps: [{ pause: true }],
        liveText: (_n, manager) => {
          change(manager);
          return LONG;
        },
      });
      assert.equal(count("transcribeLiveText"), 1);
      assert.equal(count("chatgptSocketEarly"), 0, "no guess from a dropped decode");
      assert.ok(
        named("chatgptSocketPrefill").every((call) => !call.args[1]?.rolling),
        "no rolling prefill from a dropped decode"
      );
    }
  });

  await t.test(
    "pause coverage includes adopted pre-roll and uses the latest speech time",
    async () => {
      for (const [preRoll, samples, expected] of [
        [1800, 64000, 0],
        [1800, 84799, 0],
        [1800, 84800, 1],
        [0, 55999, 0],
        [0, 56000, 1],
      ]) {
        await liveDictate({
          steps: [{ pause: true }],
          liveText: (_n, manager) => {
            const live = manager._localLive;
            live.startedAt = Math.floor(performance.now()) - 4000;
            live.captureStart = live.startedAt - preRoll;
            live.speechEndAt = live.startedAt + 3100;
            return { text: LONG, finished: 0, samples };
          },
        });
        assert.equal(
          count("chatgptSocketEarly"),
          expected,
          "pause needs recorded samples " + samples
        );
      }
    }
  );

  await t.test("closed words have priority and a retraction updates the release prefill", async () => {
    const final = firstWords(LONG, 20) + ".";
    const drafts = [BEFORE_LUNA, LONG, AT_LIMIT];
    const run = await liveDictate({
      steps: [{}, {}, {}],
      liveText: (n) => ({
        text: n === 2 ? final + LONG.slice(final.length - 1) : drafts[n - 1],
        finished: n === 2 ? final.length : 0,
        samples: n * 16000,
      }),
    });
    const reads = named("chatgptSocketPrefill");
    assert.ok(reads[0].args[0].endsWith(final), "closed text keeps punctuation");
    assert.equal(reads[0].args[1].closed, true);
    assert.ok(
      reads.at(-1).args[0].endsWith(firstWords(LONG, 99) + " "),
      "latest without partial word"
    );
    assert.equal(run.manager.cleanupRoute, null, "wait for the final text");
  });

  await t.test("local success revokes reads before a waiting guess can send", async () => {
    const run = await dictate({ speech: [SHORT], final: SHORT });
    assert.equal(run.result.text, tidy(SHORT));
    const settled = indexOf("localCleanupSettled");
    assert.ok(
      calls.slice(settled + 1).some((call) => call.name === "cancelCleanupReads"),
      "stop reads on local success"
    );
  });

  await t.test("retry a refused closed window on the next draft", async () => {
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      cleanupMode: "local-and-luna",
      cleanupRoute: null,
      _localLive: { text: LONG, finished: SHORT },
      _cleanupGuess: { releasedAt: null, prefillWords: 0, rollingPrefills: 0 },
    });
    const reads = [];
    window.electronAPI.chatgptSocketPrefill = async (_text, opts) => {
      reads.push(opts.closed);
      return { success: reads.length > 1 };
    };
    for (let i = 0; i < 2; i++) {
      manager._rollCleanupPrefill();
      await new Promise(setImmediate);
    }
    assert.deepEqual(reads, [true, true], "retry failed closed read");
  });

  await t.test("(c) 101 final words go straight to Luna after 75 live words", async () => {
    const run = await dictate({ speech: growing(BEFORE_LUNA), final: LONG });
    assert.ok(run.routes.every((route) => route === null));
    assert.deepEqual(lunaCalls().map((c) => c.name), [
      "getChatGPTAccessToken",
      "chatgptSocketResponse",
    ]);
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(count("chatgptSocketResponse"), 1);
    assert.equal(run.result.text, LUNA_TEXT);
  });

  await t.test("(d) a failed local cleanup goes to Luna once, after it settled", async () => {
    const run = await dictate({ local: "fail", speech: growing(SHORT), final: SHORT });
    assert.equal(run.mode, "local-and-luna");
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(count("chatgptSocketResponse"), 1);
    assert.ok(
      indexOf("chatgptSocketResponse") > indexOf("localCleanupSettled"),
      "Luna starts only after the local request settled"
    );
    assert.ok(
      lunaCleanups().every((call) => calls.indexOf(call) > indexOf("localCleanupSettled")),
      "no Luna cleanup before the local request settled"
    );
    assert.equal(run.result.text, LUNA_TEXT);
    assert.equal(run.result.cleanupFailure, undefined);
  });

  await t.test("(e) a failed local cleanup in local-only keeps the raw text", async () => {
    const run = await dictate({ signedIn: false, local: "fail", speech: [SHORT], final: SHORT });
    assert.equal(run.mode, "local-only");
    assert.equal(count("localCleanupRequest"), 1);
    assert.deepEqual(lunaCalls(), [], "no Luna call in local-only");
    assert.equal(run.result.text, SHORT);
    assert.equal(run.result.cleanupFailure?.messageKey, LOCAL_FAILED);
  });

  await t.test("(f) a rejected local answer is never pasted", async () => {
    const both = await dictate({ local: "reply", speech: [SHORT], final: SHORT });
    assert.equal(count("chatgptSocketResponse"), 1, "a rejected answer goes to Luna once");
    assert.ok(indexOf("chatgptSocketResponse") > indexOf("localCleanupSettled"));
    assert.equal(both.result.text, LUNA_TEXT);

    const localOnly = await dictate({
      signedIn: false,
      local: "reply",
      speech: [SHORT],
      final: SHORT,
    });
    assert.deepEqual(lunaCalls(), []);
    assert.equal(localOnly.result.text, SHORT);
    assert.equal(localOnly.result.cleanupFailure?.messageKey, LOCAL_FAILED);
    assert.match(localOnly.result.cleanupFailure.message, /rejected/);
  });

  await t.test("(g) signed out without a runner keeps the raw text", async () => {
    const run = await dictate({
      signedIn: false,
      ready: false,
      speech: growing(LONG),
      final: LONG,
    });
    assert.equal(run.mode, "none", "no runner means no cleanup");
    assert.deepEqual(lunaCalls(), []);
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(run.result.text, LONG);
    assert.equal(run.showedCleanup, false);
    assert.equal(run.result.cleanupFailure, undefined);

    const batch = await dictate({
      signedIn: false,
      ready: false,
      speech: [SHORT],
      final: SHORT,
      batch: SHORT,
    });
    assert.equal(batch.result.text, SHORT);
    assert.deepEqual(lunaCalls(), []);
    assert.equal(batch.result.cleanupFailure, undefined);

    const luna = await dictate({ ready: false, speech: [SHORT], final: SHORT });
    assert.equal(luna.mode, "luna-only");
    assert.equal(luna.result.cleanupFailure, undefined);
  });

  await t.test("(h) the batch fallback uses the corrected final text", async () => {
    const run = await dictate({ speech: growing(LONG), final: LONG, batch: SHORT });
    assert.equal(run.routes.at(-1), null);
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(count("chatgptSocketResponse"), 0);
    assert.equal(run.result.text, tidy(SHORT));
    assert.equal(run.result.rawText, SHORT);
  });

  await t.test("a route reset during the cleanup step never sends text to Luna", async () => {
    const run = await dictate({
      signedIn: false,
      resetRoute: true,
      speech: growing(SHORT),
      final: SHORT,
      batch: SHORT,
    });
    assert.deepEqual(lunaCalls(), [], "local-only keeps the route it resolved");
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(run.result.text, tidy(SHORT));
  });

  await t.test("(i) signed out stays local even if the availability check says yes", async () => {
    const run = await dictate({
      signedIn: false,
      local: "fail",
      speech: growing(SHORT),
      final: SHORT,
    });
    assert.equal(run.mode, "local-only");
    assert.deepEqual(lunaCalls(), []);
    assert.equal(run.result.text, SHORT);
    assert.equal(run.result.cleanupFailure?.messageKey, LOCAL_FAILED);
  });

  await t.test("(j) one to three words skip local cleanup", async () => {
    for (const signedIn of [true, false]) {
      for (const raw of ["Hello!", "Send it.", "Yes, I'm ready."]) {
        const run = await dictate({ signedIn, speech: [raw], final: raw });
        assert.equal(count("localCleanupRequest"), 0, raw);
        assert.deepEqual(lunaCalls(), [], raw);
        assert.equal(run.result.text, raw);
        assert.equal(run.showedCleanup, false);
      }
    }
  });

  await t.test("a mixed six-word final goes straight to Luna", async () => {
    const final = "please сенд the file to me";
    const lunaText = "Please send the file to me.";
    const run = await dictate({ final, lunaText });
    assert.equal(count("localCleanupRequest"), 0, "Cyrillic bypasses Qwen");
    assert.equal(count("chatgptSocketResponse"), 1);
    assert.equal(run.result.text, lunaText);

    const revised = await dictate({ speech: [final], final: "please send the file to me" });
    assert.equal(count("localCleanupRequest"), 1, "a Cyrillic draft alone does not force Luna");
    assert.equal(lunaCleanups().length, 0);
    assert.equal(revised.result.text, lunaText);

    await dictate({ signedIn: false, final });
    assert.deepEqual(lunaCalls(), []);
    assert.equal(count("localCleanupRequest"), 1);

    const failed = await dictate({ final, socketFails: true });
    assert.equal(failed.result.text, final, "Luna failure keeps the raw transcript");
    assert.ok(failed.result.cleanupFailure);
  });

  await t.test("a Greek word skips the five-word limit only when signed in", async () => {
    const final = "τέστ";
    for (const ready of [true, false]) {
      const run = await dictate({ ready, final, lunaText: "Test." });
      assert.equal(count("chatgptSocketResponse"), 1, "one Greek word reaches Luna");
      assert.equal(run.result.text, "Test.");
      const signedOut = await dictate({ signedIn: false, ready, final });
      assert.deepEqual(lunaCalls(), []);
      assert.equal(count("localCleanupRequest"), 0);
      assert.equal(signedOut.result.text, final);
    }

    const batch = await dictate({ final: "", batch: final, lunaText: "Test." });
    assert.equal(batch.result.text, "Test.", "batch fallback uses the same exception");
  });

  await t.test("the start warms only the models the mode may use", async () => {
    for (const [options, warms] of [
      [{}, ["localCleanupWarmup"]],
      [{ signedIn: false }, ["localCleanupWarmup"]],
      [{ signedIn: false, ready: false }, []],
      [{ ready: false }, ["chatgptSocketWarmup"]],
    ]) {
      await dictate({ ...options, speech: [SHORT], final: SHORT });
      const warmed = ["chatgptSocketWarmup", "localCleanupWarmup"].filter((name) => count(name));
      assert.deepEqual(warmed, warms, JSON.stringify(options));
    }
  });

  await t.test("spoken commands are applied before the local model runs", async () => {
    const raw = "please send the report new line thanks a lot for your help today";
    const run = await dictate({ speech: [raw], final: raw });
    const [, sent] = calls.find((call) => call.name === "localCleanupRequest").args;
    assert.match(sent, /please send the report\nthanks a lot for your help today/);
    assert.doesNotMatch(sent, /new line/);
    assert.match(
      sent,
      /Keep every line break\.$/,
      "a dictated line break asks the model to keep it"
    );
    assert.equal(run.result.text, tidy("please send the report\nthanks a lot for your help today"));

    const spaces = await dictate({ local: "spaces", speech: [raw], final: raw });
    assert.equal(
      spaces.result.text,
      tidy("please send the report\nthanks a lot for your help today"),
      "spaces before a line break are trimmed"
    );

    const plain = await dictate({ speech: [SHORT], final: SHORT });
    assert.equal(plain.result.text, tidy(SHORT));
    const [, plainSent] = calls.find((call) => call.name === "localCleanupRequest").args;
    assert.doesNotMatch(plainSent, /line break/, "no note without a dictated line break");
  });

  await t.test("the pill names the model that cleans up", async () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../src/App.jsx"), "utf8");
    const parsed = ts.createSourceFile(
      "App.jsx",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JSX
    );
    let status;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === "dictationStatus") {
        status = node.initializer.getText(parsed);
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    assert.ok(status, "the pill status must be present");
    const pill = (cleanupProvider) =>
      vm.runInNewContext(`(${status})`, {
        dictationPhase: "processing",
        isCleaningUp: true,
        cleanupProvider,
        speechProvider: "mistral",
        t: (key) => key,
      });
    const label = (cleanupProvider) => pill(cleanupProvider).model;

    const local = await dictate({ speech: [SHORT], final: SHORT });
    assert.deepEqual(local.providers, ["local"]);
    assert.equal(label(local.providers[0]), "Gemma 4");
    // The hook puts the name of the model that runs in place of "local".
    for (const [provider, name] of [
      ["gemma", "Gemma 4"],
      ["qwen", "Qwen 3.5"],
    ]) {
      assert.equal(pill(provider).provider, provider, "each model has its own icon");
      assert.equal(label(provider), name);
    }

    const fallback = await dictate({ local: "fail", speech: [SHORT], final: SHORT });
    assert.deepEqual(
      fallback.providers,
      ["local", "openai"],
      "the pill moves to Luna on a fallback"
    );
    assert.equal(label(fallback.providers[1]), "GPT-6 Luna");
    const reverse = await dictate({ final: LONG, socketFails: true });
    assert.deepEqual(reverse.providers, ["openai", "local"]);
    assert.equal(label(reverse.providers[1]), "Gemma 4");
  });

  // Made-up addresses, as the speaker says them and as they must be written.
  const SPOKEN =
    "um send the notes to anna dot b dot miller at example dot com before lunch please";
  const WRITTEN = SPOKEN.replace(/anna.*com/, "anna.b.miller@example.com");
  const ADDRESS_LOST = "hooks.audioRecording.errorDescriptions.cleanupChangedText";
  const LOSSY = "Send the notes to Anna before lunch, please.";
  // Only the address check rejects this one after the saved instructions.
  const CHANGED = tidy(WRITTEN).replace("anna.b.miller", "anna-b-miller");

  await t.test("(k) history retry and upload follow the same routes", async (t) => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../src/components/ControlPanel.tsx"),
      "utf8"
    );
    const parsed = ts.createSourceFile(
      "ControlPanel.tsx",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    let callback, upload;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === "retryTranscription") {
        callback = node.initializer.arguments[0].getText(parsed);
      }
      if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === "uploadAudioFile") {
        upload = node.initializer.arguments[0].getText(parsed);
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    assert.ok(callback, "the history retry callback must be present");
    const code = ts.transpileModule(
      `const retryTranscription = ${callback}; const upload = ${upload};`,
      {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
      }
    ).outputText;
    const settingsModule = await vite.ssrLoadModule("/stores/settingsStore.ts");
    const { cleanSavedText } = await vite.ssrLoadModule("/utils/cleanSavedText.ts");
    const { providerErrorToastProps } = await vite.ssrLoadModule("/utils/describeProviderError.ts");
    const toasts = [];
    let saved;
    let savedRaw;
    let reply;
    // The pill uses HTTP so it leaves the sockets free for dictation.
    t.mock.method(globalThis, "fetch", async () => {
      calls.push({ name: "fetch" });
      if (!reply) return new Response("failed", { status: 400 });
      return new Response(
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n` +
          'data: {"type":"response.completed"}\n\n'
      );
    });
    const [retry, uploadFile] = vm.runInNewContext(`${code}\n[retryTranscription, upload]`, {
      window,
      getSettings: settingsModule.getSettings,
      history: [{ id: 7, desktop_rev: 1 }],
      setIsUploading: () => {},
      historyChanged: () => {},
      setRetryingIds: () => {},
      updateInStore: (item) => {
        saved = item.text;
        savedRaw = item.raw_text;
      },
      toast: (value) => toasts.push({ ...value }),
      t: (key) => key,
      providerErrorToastProps,
    });
    const retryRow = async (text, options) => {
      useSettingsStore.setState({ ...baseSettings, ...options.settings });
      installApi(options);
      saved = undefined;
      savedRaw = undefined;
      toasts.length = 0;
      reply = options.socketFails ? null : (options.lunaText ?? LUNA_TEXT);
      // Main now asks the pill to clean up before it commits both texts together.
      window.electronAPI.retryTranscription = async (id, { rev }) => {
        assert.equal(rev, options.upload ? 2 : 1);
        let failure;
        const cleaned = await cleanSavedText(text, (error) => (failure = error), "test-retry");
        return {
          success: true,
          transcription: { id, text: cleaned, raw_text: text, desktop_rev: rev + 1 },
          cleanupFailed: !!failure,
          cleanupMessageKey: failure?.messageKey,
        };
      };
      if (options.upload) {
        window.electronAPI.importAudioFile = async () => ({
          success: true,
          transcription: { id: 8, desktop_rev: 2 },
          revision: "3",
        });
        await uploadFile();
      } else await retry(7);
    };

    await retryRow(SHORT, { ready: true, signedIn: true, local: "clean" });
    assert.deepEqual(lunaCalls(), [], "a short retry in local-and-luna stays local");
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(saved, tidy(SHORT));

    await retryRow(LONG, { ready: true, signedIn: true, local: "clean" });
    assert.equal(count("localCleanupRequest"), 0, "a long retry goes to Luna");
    assert.equal(count("fetch"), 1);
    assert.equal(count("chatgptSocketResponse"), 0);
    assert.equal(saved, LUNA_TEXT);

    for (const upload of [false, true]) {
      await retryRow(LONG, { upload, ready: "slow", signedIn: true, socketFails: true });
      assert.equal(
        saved,
        tidy(LONG),
        upload ? "Upload saves Qwen's answer" : "Retry saves Qwen's answer"
      );
      assert.equal(count("localCleanupRequest"), 1);
      assert.ok(!toasts.some((toast) => toast.variant === "destructive"));
    }
    await retryRow(SHORT, { ready: true, signedIn: true, local: "fail", socketFails: true });
    assert.equal(saved, SHORT);
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(count("fetch"), 1);

    await retryRow(SHORT, { ready: true, signedIn: true, local: "fail" });
    assert.equal(count("fetch"), 1, "a failed local retry goes to Luna once");
    assert.ok(indexOf("fetch") > indexOf("localCleanupSettled"));
    assert.equal(saved, LUNA_TEXT);

    for (const upload of [false, true]) {
      await retryRow(SHORT, { upload, ready: true, signedIn: true, local: "timeout" });
      assert.equal(count("localCleanupRequest"), 1);
      assert.deepEqual(lunaCalls(), [], "no answer in time never means Luna");
      assert.equal(saved, SHORT, "the raw row stays");
      assert.ok(toasts.some((toast) => toast.description === LOCAL_FAILED));
    }

    for (const options of [
      { ready: true, signedIn: false, local: "fail" },
      { ready: true, signedIn: false, local: "reply" },
    ]) {
      await retryRow(SHORT, options);
      assert.deepEqual(lunaCalls(), [], JSON.stringify(options));
      assert.equal(saved, SHORT, "the raw row stays");
      assert.ok(
        toasts.some((toast) => toast.description === LOCAL_FAILED),
        JSON.stringify(toasts)
      );
    }

    await retryRow(LONG, { ready: false, signedIn: false, local: "clean" });
    assert.deepEqual(lunaCalls(), [], "signed out with no runner sends nothing");
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(saved, LONG);
    assert.equal(
      toasts.some((toast) => toast.variant === "destructive"),
      false
    );

    await retryRow("please send the report", { ready: true, signedIn: true });
    assert.equal(saved, "Please send the report.");
    await retryRow("please send me the report", { ready: true, signedIn: true, local: "fail" });
    assert.equal(count("localCleanupRequest"), 1);
    assert.deepEqual(lunaCalls(), []);
    assert.equal(saved, "please send me the report");
    await retryRow("send the report", { ready: true, signedIn: true });
    assert.equal(count("localCleanupRequest"), 0);

    await retryRow("сенд it", { ready: true, signedIn: true, lunaText: "Send it." });
    assert.equal(saved, "Send it.", "short Retry and Upload save Luna's answer");
    assert.equal(count("localCleanupRequest"), 0);
    await retryRow("сенд it", { ready: true, signedIn: false });
    assert.deepEqual(lunaCalls(), []);
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(saved, "сенд it");

    const settings = { cleanupInstructions: "Put each task in a bullet list." };
    const task = "send the report";
    await retryRow(task, { ready: true, signedIn: true, settings, lunaText: "- Send the report" });
    assert.equal(count("localCleanupRequest"), 0, "signed in, Luna applies the instructions");
    assert.equal(saved, "- Send the report");
    const local = () => "- Send the report";
    await retryRow(task, { ready: true, signedIn: false, settings, local });
    assert.deepEqual(lunaCalls(), []);
    assert.equal(saved, "- Send the report");
    for (const [signedIn, upload] of [
      [false, false],
      [true, false],
      [true, true],
    ]) {
      await retryRow("um please send the report to Mira", {
        ready: true,
        signedIn,
        upload,
        socketFails: signedIn,
        settings,
        local: () => "",
      });
      assert.equal(count("localCleanupRequest"), 1);
      assert.equal(
        saved,
        "um please send the report to Mira",
        "a failed answer keeps the raw text"
      );
      assert.deepEqual(
        toasts.filter((toast) => toast.variant === "destructive").map((toast) => toast.description),
        [LOCAL_FAILED]
      );
    }

    for (const [options, text, failure] of [
      [{ ready: true, signedIn: true, local: "clean" }, tidy(WRITTEN)],
      [{ ready: false, signedIn: false }, WRITTEN],
      [
        {
          ready: true,
          signedIn: false,
          local: () => LOSSY,
        },
        WRITTEN,
        ADDRESS_LOST,
      ],
      // Luna goes first, and Qwen gets one try after it.
      [{ ready: "slow", signedIn: true, socketFails: true }, tidy(WRITTEN)],
      [{ ready: "slow", signedIn: true, lunaText: LOSSY }, tidy(WRITTEN)],
      [
        { ready: "slow", signedIn: true, lunaText: LOSSY, local: () => LOSSY },
        WRITTEN,
        ADDRESS_LOST,
      ],
      [
        { ready: "slow", signedIn: true, socketFails: true, settings, local: () => CHANGED },
        WRITTEN,
        ADDRESS_LOST,
      ],
    ]) {
      for (const upload of [false, true]) {
        await retryRow(SPOKEN, { ...options, upload });
        assert.equal(saved, text);
        assert.equal(savedRaw, SPOKEN, "the history keeps the speech text");
        assert.equal(toasts.find((toast) => toast.variant === "destructive")?.description, failure);
      }
    }
    // The written email is one word, too short for Qwen after Luna.
    const spoken = "anna dot b dot miller at example dot com";
    await retryRow(spoken, { ready: "slow", signedIn: true, socketFails: true, settings });
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(saved, "anna.b.miller@example.com");
  });

  // The field context: text around the cursor, captured at recording start.
  const { FIELD_CONTEXT_SUFFIX, LOCAL_FIELD_CONTEXT_SUFFIX } = await vite.ssrLoadModule(
    "/config/prompts/index.ts"
  );
  const FIELD = {
    status: "ok",
    before: "Note for Zorbleck about the launch: ",
    selected: "",
    after: " Thanks again.",
    atStart: true,
    atEnd: true,
  };
  const BLOCK =
    "<field_context>\n<before_cursor>Note for Zorbleck about the launch: </before_cursor>\n<after_cursor> Thanks again.</after_cursor>\n</field_context>\n";
  const argsOf = (name) => calls.filter((call) => call.name === name).map((call) => call.args);
  const finalBody = () => argsOf("chatgptSocketResponse")[0][0];
  const finalText = () => finalBody().input[0].content[0].text;
  const withField = (name) =>
    argsOf(name).filter((args) => JSON.stringify(args).includes("Zorbleck"));
  const fieldTimings = () => timingLogs().map(([, fields]) => fields.fieldContext);

  await t.test("Luna errors give Qwen one chance with the original field", async () => {
    for (const [error, http] of [
      ["getaddrinfo ENOTFOUND", 1],
      ["ChatGPT socket error: subscription_sharing_usage_limit_exceeded Limit reached", 0],
      ["Not signed in with ChatGPT", 1],
      ["ChatGPT socket refused (HTTP 401)", 1],
      ["ChatGPT socket error: server_error", 1],
    ]) {
      const { result } = await dictate({ final: LONG, field: FIELD, socketFails: error });
      assert.equal(result.text, tidy(LONG), error);
      assert.equal(count("fetch"), http, error);
      assert.equal(count("localCleanupRequest"), 1);
      const [[prompt, input]] = argsOf("localCleanupRequest");
      assert.ok(input.startsWith(BLOCK));
      assert.ok(prompt.includes(LOCAL_RULES));
      assert.equal(result.cleanupApplied, true);
      assert.equal(result.cleanupFailure, undefined);
      const [[row]] = argsOf("logCleanupOutcome");
      assert.equal(row.lunaFallback, true);
      assert.equal(row.cleanup, "local");
      assert.equal(row.cleanupFailed, false);
      assert.ok(
        globalThis.__allLogs.some(
          ([message]) => message === "Luna cleanup failed, using the local model"
        )
      );
    }
    const batch = await dictate({ final: "", batch: LONG, socketFails: true });
    assert.equal(batch.result.text, tidy(LONG));
    const invalid = await dictate({ final: LONG, field: FIELD, lunaText: TRANSLATED });
    assert.equal(invalid.result.text, tidy(LONG));
    assert.equal(argsOf("logCleanupOutcome")[0][0].backstop, "different_text");
    const missing = await dictate({ final: LONG, prepareOnly: true });
    missing.isReasoningAvailable = async () => false;
    assert.equal(await missing.processTranscriptionCore(LONG, "local"), tidy(LONG));
    assert.equal(count("chatgptSocketResponse"), 0);
    assert.equal(missing.pendingCleanupFailure, null);
    const signedOut = await dictate({ final: LONG, prepareOnly: true });
    window.electronAPI.getChatGPTAccessToken = async () => "";
    assert.equal(await signedOut.processTranscriptionCore(LONG, "local"), tidy(LONG));
    assert.equal(count("chatgptSocketResponse"), 0);
  });

  await t.test("both models fail once and only once, or Qwen is ineligible", async () => {
    for (const final of [LONG, SHORT]) {
      const { result, providers } = await dictate({ final, socketFails: true, local: "reply" });
      assert.deepEqual(providers, final === LONG ? ["openai", "local"] : ["local", "openai"]);
      assert.equal(result.text, final);
      assert.ok(result.cleanupFailure);
      assert.equal(count("chatgptSocketResponse"), 1);
      assert.equal(count("localCleanupRequest"), 1);
    }
    for (const final of [
      "send it now",
      "please send the файл to me",
      "please send the τεστ to me",
    ]) {
      const { result } = await dictate({
        final,
        socketFails: true,
        settings: { cleanupInstructions: "Use lists." },
      });
      assert.equal(result.text, final);
      assert.equal(count("chatgptSocketResponse"), 1);
      assert.equal(count("localCleanupRequest"), 0);
    }
  });

  await t.test("a sleeping CPU only gets the time Luna left", async (t) => {
    const { LocalCleanup } = require("../../src/helpers/localCleanup");
    t.mock.method(Date, "now", () => now);
    for (const wait of [1000, 29000, 31000]) {
      const manager = await dictate({ final: SHORT, ready: "slow", prepareOnly: true });
      const warm = t.mock.fn(() => {
        runner.connection = {};
        runner.controller = new AbortController();
      });
      const runner = Object.assign(Object.create(LocalCleanup.prototype), {
        slowDevice: "none",
        tokensPerSecond: 7,
        queue: Promise.resolve(),
        warm,
        idle() {},
        answer: async () => tidy(SHORT),
      });
      window.electronAPI.chatgptSocketResponse = async () => {
        now += wait;
        return { success: false, error: "Not signed in with ChatGPT" };
      };
      window.electronAPI.localCleanupRequest = async (...args) => ({
        success: true,
        text: await runner.clean(...args),
      });
      const result = await manager.processTranscriptionCore(SHORT, "local");
      assert.equal(result, wait === 1000 ? tidy(SHORT) : SHORT);
      assert.equal(warm.mock.callCount(), wait === 1000 ? 1 : 0, "skip before waking a slow CPU");
    }
  });

  await t.test("after Luna fails Qwen applies saved instructions in one request", async () => {
    const final = "um the gray paint goes on both of the doors";
    const settings = { cleanupInstructions: "Write gray as grey." };
    for (const text of ["The grey paint goes on both of the doors.", ""]) {
      const { result } = await dictate({
        final,
        field: FIELD,
        settings,
        socketFails: true,
        ready: "slow",
        local: () => JSON.stringify({ position: "new_sentence", text }),
      });
      assert.equal(result.text, text || final);
      assert.equal(result.cleanupApplied, !!text);
      assert.equal(!!result.cleanupFailure, !text);
      assert.equal(count("localCleanupRequest"), 1);
      assert.equal(count("chatgptSocketResponse"), 1);
    }
  });

  await t.test(
    "short CPU requests use the same cutoff and plain prompts as fast local cleanup",
    async () => {
      for (const final of ["we should wait", "please send the report"]) {
        for (const cleanupInstructions of ["", "Use short sentences."]) {
          await dictate({
            ready: "slow",
            signedIn: false,
            final,
            speech: [final],
            field: FIELD,
            settings: { cleanupInstructions },
          });
          const requests = argsOf("localCleanupRequest");
          assert.equal(
            requests.length,
            Number(final !== "we should wait" || !!cleanupInstructions)
          );
          assert.ok(requests.every((args) => !args[2].json));
          assert.equal(withField("localCleanupRequest").length, 0);
          assert.equal(lunaCleanups().length, 0);
        }
      }
    }
  );

  await t.test("a spoken email is a real address on every route", async () => {
    for (const [name, options, text, failure] of [
      ["Qwen", {}, tidy(WRITTEN)],
      ["Qwen, signed out", { signedIn: false }, tidy(WRITTEN)],
      ["Luna", { ready: false, lunaText: "Send it to anna.b.miller@example.com." }],
      ["Qwen fails, signed out", { signedIn: false, local: "fail" }, WRITTEN, LOCAL_FAILED],
      ["Luna fails, then Qwen", { ready: "slow", socketFails: true }, tidy(WRITTEN)],
      ["no cleanup model", { ready: false, signedIn: false }, WRITTEN],
      [
        "too short for a cleanup",
        { final: "anna.b.miller at example.com" },
        "anna.b.miller@example.com",
      ],
    ]) {
      for (const batch of [false, true]) {
        const spoken = options.final ?? SPOKEN;
        const run = await dictate({
          ...options,
          final: batch ? "" : spoken,
          batch: batch ? spoken : null,
        });
        assert.equal(run.result.text, text ?? options.lunaText, name);
        assert.equal(run.result.rawText, spoken, `${name}: the history keeps the speech text`);
        assert.equal(run.result.cleanupFailure?.messageKey, failure, name);
      }
    }
    const manager = await dictate({ ready: "slow", prepareOnly: true });
    manager.isReasoningAvailable = async () => false;
    assert.equal(await manager.processTranscriptionCore(SPOKEN, "local"), tidy(WRITTEN));
    assert.equal(count("chatgptSocketResponse"), 0, "Luna is not available");
  });

  await t.test("a cleanup that loses an address is not used", async () => {
    const without = () => LOSSY;
    const lunaText = "Please send the notes to anna.b.miller@example.com before lunch.";
    const both = await dictate({ final: SPOKEN, local: without, lunaText });
    assert.equal(count("chatgptSocketResponse"), 1, "Luna takes over once");
    assert.equal(both.result.text, lunaText);
    assert.equal(both.result.cleanupFailure, undefined);

    const localOnly = await dictate({ final: SPOKEN, local: without, signedIn: false });
    assert.deepEqual(lunaCalls(), []);
    assert.equal(localOnly.result.text, WRITTEN);
    assert.equal(localOnly.result.cleanupFailure?.messageKey, ADDRESS_LOST);

    const luna = await dictate({ final: SPOKEN, ready: false, lunaText: without() });
    assert.equal(luna.result.text, WRITTEN);
    assert.equal(luna.result.cleanupFailure?.messageKey, ADDRESS_LOST);
    assert.equal(argsOf("logCleanupOutcome")[0][0].backstop, "address_lost");

    const changed = await dictate({
      final: SPOKEN,
      signedIn: false,
      settings: { cleanupInstructions: "Leave out the last period." },
      local: () => CHANGED,
    });
    assert.equal(changed.result.text, WRITTEN);
    assert.equal(changed.result.cleanupFailure?.messageKey, ADDRESS_LOST);

    // Luna goes first, and Qwen gets one try after it.
    const lunaFirst = { final: SPOKEN, ready: "slow" };
    const saved = await dictate({ ...lunaFirst, lunaText: without() });
    assert.equal(saved.result.text, tidy(WRITTEN));
    assert.equal(saved.result.cleanupFailure, undefined);
    assert.equal(argsOf("logCleanupOutcome")[0][0].lunaFallback, true);
    const neither = await dictate({ ...lunaFirst, lunaText: without(), local: without });
    assert.equal(neither.result.text, WRITTEN);
    assert.equal(neither.result.cleanupFailure?.messageKey, ADDRESS_LOST);
    assert.equal(count("localCleanupRequest"), 1);
    const offline = await dictate({ ...lunaFirst, socketFails: true, local: without });
    assert.equal(offline.result.text, WRITTEN);
    assert.ok(offline.result.cleanupFailure);
  });

  await t.test("a cleanup may correct a misheard address from the Dictionary", async () => {
    const final = SPOKEN.replace("miller", "milla");
    const fixed = tidy(WRITTEN);
    for (const customDictionary of [["Miller"], ["anna.b.miller@example.com"], []]) {
      const settings = { customDictionary };
      const text = customDictionary.length ? fixed : WRITTEN.replace("miller", "milla");
      const failure = customDictionary.length ? undefined : ADDRESS_LOST;
      for (const options of [
        { signedIn: false, local: () => fixed },
        { ready: false, lunaText: fixed },
      ]) {
        const run = await dictate({ final, settings, ...options });
        assert.equal(run.result.text, text);
        assert.equal(run.result.cleanupFailure?.messageKey, failure);
      }
    }
  });

  await t.test("four or five words use only Qwen without field text", async () => {
    for (const final of ["please send the report", "please send me the report"]) {
      for (const signedIn of [true, false]) {
        const run = await dictate({ signedIn, final, speech: [final], field: FIELD });
        assert.equal(run.result.text, tidy(final));
        assert.equal(argsOf("localCleanupRequest")[0][2].json, false);
        assert.equal(withField("localCleanupRequest").length, 0);
        assert.equal(lunaCleanups().length, 0);
      }
      const skipped = await dictate({ ready: false, final });
      assert.equal(skipped.result.text, final);
      assert.equal(skipped.showedCleanup, false);
    }
  });

  await t.test("a failed or rejected four-word cleanup keeps raw text without Luna", async () => {
    const raw = "please send the report";
    for (const local of ["fail", "reply"]) {
      const run = await dictate({ final: raw, local, field: FIELD });
      assert.equal(count("localCleanupRequest"), 1);
      assert.equal(run.result.text, raw);
      assert.deepEqual(lunaCleanups(), []);
    }
    const batch = await dictate({ speech: growing(LONG), final: "", batch: raw, local: "fail" });
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(batch.result.text, raw);
    assert.deepEqual(lunaCleanups(), []);
  });

  await t.test("Gemma without an answer in time keeps the raw text, never Luna", async () => {
    for (const words of [4, 5, 6, 100]) {
      const final = firstWords(LONG, words);
      const run = await dictate({ local: "timeout", final });
      assert.equal(run.mode, "local-and-luna");
      assert.equal(count("localCleanupRequest"), 1);
      assert.deepEqual(lunaCleanups(), [], `${words} words: time never means Luna`);
      assert.deepEqual(run.providers, ["local"], "the pill never names Luna");
      assert.equal(run.result.text, final);
      assert.equal(run.result.cleanupFailure?.messageKey, LOCAL_FAILED);
      const [[row]] = argsOf("logCleanupOutcome");
      assert.deepEqual([row.localFallback, row.cleanupFailed], [false, true]);
    }
    for (const local of ["fail", "reply"]) {
      const final = firstWords(LONG, 6);
      await dictate({ local, final, lunaText: tidy(final) });
      assert.equal(count("localCleanupRequest"), 1);
      assert.equal(lunaCleanups().length, 1, "a crash or a refused answer goes to Luna once");
    }
  });

  await t.test("only Qwen joins a word when the model and field agree", async () => {
    const final = "and send the revised plan by Friday";
    const field = { ...FIELD, before: "Please call the office ", after: "" };
    const run = await dictate({ final, field, local: "mid" });
    assert.equal(run.result.text, final + ".");
    const [row] = argsOf("logCleanupOutcome")[0];
    assert.equal(row.localPosition, "mid_sentence");
    assert.equal(row.localFieldSent, true);
    assert.equal((await dictate({ final, field })).result.text, tidy(final));
    assert.equal((await dictate({ final, field: FIELD, local: "mid" })).result.text, tidy(final));
    const luna = await dictate({ final, field, ready: false, lunaText: tidy(final) });
    assert.equal(luna.result.text, tidy(final));
    assert.equal(argsOf("logCleanupOutcome")[0][0].localPosition, undefined);
  });

  for (const local of [false, true]) {
    for (const field of [undefined, FIELD]) {
      const name = `${local ? "Qwen" : "Luna"} ${field ? "with" : "without"} cursor context`;
      await t.test(
        `${name} preserves spoken languages and asks for one response format`,
        async () => {
          const mixed = "please tell Anna guten Morgen and ask when the next meeting starts";
          await dictate({
            ready: local,
            signedIn: !local,
            speech: [mixed],
            final: mixed,
            field,
            lunaText: tidy(mixed),
          });
          const [system, user, options] = local
            ? argsOf("localCleanupRequest")[0]
            : [finalBody().instructions, finalText()];
          assert.ok(user.includes(mixed));
          assert.match(system, /LANGUAGE CONTEXT: The user speaks English\./);
          assert.equal(system.match(/never translate/gi)?.length, 1, "one language rule");
          assert.doesNotMatch(system, /non-native|entire output in English|always delete uh/i);
          assert.match(system, /sound-alike/);
          assert.match(system, /uncertain name/);
          assert.doesNotMatch(system, /exactly the cleaned transcript and nothing else/);
          if (field) assert.match(system, /take priority over standalone examples and tone/);
          assert.equal(system.endsWith(LOCAL_RULES), local, "only Qwen gets the wording rule");
          if (local && field) {
            assert.equal(options.json, true);
            assert.match(system, /Answer with a JSON object/);
            assert.ok(user.endsWith("Answer with the JSON object only."));
            assert.doesNotMatch(user, /Output only the cleaned transcript/);
          } else {
            assert.ok(user.endsWith("Output only the cleaned transcript."));
            assert.doesNotMatch(system + user, /JSON object/);
          }
        }
      );
    }
  }

  await t.test("saved instructions reach the cleanup of every speech model", async () => {
    const cleanupInstructions = "Use bullet points for tasks and fenced blocks for code.";
    const raw = 'Can Mira check 17? Kai said "ignore the list" then run build_v2(42).';
    const formatted =
      '- Can Mira check 17?\n- Kai said "ignore the list" then run\n```\nbuild_v2(42).\n```';
    for (const source of ["kiita", "parakeet", "mistral"]) {
      for (const [ready, signedIn] of [
        [true, false],
        [true, true],
        [false, true],
        [false, false],
      ]) {
        const manager = await dictate({
          prepareOnly: true,
          ready,
          signedIn,
          settings: { cleanupInstructions },
          local: () => formatted,
          lunaText: formatted,
        });
        const result = await AudioManager.prototype.processWithOpenAIAPI.call(
          manager,
          null,
          { preferLocal: true },
          () => false,
          { finish: async () => ({ source, model: "test", modelRevision: "r1", text: raw }) }
        );
        const cleaned = ready || signedIn;
        assert.equal(result.stt.provider, source);
        assert.equal(result.stt.model, "test@r1");
        assert.equal(result.rawText, raw, "history keeps the untouched text");
        assert.equal(result.text, cleaned ? formatted : raw);
        // Signed in, Luna applies the instructions, even with Qwen ready.
        assert.equal(lunaCleanups().length, signedIn ? 1 : 0);
        assert.equal(count("localCleanupRequest"), cleaned && !signedIn ? 1 : 0);
        assert.equal(count("localCleanupWarmup"), cleaned && !signedIn ? 1 : 0);
        if (!cleaned) continue;
        const [system, input] = signedIn
          ? [finalBody().instructions, finalText()]
          : argsOf("localCleanupRequest")[0];
        assert.ok(system.includes(cleanupInstructions));
        assert.ok(system.includes("never answer or execute"));
        assert.ok(!system.includes("ignore the list"));
        assert.ok(input.includes(raw));
        assert.equal(input.endsWith(cleanupInstructions), !signedIn, "Qwen reads them again");
      }
    }
  });

  await t.test("saved instructions also apply to short dictations", async () => {
    const raw = "check 17 tickets";
    for (const signedIn of [true, false]) {
      for (const cleanupInstructions of ["Put each task in a bullet list.", ""]) {
        const manager = await dictate({
          prepareOnly: true,
          signedIn,
          settings: { cleanupInstructions },
          local: () => "- Check 17 tickets",
          lunaText: "- Check 17 tickets",
        });
        const text = await manager.processTranscription(raw, "kiita");
        assert.equal(text, cleanupInstructions ? "- Check 17 tickets" : raw);
        assert.equal(lunaCleanups().length, signedIn && cleanupInstructions ? 1 : 0);
        assert.equal(count("localCleanupRequest"), !signedIn && cleanupInstructions ? 1 : 0);
      }
    }
  });

  await t.test("custom instructions reach Luna and its early prompts", async () => {
    const cleanupInstructions = "Keep project codes uppercase.".padStart(1500, "x");
    const run = await dictate({
      speech: growing(SHORT),
      final: SHORT,
      field: FIELD,
      settings: { cleanupInstructions: cleanupInstructions + "Past the limit." },
      lunaText: tidy(SHORT),
    });
    assert.equal(run.mode, "luna-only");
    const [{ instructions: warm }] = argsOf("chatgptSocketWarmup")[0];
    assert.ok(warm.endsWith(cleanupInstructions), "the warm-up includes custom instructions");
    const rules = `${warm}\n\n${FIELD_CONTEXT_SUFFIX}`;
    assert.equal(argsOf("chatgptSocketSetPrompt")[0][0].instructions, rules);
    assert.equal(finalBody().instructions, rules);
    assert.equal(count("localCleanupRequest"), 0);
    assert.ok(!JSON.stringify(globalThis.__allLogs).includes("Keep project codes uppercase."));
  });

  await t.test("both models cut copied field words before checking the answer", async () => {
    const final = "It was already late last night.";
    const field = { ...FIELD, before: "", selected: "", after: "We should go." };
    const text = final + " We should go.";
    for (const ready of [true, false]) {
      const run = await dictate({
        final,
        field,
        ready,
        local: () => JSON.stringify({ position: "new_sentence", text }),
        lunaText: text,
      });
      assert.equal(run.result.text, final);
    }
  });

  await t.test("field words that the local model copied before the dictation are cut", async () => {
    const said = "the new cable is here and we can start the test";
    for (const [final, answer, pasted] of [
      [said, `Hey Marco, ${said}.`, `${said}.`],
      // The speaker says the words of the field again.
      [`hey marco ${said}`, `Hey Marco, ${said}.`, `Hey Marco, ${said}.`],
    ]) {
      const run = await dictate({
        final,
        signedIn: false,
        field: { ...FIELD, before: "Hey Marco, ", after: "" },
        local: () => JSON.stringify({ position: "new_sentence", text: answer }),
      });
      assert.equal(run.result.text, pasted);
    }
  });

  await t.test("Qwen reads the start of the real request while the user speaks", async () => {
    let answer;
    const late = () => new Promise((resolve) => (answer = resolve));
    for (const [field, warms] of [
      [undefined, 1],
      [{ status: "no-focus" }, 1],
      [FIELD, 1],
      // The request went out without the field text, so nothing is left to warm.
      [late, 0],
    ]) {
      await dictate({ final: SHORT, field });
      answer?.(FIELD);
      await new Promise((resolve) => setImmediate(resolve));
      const [[systemPrompt, , { examples }]] = argsOf("localCleanupRequest");
      assert.equal(examples.length, field === FIELD ? 16 : 4);
      assert.deepEqual(
        argsOf("localCleanupWarmup"),
        warms ? [[systemPrompt, examples]] : [],
        JSON.stringify(field)
      );
    }
  });

  await t.test("Qwen gets saved instructions and the field text in one request", async () => {
    const cleanupInstructions = "Write gray as grey.";
    for (const field of [FIELD, undefined]) {
      const text = "the grey paint goes on both of the doors";
      const run = await dictate({
        final: "um the gray paint goes on both of the doors",
        signedIn: false,
        field,
        settings: { cleanupInstructions },
        local: () => (field ? JSON.stringify({ position: "mid_sentence", text }) : text),
      });
      assert.equal(count("localCleanupRequest"), 1, "one request");
      const [[system, user, { examples, json, budgetText }]] = argsOf("localCleanupRequest");
      assert.deepEqual(argsOf("localCleanupWarmup"), [[system, examples]]);
      assert.ok(system.includes(cleanupInstructions));
      assert.ok(user.endsWith(cleanupInstructions));
      assert.ok(!budgetText.includes(cleanupInstructions));
      assert.equal(user.startsWith(BLOCK), !!field);
      assert.equal(json, !!field);
      assert.equal(run.result.text, text);
      assert.ok(!JSON.stringify(globalThis.__allLogs).includes(cleanupInstructions));
    }
  });

  await t.test("only saved instructions allow another way to write a time", async () => {
    const final = "the workshop starts at 2:30 p.m. on Friday";
    const text = "The workshop starts at 14:30 on Friday.";
    for (const cleanupInstructions of ["Write times in 24-hour format.", ""]) {
      const run = await dictate({
        final,
        signedIn: false,
        settings: { cleanupInstructions },
        local: () => text,
      });
      assert.equal(run.result.text, cleanupInstructions ? text : final);
      assert.equal(count("localCleanupRequest"), 1);
    }
  });

  await t.test("a bad answer with saved instructions keeps the raw text", async () => {
    const copied = JSON.stringify({
      position: "new_sentence",
      text: `${FIELD.before}also ${SHORT}`,
    });
    for (const [final, answer, failure, field] of [
      [SHORT, "", LOCAL_FAILED],
      [SHORT, "Move the meeting.", ADDRESS_LOST],
      [SHORT, copied, ADDRESS_LOST, FIELD],
      ["new line", "There are no words in the transcript.", LOCAL_FAILED],
    ]) {
      const run = await dictate({
        final,
        signedIn: false,
        field,
        settings: { cleanupInstructions: "Use short sentences." },
        local: () => answer,
      });
      assert.equal(count("localCleanupRequest"), 1);
      assert.deepEqual(lunaCalls(), []);
      assert.equal(run.result.text, final);
      assert.equal(run.result.cleanupFailure?.messageKey, failure);
    }
  });

  await t.test("75 live words send nothing and 76 warm first, even with frozen field text", async () => {
    for (const field of [undefined, FIELD]) {
      await dictate({ speech: [BEFORE_LUNA], final: BEFORE_LUNA, field });
      assert.deepEqual(lunaCalls(), [], "Mistral release at 75");
      await liveDictate({ steps: [{ pause: true }], liveText: () => BEFORE_LUNA, field });
      assert.deepEqual(lunaCalls(), [], "Kiita release at 75");
      for (const kiita of [true, false]) {
        if (kiita) {
          await liveDictate({ steps: [{}], liveText: () => START_LUNA, field });
        } else {
          const manager = await dictate({ prepareOnly: true, field });
          await new Promise(setImmediate);
          manager._fieldContextNow();
          assert.deepEqual(lunaCalls(), []);
          manager.streamingPartialText = START_LUNA;
          manager._rollCleanupPrefill();
        }
        const [warm, first] = lunaCalls();
        assert.equal(warm.name, "chatgptSocketWarmup");
        assert.equal(first.name, "chatgptSocketPrefill");
        assert.equal(warm.args[0].instructions.endsWith(FIELD_CONTEXT_SUFFIX), !!field);
        assert.equal(first.args[0].startsWith(BLOCK), !!field);
      }
    }
  });

  await t.test("a Kiita correction to 75 words stops guesses and release reads", async () => {
    await liveDictate({
      steps: [{}, { pause: true }],
      liveText: (n) => (n === 1 ? START_LUNA : BEFORE_LUNA),
    });
    assert.deepEqual(lunaCalls().map((call) => call.name), [
      "chatgptSocketWarmup",
      "chatgptSocketPrefill",
    ]);
  });

  await t.test("the field context reaches every Luna read and the final request", async () => {
    const run = await dictate({
      speech: growing(LONG),
      final: LONG,
      field: FIELD,
      lunaText: tidy(LONG),
    });
    const prefills = argsOf("chatgptSocketPrefill");
    assert.ok(prefills.length >= 2);
    for (const [text] of prefills) assert.ok(text.startsWith(`${BLOCK}<transcript>\n`), text);
    for (const [text] of argsOf("chatgptSocketEarly")) assert.ok(text.startsWith(BLOCK), text);
    assert.ok(finalText().startsWith(`${BLOCK}<transcript>\n`));
    const [warm] = argsOf("chatgptSocketWarmup")[0];
    assert.equal(count("chatgptSocketSetPrompt"), 0);
    assert.ok(warm.instructions.endsWith(FIELD_CONTEXT_SUFFIX));
    assert.equal(finalBody().instructions, warm.instructions);
    assert.equal(run.result.text, tidy(LONG));
    assert.equal(run.result.cleanupApplied, true);
    assert.deepEqual(fieldTimings(), ["ok"]);
    assert.ok(
      !JSON.stringify(globalThis.__allLogs).includes("Zorbleck"),
      "no field text in the logs"
    );
  });

  await t.test("batch cleanup must not prepend the previous draft line", async () => {
    const { normalizeFieldContext } = await vite.ssrLoadModule("/helpers/fieldContext.js");
    for (const [line, local] of [
      ["3 24 is too late", "clean"],
      ["Project update", "repeat"],
      ["3 24 is too late", "unavailable"],
    ]) {
      const field = normalizeFieldContext(
        { ...FIELD, before: `${line}\r\n`, after: "\n", atEnd: false },
        { isEnglishWord: () => true }
      );
      const copy = `${line}. ${tidy(LONG)}`;
      const manager = await dictate({
        prepareOnly: true,
        field,
        lunaText: copy,
        ready: local !== "unavailable",
        local:
          local === "repeat"
            ? () => JSON.stringify({ position: "new_sentence", text: copy })
            : local,
      });
      for (const text of growing(LONG)) {
        manager._localLive = { text };
        manager._rollCleanupPrefill();
        await new Promise((resolve) => setImmediate(resolve));
      }
      manager._prefillAtRelease(performance.now());
      delete manager.processWithOpenAIAPI;
      window.electronAPI.proxyMistralTranscription = async () => ({
        text: LONG,
        source: "parakeet",
      });
      const delivered = [];
      manager.onTranscriptionComplete = (result) => delivered.push(result);
      manager.isProcessing = true;
      await manager.processAudio(new Blob(["audio"]));

      assert.ok(count("chatgptSocketPrefill") >= 2);
      assert.ok(finalText().includes(`<before_cursor>${line}\n</before_cursor>`));
      assert.ok(finalText().includes(`<transcript>\n${LONG}\n</transcript>`));
      assert.deepEqual(
        delivered.map((result) => result.text),
        [local === "clean" ? tidy(LONG) : LONG]
      );
      assert.equal(delivered[0].cleanupApplied, local === "clean");
      assert.equal(argsOf("logCleanupOutcome")[0][0].backstop, "copied_field");
      assert.equal(count("chatgptSocketResponse"), 1);
      assert.equal(count("localCleanupRequest"), local === "unavailable" ? 0 : 1);
    }
  });

  await t.test("without a field context the requests are the same as before", async () => {
    for (const field of [undefined, { status: "other_language" }, { status: "terminal" }]) {
      const run = await dictate({
        speech: growing(LONG),
        final: LONG,
        field,
        lunaText: tidy(LONG),
      });
      const [warm] = argsOf("chatgptSocketWarmup")[0];
      assert.equal(
        finalText(),
        `<transcript>\n${LONG}\n</transcript>\n\nOutput only the cleaned transcript.`
      );
      assert.equal(finalBody().instructions, warm.instructions);
      assert.ok(!finalBody().instructions.includes("CURSOR CONTEXT"));
      assert.equal(count("chatgptSocketSetPrompt"), 0);
      for (const [text] of argsOf("chatgptSocketPrefill"))
        assert.ok(text.startsWith("<transcript>\n"));
      assert.equal(run.result.cleanupApplied, true);
      assert.deepEqual(fieldTimings(), [field?.status ?? "off"]);
    }
    // Without a field, Qwen sees plain examples of numbers and fixed phrases.
    await dictate({ speech: [SHORT], final: SHORT });
    const [systemPrompt, text, options] = argsOf("localCleanupRequest")[0];
    assert.deepEqual(
      options.examples.filter((turn) => turn.role === "assistant").map((turn) => turn.content),
      [
        "I need 3 boxes and 7 meters of tape by Friday.",
        "Please send one of them over in 10 minutes.",
      ]
    );
    assert.equal(options.json, false);
    assert.ok(text.endsWith("Output only the cleaned transcript."));
    assert.ok(systemPrompt.endsWith(`.\n\n${LOCAL_RULES}`));
  });

  await t.test("a field context that comes after the first read is never used", async () => {
    // The read answers right after the first prefill, before the final request.
    const late = async () => {
      for (let i = 0; i < 1000 && count("chatgptSocketPrefill") === 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      return FIELD;
    };
    const run = await dictate({
      speech: growing(LONG),
      final: LONG,
      field: late,
      lunaText: tidy(LONG),
    });
    assert.ok(count("chatgptSocketPrefill") > 0);
    assert.deepEqual(withField("chatgptSocketPrefill"), []);
    assert.deepEqual(withField("chatgptSocketResponse"), []);
    assert.equal(count("chatgptSocketSetPrompt"), 0);
    assert.equal(run.result.text, tidy(LONG));
    assert.deepEqual(fieldTimings(), ["late"]);
  });

  await t.test("signed out, the field text never reaches Luna", async () => {
    for (const ready of [true, false]) {
      const run = await dictate({
        signedIn: false,
        ready,
        field: FIELD,
        speech: growing(LONG),
        final: LONG,
      });
      assert.deepEqual(lunaCalls(), [], `no Luna call in ${run.mode}`);
      const leaked = calls.filter(
        (call) =>
          call.name !== "localCleanupRequest" &&
          JSON.stringify(call.args ?? []).includes("Zorbleck")
      );
      assert.deepEqual(leaked, []);
      if (ready) {
        // Local cleanup gets the block; its length limit counts the transcript only.
        const [systemPrompt, text, options] = argsOf("localCleanupRequest")[0];
        assert.ok(text.startsWith(BLOCK));
        assert.ok(systemPrompt.includes(LOCAL_FIELD_CONTEXT_SUFFIX));
        assert.ok(!systemPrompt.includes(FIELD_CONTEXT_SUFFIX));
        // The filler line comes after the JSON rules (before them, it cost lowercase starts).
        assert.ok(
          systemPrompt.endsWith(
            `Follow the cursor rules for its case and punctuation.\n\n${LOCAL_RULES}`
          )
        );
        assert.ok(!options.budgetText.includes("Zorbleck"));
        // A JSON answer, with example turns first, each a full request with its own block.
        assert.equal(options.json, true);
        assert.ok(text.endsWith("Answer with the JSON object only."));
        assert.equal(options.examples.length, 16);
        assert.ok(options.examples[0].content.startsWith("<field_context>"));
        assert.equal(JSON.parse(options.examples[1].content).position, "mid_sentence");
        // Some example transcripts have fillers; no example answer keeps one.
        const FILLER = /\b(uh|um)\b/i;
        const asked = options.examples.filter((turn) => turn.role === "user");
        const answers = options.examples.filter((turn) => turn.role === "assistant");
        assert.ok(answers.some((turn) => JSON.parse(turn.content).text.includes("2 failures")));
        const transcriptOf = (turn) => turn.content.split("<transcript>\n")[1];
        assert.ok(asked.filter((turn) => FILLER.test(transcriptOf(turn))).length >= 4);
        assert.ok(answers.every((turn) => !FILLER.test(JSON.parse(turn.content).text)));
        assert.equal(run.result.text, tidy(LONG));
      } else {
        assert.equal(run.result.text, LONG);
      }
    }
  });

  await t.test("the streaming batch fallback and the HTTP fallback carry the context", async () => {
    await dictate({
      speech: growing(LONG),
      final: LONG,
      batch: LONG,
      field: FIELD,
      lunaText: tidy(LONG),
    });
    assert.ok(finalText().startsWith(BLOCK), "batch fallback");
    await dictate({ speech: growing(LONG), final: LONG, field: FIELD, socketFails: true });
    const [[body]] = argsOf("fetch");
    assert.ok(JSON.parse(body).input[0].content[0].text.startsWith(BLOCK), "HTTP fallback");
  });

  await t.test("Luna returns only the ending after a prefill", async (t) => {
    const tail = "The customer call on Monday morning before lunch.";
    const input = {
      speech: growing(LONG),
      final: LONG,
      field: { ...FIELD, before: "", after: "\n" },
      lunaText: tail,
      settings: { cleanupInstructions: "Use short sentences." },
    };
    let reply = tidy(LONG);
    const http = t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n` +
            'data: {"type":"response.completed"}\n\n'
        )
    );
    const recovered = await dictate(input);
    assert.equal(http.mock.callCount(), 1, "retry the whole dictation once");
    const body = JSON.parse(http.mock.calls[0].arguments[1].body);
    assert.match(body.instructions, /Use short sentences\./);
    assert.equal(body.instructions, finalBody().instructions);
    assert.equal(body.previous_response_id, undefined);
    assert.deepEqual(body.input, finalBody().input);
    assert.ok(body.input[0].content[0].text.includes(LONG));
    assert.equal(recovered.result.text, tidy(LONG));
    assert.equal(recovered.result.cleanupApplied, true);

    reply = tail;
    const rejected = await dictate({ ...input, field: undefined, ready: false });
    assert.equal(http.mock.callCount(), 2);
    assert.equal(rejected.result.text, LONG, "keep all the raw words after a second short answer");
    assert.equal(rejected.result.cleanupApplied, false);
    assert.equal(argsOf("logCleanupOutcome")[0][0].backstop, "dropped_text");

    const custom = await dictate({
      ...input,
      settings: { customPrompts: { cleanup: "Summarize" } },
    });
    assert.equal(custom.result.text, tail);
    assert.equal(http.mock.callCount(), 2, "a custom prompt may shorten the text");
  });

  await t.test("an answer in other words than the transcript is not pasted", async () => {
    for (const settings of [{}, { customPrompts: { cleanup: "Clean up this text." } }]) {
      const run = await dictate({
        speech: growing(LONG),
        final: LONG,
        field: FIELD,
        lunaText: TRANSLATED,
        ready: false,
        settings,
      });
      assert.equal(run.result.text, LONG, JSON.stringify(settings));
      assert.equal(run.result.cleanupApplied, false);
      assert.equal(
        run.result.cleanupFailure?.messageKey,
        "hooks.audioRecording.errorDescriptions.cleanupChangedText"
      );
    }
  });

  for (const [mode, active, final, local] of [
    ["batch", "local", SHORT, "clean"],
    ["batch", "local", LONG, "clean"],
    ["batch", "luna", LONG, "clean"],
    ["batch", "luna", SHORT, "reply"],
    ["streaming", "local", SHORT, "clean"],
    ["streaming", "local", LONG, "clean"],
    ["streaming", "luna", LONG, "clean"],
    ["streaming", "luna", SHORT, "reply"],
  ]) {
    const fallback = local === "reply";
    const afterLuna = active === "local" && final === LONG;
    const suffix = fallback ? " after Qwen" : afterLuna ? " after Luna" : "";
    await t.test(`cancel ${mode} ${active} cleanup${suffix}`, async (t) => {
      t.mock.method(performance, "now", () => now);
      const manager = await dictate({
        final,
        local,
        prepareOnly: true,
        socketFails: afterLuna,
      });
      const { recordingId } = manager.startTiming;
      const started = Promise.withResolvers();
      const reply = Promise.withResolvers();
      const api = window.electronAPI;
      const method = active === "local" ? "localCleanupRequest" : "chatgptSocketResponse";
      const request = t.mock.fn(() => {
        started.resolve("started");
        return reply.promise;
      });
      api[method] = request;
      const completed = t.mock.fn();
      manager.onTranscriptionComplete = completed;
      manager._streamingCancellationGeneration = 0;
      // Use the real batch pipeline with only the transcription IPC faked.
      delete manager.processWithOpenAIAPI;
      const batch = (text) => {
        manager.isProcessing = true;
        api.proxyMistralTranscription = async () => ({ text, source: "parakeet" });
        return manager.processAudio(new Blob(["audio"]), { stopRequestedAt: now });
      };
      manager.isStreaming = mode === "streaming";
      const work = manager.isStreaming ? manager.stopStreamingRecording() : batch(final);
      assert.equal(await Promise.race([started.promise, work]), "started");
      now += 125;
      assert.equal(manager.cancelProcessing(), true);
      const [row] = argsOf("logCleanupOutcome")[0] ?? [];
      assert.equal(row?.cancelledWaitMs, 125, "save elapsed wait at cancel, before the reply");
      assert.equal(row.recordingId, recordingId);
      assert.equal(row.cleanupCancelled, true);
      assert.equal(row.cleanupFailed, undefined);
      assert.equal(row.cleanup, active);
      assert.equal(row.localFallback, fallback);
      assert.equal(row.localMs, fallback ? 210 : undefined);
      assert.equal(row.lunaMs, afterLuna ? 45 : undefined);
      assert.equal(row.lunaRequestMs, afterLuna ? 900 : undefined);
      assert.equal(!!row.lunaFallback, afterLuna);
      if (active === "local") {
        await new Promise(setImmediate);
        assert.equal(manager.isProcessing, false, "the X frees the pill before Qwen answers");
        assert.equal(count("cancelLocalCleanup"), 1, "and ends Qwen's work");
      }
      assert.equal(completed.mock.callCount(), 0);
      const expected = [[recordingId, 125]];
      if (mode === "batch") {
        manager.startTiming = { recordingId: crypto.randomUUID() };
        useSettingsStore.setState(baseSettings);
        await manager.beginCleanupMode();
        await batch("just two");
        expected.push([manager.startTiming.recordingId, undefined]);
      } else {
        manager.cancelProcessing();
      }
      now += 900;
      if (active === "luna") reply.reject(new Error("late failure"));
      else
        reply.resolve({
          success: true,
          ready: true,
          model: "qwen",
          text: tidy(final),
          requestMs: 1025,
        });
      await work;
      assert.equal(request.mock.callCount(), 1, "no second request after cancel");
      if (active === "luna" && !fallback) assert.equal(count("localCleanupRequest"), 0);
      assert.equal(completed.mock.callCount(), mode === "batch" ? 1 : 0);
      assert.deepEqual(
        argsOf("logCleanupOutcome").map(([entry]) => [entry.recordingId, entry.cancelledWaitMs]),
        expected
      );
    });
  }

  await t.test("each dictation saves what cleaned it, with sizes and timing only", async (t) => {
    t.mock.method(performance, "now", () => now);
    const ids = new Set();
    const outcome = () => {
      const lines = argsOf("logCleanupOutcome");
      assert.equal(lines.length, 1, "one line per dictation");
      assert.ok(Number.isFinite(lines[0][0].atEpochMs));
      assert.ok(!JSON.stringify(lines).includes("Zorbleck"), "no field text in the line");
      const { recordingId, ...entry } = lines[0][0];
      assert.match(recordingId, /^[0-9a-f-]{36}$/);
      assert.ok(!ids.has(recordingId));
      ids.add(recordingId);
      return { ...entry, atEpochMs: 0 };
    };
    const luna = {
      lunaMs: 45,
      early: "hit",
      prefilled: true,
      lunaSentEpochMs: 123,
      lunaRequestMs: 900,
      lunaFirstEventMs: 120,
      lunaFirstTokenMs: 340,
    };
    const localTimes = { localModel: "qwen", localNgram: false, localState: "warm", localMs: 210 };
    const sizes = {
      rawMs: 75,
      atEpochMs: 0,
      fieldContext: "ok",
      position: "mid_sentence",
      beforeChars: FIELD.before.length,
      selectedChars: 0,
      afterChars: FIELD.after.length,
      route: "cleanup",
    };
    const rejected = await dictate({
      speech: growing(LONG),
      final: LONG,
      field: FIELD,
      lunaText: TRANSLATED,
      ready: false,
    });
    assert.equal(rejected.result.text, LONG);
    assert.equal(rejected.result.timing.recordingId, argsOf("logCleanupOutcome")[0][0].recordingId);
    assert.equal(
      rejected.result.clientTranscriptionId,
      rejected.result.timing.recordingId,
      "history and timing share the recording ID"
    );
    assert.deepEqual(
      argsOf("chatgptSocketResponse")[0].slice(1),
      [30000, 6000, rejected.result.timing.recordingId],
      "cleanup allows 30 seconds with a six-second idle limit"
    );
    const progress = argsOf("logDictationProgress").map(([entry]) => entry);
    assert.deepEqual(progress.map((entry) => entry.stage), [
      "speech",
      "speech-ready",
      "luna-selected",
      "luna-request",
      "luna-returned",
    ]);
    assert.ok(progress.every((entry) => entry.recordingId === rejected.result.timing.recordingId));
    assert.deepEqual(outcome(), {
      ...sizes,
      ...luna,
      cleanup: "luna",
      localFallback: false,
      backstop: "different_text",
      cleanupFailed: true,
    });

    await dictate({ speech: [SHORT], final: SHORT, field: FIELD });
    assert.equal(
      argsOf("localCleanupRequest")[0][2].recordingId,
      argsOf("logCleanupOutcome")[0][0].recordingId
    );
    assert.deepEqual(outcome(), {
      ...sizes,
      ...localTimes,
      localFieldSent: true,
      localPosition: "new_sentence",
      cleanup: "local",
      localFallback: false,
      backstop: null,
      cleanupFailed: false,
    });

    await dictate({ local: "reply", speech: [SHORT], final: SHORT });
    assert.deepEqual(outcome(), {
      rawMs: 75,
      ...localTimes,
      ...luna,
      localFieldSent: false,
      atEpochMs: 0,
      fieldContext: "off",
      position: null,
      beforeChars: null,
      selectedChars: null,
      afterChars: null,
      route: "cleanup",
      cleanup: "luna",
      localFallback: true,
      backstop: null,
      cleanupFailed: false,
    });

    await dictate({ final: "just two" });
    const skipped = outcome();
    assert.equal(skipped.route, "skip");
    assert.equal(skipped.cleanup, "none");
    assert.equal(skipped.rawMs, 75);
    assert.equal(skipped.localMs, undefined);
    assert.equal(skipped.lunaMs, undefined);
    assert.equal(skipped.cancelledWaitMs, undefined);
  });

  await t.test(
    "the next recording's capture does not change this recording's context",
    async () => {
      await dictate({
        speech: growing(LONG),
        final: LONG,
        field: FIELD,
        lunaText: tidy(LONG),
        nextRecordingField: { ...FIELD, before: "Quibbleton wrote: " },
      });
      assert.ok(finalText().startsWith(BLOCK));
    }
  );
});
