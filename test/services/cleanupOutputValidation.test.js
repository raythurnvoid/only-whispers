const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const RAW = "um so can you uh send me the report by friday";
const CLEAN = "Can you send me the report by Friday?";
const DUPLICATE = `**Cleaned transcript:**\n${CLEAN}\n\n${CLEAN}`;

test("HTTP fallback respects sign-out and uses refreshed tokens", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-socket-privacy-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  window.electronAPI.chatgptSocketResponse = async () => ({
    success: false,
    error: "Luna cleanup disabled",
  });
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: CLEAN })}\n\n` +
          'data: {"type":"response.completed"}\r\n\r\n'
      )
  );
  await assert.rejects(
    service.processText(RAW, "gpt-6-luna", null, { provider: "openai" }),
    /Luna cleanup disabled/
  );
  assert.equal(fetch.mock.callCount(), 0);

  window.electronAPI.chatgptSocketResponse = async () => {
    window.electronAPI.getChatGPTAccessToken = async () => "";
    return { success: false, error: "ChatGPT socket closed" };
  };
  await assert.rejects(
    service.processText(RAW, "gpt-6-luna", null, { provider: "openai" }),
    /Not signed in with ChatGPT/
  );
  assert.equal(fetch.mock.callCount(), 0, "no HTTP fallback after sign-out");

  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  window.electronAPI.chatgptSocketResponse = async () => {
    window.electronAPI.getChatGPTAccessToken = async () => "refreshed-token";
    return {
      success: false,
      error: "ChatGPT socket response timeout",
      firstEventMs: 120,
      firstTokenMs: 880,
      lastTokenMs: 1020,
      prefilled: true,
      requestMs: 7020,
    };
  };
  const cleanupTiming = {};
  const result = await service.processText(RAW, "gpt-6-luna", null, {
    provider: "openai",
    cleanupTiming,
  });
  assert.equal(result, CLEAN);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1].headers.Authorization, "Bearer refreshed-token");
  assert.equal(cleanupTiming.lunaFirstEventMs, 120);
  assert.equal(cleanupTiming.lunaFirstTokenMs, 880);
  assert.equal(cleanupTiming.lunaLastTokenMs, 1020);
  assert.equal(cleanupTiming.lunaRequestMs, 7020);
  assert.equal(cleanupTiming.prefilled, true);
  assert.equal(cleanupTiming.httpFallback, true);
  assert.ok(cleanupTiming.httpHeadersMs >= 0);
  assert.ok(cleanupTiming.httpFirstTokenMs >= cleanupTiming.httpHeadersMs);
  assert.ok(cleanupTiming.httpMs >= cleanupTiming.httpFirstTokenMs);

  window.electronAPI.chatgptSocketResponse = async () => {
    window.electronAPI.getChatGPTAccessToken = async () => "new-login";
    return { success: false, error: "ChatGPT socket refused (HTTP 401)" };
  };
  assert.equal(await service.processText(RAW, "gpt-6-luna", null, { provider: "openai" }), CLEAN);
  assert.equal(fetch.mock.calls[1].arguments[1].headers.Authorization, "Bearer new-login");

  for (const end of ["", 'data: {"type":"response.incomplete"}\n\n']) {
    fetch.mock.mockImplementation(
      async () =>
        new Response(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: CLEAN })}\n\n` + end
        )
    );
    await assert.rejects(
      service.processText(RAW, "gpt-6-luna", null, { provider: "openai" }),
      /incomplete/,
      "HTTP cannot paste text without a completed response"
    );
  }
});

test("cleanup validates completed provider output using the request's prompt settings", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-cleanup-output-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const setCustomPrompt = (cleanup) => useSettingsStore.setState({ customPrompts: { cleanup } });
  setCustomPrompt("");
  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  window.electronAPI.chatgptSocketResponse = async () => ({ success: true, text: DUPLICATE });
  const process = (config = {}) =>
    service.processText(RAW, "gpt-6-luna", null, {
      provider: "openai",
      ...config,
    });

  await t.test("a complete but duplicated answer fails cleanup", async () => {
    await assert.rejects(process(), { code: "CLEANUP_OUTPUT_INVALID" });
  });

  await t.test("custom and explicit non-cleanup prompts remain unmodified", async () => {
    const socket = t.mock.method(window.electronAPI, "chatgptSocketResponse");
    for (const config of [
      { systemPrompt: "Repeat the text twice" },
      { inferenceScope: "noteFormatting" },
      { requiresAgent: true },
    ]) {
      assert.equal(await process(config), DUPLICATE);
    }
    // Prompt Studio installs its edited prompt temporarily before calling processText.
    setCustomPrompt("Repeat the text twice");
    assert.equal(await process({ inferenceScope: "dictationCleanup" }), DUPLICATE);
    for (const call of socket.mock.calls) {
      assert.deepEqual(call.arguments.slice(1), [15000, undefined, undefined]);
    }
    setCustomPrompt("");
    await assert.rejects(process({ inferenceScope: "dictationCleanup" }), {
      code: "CLEANUP_OUTPUT_INVALID",
    });
  });

  await t.test(
    "settings changes during inference do not change validation eligibility",
    async () => {
      for (const customAtStart of ["", "Repeat the text twice"]) {
        setCustomPrompt(customAtStart);
        window.electronAPI.chatgptSocketResponse = async () => {
          setCustomPrompt(customAtStart ? "" : "Repeat the text twice");
          return { success: true, text: DUPLICATE };
        };
        if (customAtStart) assert.equal(await process(), DUPLICATE);
        else await assert.rejects(process(), { code: "CLEANUP_OUTPUT_INVALID" });
      }
    }
  );

  await t.test("history retry keeps the raw row on rejected cleanup, flags partials", async () => {
    setCustomPrompt("");
    useSettingsStore.setState({
      cleanupMode: "providers",
      cleanupProvider: "openai",
      cleanupModel: "gpt-6-luna",
    });
    const history = [{ id: 123, desktop_rev: 7, text: RAW, raw_text: RAW }];
    const socket = t.mock.method(window.electronAPI, "chatgptSocketResponse");
    let reply = DUPLICATE;
    const provider = t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: reply })}\n\n` +
            'data: {"type":"response.completed"}\n\n'
        )
    );
    window.electronAPI.updateTranscriptionText = async () =>
      assert.fail("rejected cleanup must not overwrite the row");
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
    // Execute the real callback without mounting the whole application shell.
    const code = ts.transpileModule(`const retry = ${callback};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const settingsModule = await vite.ssrLoadModule("/stores/settingsStore.ts");
    // The retry callback closes over this module-scope import (not a dynamic
    // `import()`), so it must be supplied as a global rather than via `require`.
    const { providerErrorToastProps } = await vite.ssrLoadModule("/utils/describeProviderError.ts");
    const { cleanSavedText } = await vite.ssrLoadModule("/utils/cleanSavedText.ts");
    const toasts = [];
    const retry = vm.runInNewContext(`${code}\nretry`, {
      window,
      getSettings: settingsModule.getSettings,
      history,
      setRetryingIds: () => {},
      updateInStore: (value) => {
        history[0] = value;
      },
      toast: (value) => toasts.push(value),
      t: (key) => key,
      providerErrorToastProps,
    });
    // Main asks the pill to clean up before returning the new row.
    const retryRow = async (raw, options, warning) => {
      const { id, desktop_rev: rev } = history[0];
      const call = t.mock.fn(async (id, { rev }) => {
        let failure;
        const text = await cleanSavedText(raw, (error) => (failure = error), "test-retry");
        return {
          success: true,
          transcription: { id, desktop_rev: rev + 1, text, raw_text: raw },
          cleanupFailed: !!failure,
          cleanupMessageKey: failure?.messageKey,
          warning,
        };
      });
      window.electronAPI.retryTranscription = call;
      await retry(id, options);
      assert.equal(call.mock.callCount(), 1);
      const [sentId, settings] = call.mock.calls[0].arguments;
      assert.equal(sentId, id);
      assert.equal(settings.rev, rev);
      assert.strictEqual(history[0], (await call.mock.calls[0].result).transcription);
    };
    await retryRow(RAW);
    assert.equal(history[0].text, RAW);
    assert.equal(history[0].raw_text, RAW);
    assert.ok(
      toasts.some(
        (toast) => toast.description === "hooks.audioRecording.errorDescriptions.cleanupDuplicated"
      ),
      JSON.stringify(toasts)
    );

    // A clean retry confirms without a description.
    toasts.length = 0;
    reply = CLEAN;
    await retryRow(RAW);
    assert.equal(history[0].text, CLEAN);
    assert.equal(history[0].raw_text, RAW);
    // Toasts are built in the vm's realm; copy them so deepEqual compares values.
    const shown = () => toasts.map((toast) => ({ ...toast }));
    assert.deepEqual(shown(), [{ title: "controlPanel.history.retrySuccess" }]);

    provider.mock.resetCalls();
    for (const text of ["Hello!", "Please send me the report."]) {
      await retryRow(text);
      assert.equal(history[0].text, text);
      assert.equal(provider.mock.callCount(), 0, "short retries must skip Luna");
      assert.equal(socket.mock.callCount(), 0, "short retries must skip the socket");
    }

    // A partial result must say so, as dictation does, while still confirming the
    // retry or recovery the user asked for.
    for (const [options, title] of [
      [undefined, "controlPanel.history.retrySuccess"],
      [{ isRecover: true }, "controlPanel.history.discarded.recovered"],
    ]) {
      toasts.length = 0;
      if (options?.isRecover) history[0] = { ...history[0], status: "discarded" };
      await retryRow(RAW, options, "truncated");
      assert.deepEqual(
        shown(),
        [{ title, description: "hooks.audioRecording.partialTranscription.description" }],
        JSON.stringify(options)
      );
    }
  });
});
