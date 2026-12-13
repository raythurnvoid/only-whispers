const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Made-up dictations: 30 words (local) and 52 words (Luna).
const SHORT =
  "um so I think we should move the team meeting to thursday afternoon because most of the people are out on friday and we still need to review the budget";
const LONG = `${SHORT} after that we can plan the next release together and write the notes for the customer call on monday morning before lunch`;
const firstWords = (text, count) => text.split(" ").slice(0, count).join(" ");
const LONG_49 = firstWords(LONG, 49);
// A good local answer: the same words, with a capital and a period.
const tidy = (text) => `${text[0].toUpperCase()}${text.slice(1)}.`;
const LUNA_TEXT = "Luna cleaned this dictation.";
const LOCAL_FAILED = "hooks.audioRecording.errorDescriptions.localCleanupFailed";
const NOT_READY = "hooks.audioRecording.errorDescriptions.localCleanupNotReady";

test("local cleanup routing", async (t) => {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-audio-local-cleanup-",
    mockModules: {
      // Info lines are kept, so a test can read the cleanup timing log.
      "/utils/logger":
        "export default { debug() {}, info(...args) { globalThis.__infoLogs?.push(args); }, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  t.after(() => delete globalThis.__infoLogs);
  const timingLogs = () =>
    globalThis.__infoLogs.filter(([message]) => message === "Luna cleanup timing");
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const baseSettings = {
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupProvider: "openai",
    cleanupModel: "gpt-6-luna",
    useDictationAgent: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
  };
  // Any Luna request over HTTP is recorded and fails.
  let calls = [];
  t.mock.method(globalThis, "fetch", async () => {
    calls.push({ name: "fetch" });
    throw new Error("no network in tests");
  });

  // Every electronAPI call is recorded in order. An unknown ChatGPT call is
  // recorded too, so no Luna call can hide.
  const installApi = ({ ready, signedIn, local }) => {
    calls = [];
    globalThis.__infoLogs = [];
    const record =
      (name, fn) =>
      async (...args) => {
        calls.push({ name, args });
        return fn(...args);
      };
    const api = {
      localCleanupReady: record("localCleanupReady", () => ready),
      cancelCleanupReads: record("cancelCleanupReads", () => {}),
      chatgptStatus: record("chatgptStatus", () => ({ signedIn })),
      getChatGPTAccessToken: record("getChatGPTAccessToken", () => "plan-token"),
      localCleanupWarmup: record("localCleanupWarmup", () => {}),
      chatgptSocketPrefill: record("chatgptSocketPrefill", () => ({ success: true })),
      chatgptSocketEarly: record("chatgptSocketEarly", () => ({ success: true })),
      chatgptSocketResponse: record("chatgptSocketResponse", () => ({
        success: true,
        text: LUNA_TEXT,
        prefilled: true,
        prefillSends: 7,
        early: false,
        prefillWaitMs: 12,
        firstTokenMs: 340,
      })),
      localCleanupRequest: async (systemPrompt, text) => {
        calls.push({ name: "localCleanupRequest", args: [systemPrompt, text] });
        // A real request takes time, so a Luna request at the same time would show.
        await new Promise((resolve) => setTimeout(resolve, 20));
        calls.push({ name: "localCleanupSettled" });
        if (local === "fail") return { success: false, error: "Local cleanup is not ready." };
        if (local === "reply") return { success: true, text: "Sure, I can help you with that." };
        const transcript = text.match(/<transcript>\n?([\s\S]*?)\n?<\/transcript>/)?.[1] ?? text;
        // "spaces": a Markdown line break (spaces before the newline).
        if (local === "spaces")
          return { success: true, text: tidy(transcript.trim()).replace("\n", "  \n") };
        return { success: true, text: tidy(transcript.trim()) };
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
  // The socket warm-up sends no text, so it is not a Luna call.
  const lunaCalls = () =>
    calls.filter(
      (call) =>
        call.name === "fetch" ||
        (/chatgpt/i.test(call.name) &&
          call.name !== "chatgptStatus" &&
          call.name !== "chatgptSocketWarmup")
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
    only = false,
    local = "clean",
    speech = [],
    final,
    batch = null,
    // Live text that arrives after release, while a mic swap settles.
    lateText = null,
    // The next recording resets the shared route while this one awaits.
    resetRoute = false,
    // "Never use Luna" as the user sets it while speaking.
    onlyLater = only,
  }) => {
    useSettingsStore.setState({ ...baseSettings, localCleanupOnly: only });
    installApi({ ready, signedIn, local });
    let result;
    let showedCleanup = false;
    // The cleanup model the pill names, in order.
    const providers = [];
    const manager = Object.assign(Object.create(AudioManager.prototype), {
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
    manager.isReasoningAvailable = async () => true;
    const mode = await manager.beginCleanupMode();
    useSettingsStore.setState({ localCleanupOnly: onlyLater });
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
    [10, 20, 30, 40, 49, 52]
      .map((n) => firstWords(text, n))
      .filter((s, i, all) => s !== all[i - 1]);

  await t.test("(a) short dictations clean up locally; Luna only reads ahead", async () => {
    for (const signedIn of [true, false]) {
      const run = await dictate({ signedIn, speech: growing(SHORT), final: SHORT });
      assert.equal(run.mode, signedIn ? "local-and-luna" : "local-only");
      assert.deepEqual(lunaCleanups(), [], `no Luna cleanup in ${run.mode}`);
      if (signedIn) {
        // The route is open while the user speaks, so Luna may still clean.
        assert.ok(
          count("chatgptSocketPrefill") >= 2,
          "local-and-luna prefills Luna while speaking"
        );
        assert.ok(count("chatgptSocketEarly") >= 1, "local-and-luna sends cleanup guesses");
      } else {
        assert.deepEqual(lunaCalls(), [], "no Luna call in local-only");
      }
      assert.equal(count("localCleanupRequest"), 1, `one local request in ${run.mode}`);
      assert.equal(run.result.text, tidy(SHORT));
      assert.equal(run.result.cleanupFailure, undefined);
    }
  });

  await t.test("(b) live text past 49 words before release goes to Luna", async () => {
    const run = await dictate({ speech: growing(LONG), final: LONG });
    assert.deepEqual(run.routes, [null, null, null, null, null, "luna"]);
    const prefills = calls.filter((call) => call.name === "chatgptSocketPrefill");
    assert.ok(prefills.length >= 1, "the rolling prefill runs while the user speaks");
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
      liveDecodes: 0,
      rollingPrefills: prefills.filter((call) => call.args[1]?.rolling).length,
      // All but the last of the 52 words.
      releasePrefillWords: 51,
      prefillSends: 7,
      prefilled: true,
      early: false,
      prefillWaitMs: 12,
      firstTokenMs: 340,
    });
    assert.ok(fields.rollingPrefills >= 1);
    assert.equal(timing[2], "reasoning");

    const below = await dictate({ speech: growing(LONG_49), final: LONG_49 });
    assert.ok(below.routes.every((route) => route === null));
    assert.deepEqual(lunaCleanups(), [], "49 words are not cleaned on Luna");
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(below.result.text, tidy(LONG_49));

    // Text that arrives after release (during a mic swap) no longer fixes the route.
    const late = await dictate({ speech: growing(LONG_49), final: LONG_49, lateText: LONG });
    assert.deepEqual(lunaCleanups(), [], "live text after release keeps the local route");
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(late.result.text, tidy(LONG_49));
  });

  await t.test("(l) Luna reads ahead only while it may still clean", async () => {
    useSettingsStore.setState({ ...baseSettings, localCleanupOnly: false });
    for (const [mode, route, reads] of [
      ["local-and-luna", null, true],
      ["local-and-luna", "luna", true],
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
    only = false,
    steps = [],
    liveText,
    keepTimer = false,
    beforeRelease = async () => {},
  }) => {
    useSettingsStore.setState({ ...baseSettings, localCleanupOnly: only });
    installApi({ ready: true, signedIn, local: "clean" });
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
      shouldShowPreviewCleanupState: () => false,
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
    const texts = [firstWords(LONG, 12), firstWords(LONG, 30), LONG];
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
        // All but the last of the 52 words.
        releasePrefillWords: 51,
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
        liveText: (n) => (n === 1 ? null : firstWords(LONG, 30)),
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

      for (const options of [{ signedIn: false }, { only: true }]) {
        const run = await liveDictate({
          ...options,
          steps: [{}, { pause: true }],
          liveText: () => LONG,
        });
        assert.equal(run.mode, "local-only", JSON.stringify(options));
        assert.equal(count("transcribeLiveText"), 0, "no live decode when Luna can't clean");
        assert.deepEqual(lunaCalls(), [], "no Luna call in local-only");
      }
    }
  );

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

  await t.test("closed words have priority and a retraction keeps the 50-word route", async () => {
    const final = firstWords(LONG, 20) + ".";
    const drafts = [firstWords(LONG, 18), LONG, LONG_49];
    const run = await liveDictate({
      steps: [{}, {}, {}],
      liveText: (n) => ({
        text: n === 2 ? final + LONG.slice(final.length - 1) : drafts[n - 1],
        finished: n === 2 ? final.length : 0,
        samples: n * 16000,
      }),
    });
    const reads = named("chatgptSocketPrefill");
    assert.ok(reads[1].args[0].endsWith(final), "closed text keeps punctuation");
    assert.equal(reads[1].args[1].closed, true);
    assert.ok(
      reads.at(-1).args[0].endsWith(firstWords(LONG, 48) + " "),
      "latest without partial word"
    );
    assert.equal(run.manager.cleanupRoute, "luna", "route stays on Luna");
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

  await t.test("(q) turning on Never use Luna while speaking stops the read-ahead", async () => {
    await dictate({ speech: [SHORT], final: SHORT, onlyLater: true });
    assert.deepEqual(lunaCalls(), [], "no prefill or guess after the switch");
  });

  await t.test("(c) a final text past 49 words goes to Luna", async () => {
    const run = await dictate({ speech: growing(LONG_49), final: LONG });
    assert.ok(run.routes.every((route) => route === null));
    assert.ok(count("chatgptSocketPrefill") >= 1, "Luna read ahead while the route was open");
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

    const setting = await dictate({ only: true, local: "fail", speech: [SHORT], final: SHORT });
    assert.equal(setting.mode, "local-only", "localCleanupOnly while signed in");
    assert.deepEqual(lunaCalls(), []);
    assert.equal(setting.result.text, SHORT);
    assert.equal(setting.result.cleanupFailure?.messageKey, LOCAL_FAILED);
  });

  await t.test("(f) a rejected local answer is never pasted", async () => {
    const both = await dictate({ local: "reply", speech: [SHORT], final: SHORT });
    assert.equal(count("chatgptSocketResponse"), 1, "a rejected answer goes to Luna once");
    assert.ok(indexOf("chatgptSocketResponse") > indexOf("localCleanupSettled"));
    assert.equal(both.result.text, LUNA_TEXT);

    const localOnly = await dictate({ only: true, local: "reply", speech: [SHORT], final: SHORT });
    assert.deepEqual(lunaCalls(), []);
    assert.equal(localOnly.result.text, SHORT);
    assert.equal(localOnly.result.cleanupFailure?.messageKey, LOCAL_FAILED);
    assert.match(localOnly.result.cleanupFailure.message, /rejected/);
  });

  await t.test("(g) local cleanup only, runner not ready: raw text, no model", async () => {
    const run = await dictate({ only: true, ready: false, speech: growing(LONG), final: LONG });
    assert.equal(run.mode, "none", "no runner means no cleanup");
    assert.deepEqual(lunaCalls(), []);
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(run.result.text, LONG);
    assert.equal(run.showedCleanup, false);
    assert.equal(run.result.cleanupFailure?.messageKey, NOT_READY, "a toast says why");
    assert.equal(run.manager.pendingCleanupFailure, null, "the hint is used once");

    // The hint follows the setting from the start, as the route does.
    const changed = await dictate({
      only: true,
      onlyLater: false,
      ready: false,
      speech: [SHORT],
      final: SHORT,
    });
    assert.equal(changed.result.text, SHORT);
    assert.equal(
      changed.result.cleanupFailure?.messageKey,
      NOT_READY,
      "turning Never use Luna off while speaking keeps the hint"
    );

    // The batch fallback still ends in one result with one hint.
    const batch = await dictate({
      only: true,
      ready: false,
      speech: [SHORT],
      final: SHORT,
      batch: SHORT,
    });
    assert.equal(batch.result.text, SHORT);
    assert.equal(batch.result.cleanupFailure?.messageKey, NOT_READY);
    assert.equal(batch.manager.pendingCleanupFailure, null);

    // One to five words are never cleaned, so there is nothing to explain.
    const short = await dictate({ only: true, ready: false, speech: ["Hello!"], final: "Hello!" });
    assert.equal(short.result.cleanupFailure, undefined);

    // Without "Never use Luna" a missing runner sends the text to Luna, with no hint.
    const luna = await dictate({ ready: false, speech: [SHORT], final: SHORT });
    assert.equal(luna.mode, "luna-only");
    assert.equal(luna.result.cleanupFailure, undefined);
  });

  await t.test("(h) the batch fallback keeps the route fixed before release", async () => {
    const run = await dictate({ speech: growing(LONG), final: LONG, batch: SHORT });
    assert.equal(run.routes.at(-1), "luna");
    assert.equal(count("localCleanupRequest"), 0, "a short batch text keeps the Luna route");
    assert.equal(count("chatgptSocketResponse"), 1);
    assert.equal(run.result.text, LUNA_TEXT);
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

  await t.test("(j) one to five words are not cleaned locally either", async () => {
    for (const signedIn of [true, false]) {
      for (const raw of ["Hello!", "Yes, I'm ready.", "Please send me the report."]) {
        const run = await dictate({ signedIn, speech: [raw], final: raw });
        assert.equal(count("localCleanupRequest"), 0, raw);
        assert.deepEqual(lunaCalls(), [], raw);
        assert.equal(run.result.text, raw);
        assert.equal(run.showedCleanup, false);
      }
    }
  });

  await t.test("Never use Luna blocks a final and local failure fallback", async () => {
    for (const final of [LONG, SHORT]) {
      await dictate({ speech: [SHORT], final, onlyLater: true, local: "fail" });
      assert.equal(count("chatgptSocketResponse"), 0, "no final after Never use Luna");
      assert.equal(count("getChatGPTAccessToken"), 0, "no token after Never use Luna");
      assert.equal(count("fetch"), 0);
    }
  });

  await t.test("the start warms only the models the mode may use", async () => {
    for (const [options, warms] of [
      [{}, ["chatgptSocketWarmup", "localCleanupWarmup"]],
      [{ only: true }, ["localCleanupWarmup"]],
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
    assert.equal(label(local.providers[0]), "Qwen 3.5");
    assert.equal(pill(local.providers[0]).provider, "qwen", "Qwen has its own icon");

    const fallback = await dictate({ local: "fail", speech: [SHORT], final: SHORT });
    assert.deepEqual(
      fallback.providers,
      ["local", "openai"],
      "the pill moves to Luna on a fallback"
    );
    assert.equal(label(fallback.providers[1]), "GPT-6 Luna");
  });

  await t.test("(k) history retry and upload follow the same routes", async () => {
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
    let callback;
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(parsed) === "retryTranscription") {
        callback = node.initializer.arguments[0].getText(parsed);
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
    assert.ok(callback, "the history retry callback must be present");
    const code = ts.transpileModule(`const retry = ${callback};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const settingsModule = await vite.ssrLoadModule("/stores/settingsStore.ts");
    const cleanupRoute = await vite.ssrLoadModule("/utils/cleanupRoute.ts");
    const { providerErrorToastProps } = await vite.ssrLoadModule("/utils/describeProviderError.ts");
    const toasts = [];
    let saved;
    const retry = vm.runInNewContext(`${code}\nretry`, {
      require: (id) => {
        if (id === "../services/ReasoningService") return { __esModule: true, default: service };
        if (id === "../stores/settingsStore") return settingsModule;
        throw new Error(`Unexpected history retry import: ${id}`);
      },
      window,
      getSettings: settingsModule.getSettings,
      shouldSkipDictationCleanup: (await vite.ssrLoadModule("/utils/cleanupOutput.ts"))
        .shouldSkipDictationCleanup,
      resolveCleanupMode: cleanupRoute.resolveCleanupMode,
      cleanupRouteFor: cleanupRoute.cleanupRouteFor,
      LOCAL_CLEANUP_MODEL: cleanupRoute.LOCAL_CLEANUP_MODEL,
      useCleanupModel: true,
      getAgentName: () => "only-whispers",
      hasTextContent: (text) => typeof text === "string" && text.trim().length > 0,
      applyChineseScript: async (text) => text,
      resolveChineseScriptTarget: () => null,
      updateInStore: () => {},
      toast: (value) => toasts.push({ ...value }),
      t: (key) => key,
      providerErrorToastProps,
    });
    const retryRow = async (text, options) => {
      useSettingsStore.setState({ ...baseSettings, localCleanupOnly: !!options.only });
      installApi(options);
      saved = undefined;
      toasts.length = 0;
      window.electronAPI.retryTranscription = async () => ({
        success: true,
        transcription: { id: 7, text },
      });
      window.electronAPI.updateTranscriptionText = async (_id, cleaned) => {
        saved = cleaned;
        return { success: true, transcription: { id: 7, text: cleaned } };
      };
      await retry(7);
    };

    await retryRow(SHORT, { ready: true, signedIn: true, local: "clean" });
    assert.deepEqual(lunaCalls(), [], "a short retry in local-and-luna stays local");
    assert.equal(count("localCleanupRequest"), 1);
    assert.equal(saved, tidy(SHORT));

    await retryRow(LONG, { ready: true, signedIn: true, local: "clean" });
    assert.equal(count("localCleanupRequest"), 0, "a long retry goes to Luna");
    assert.equal(count("chatgptSocketResponse"), 1);
    assert.equal(saved, LUNA_TEXT);

    await retryRow(SHORT, { ready: true, signedIn: true, local: "fail" });
    assert.equal(count("chatgptSocketResponse"), 1, "a failed local retry goes to Luna once");
    assert.ok(indexOf("chatgptSocketResponse") > indexOf("localCleanupSettled"));
    assert.equal(saved, LUNA_TEXT);

    for (const options of [
      { ready: true, signedIn: false, local: "fail" },
      { ready: true, signedIn: true, local: "reply", only: true },
    ]) {
      await retryRow(SHORT, options);
      assert.deepEqual(lunaCalls(), [], JSON.stringify(options));
      assert.equal(saved, undefined, "the raw row stays");
      assert.ok(
        toasts.some((toast) => toast.description === LOCAL_FAILED),
        JSON.stringify(toasts)
      );
    }

    await retryRow(LONG, { ready: false, signedIn: true, local: "clean", only: true });
    assert.deepEqual(lunaCalls(), [], "local cleanup only with no runner sends nothing");
    assert.equal(count("localCleanupRequest"), 0);
    assert.equal(saved, undefined);
    assert.ok(
      toasts.some((toast) => toast.description === NOT_READY),
      "a retry with no runner says why"
    );

    await retryRow("Please send me the report.", { ready: true, signedIn: true, local: "clean" });
    assert.equal(count("localCleanupRequest"), 0, "short retries skip local cleanup too");
  });
});
