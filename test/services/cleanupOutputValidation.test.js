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

test("Luna gets the spelling hint only for matching dictation with the switch on", async (t) => {
  const { window, storage } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-spelling-hint-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const settings = useSettingsStore.getState();
  const spoken = "Switch the Claude provider in tree code and resume the conversation.";
  let instructions;
  let hint;
  window.electronAPI.getChatGPTAccessToken = async () => "plan-token";
  window.electronAPI.chatgptSocketResponse = async (body, _timeout, suffix) => {
    instructions = body.instructions;
    hint = suffix;
    return { success: true, text: "Cleaned text." };
  };
  const cleanup = (text, config = {}) =>
    service.processText(text, "gpt-6-luna", null, { provider: "openai", ...config });

  await cleanup(spoken);
  assert.equal(hint, "", "the hint is off by default");
  settings.setT3CodeSpellingHint(true);
  assert.equal(storage.getItem("t3CodeSpellingHint"), "true");
  await cleanup(spoken);
  assert.match(hint, /may mean "T3 Code"/);
  assert.doesNotMatch(instructions, /Possible sound-alike/);
  const respond = window.electronAPI.chatgptSocketResponse;
  window.electronAPI.chatgptSocketResponse = async () => ({ success: false });
  const fetch = t.mock.method(globalThis, "fetch", async (_url, request) => {
    assert.match(JSON.parse(request.body).instructions, /may mean "T3 Code"/);
    return new Response('data: {"type":"response.output_text.delta","delta":"Cleaned text."}\n\n');
  });
  assert.equal(await cleanup(spoken), "Cleaned text.");
  assert.equal(fetch.mock.callCount(), 1);
  window.electronAPI.chatgptSocketResponse = async () => ({
    success: false,
    error: "Luna cleanup disabled",
  });
  await assert.rejects(cleanup(spoken), /Luna cleanup disabled/);
  assert.equal(fetch.mock.callCount(), 1, "a privacy rejection must not fall through to HTTP");
  fetch.mock.restore();
  window.electronAPI.chatgptSocketResponse = respond;
  for (const [text, config] of [
    ["Change the Claude provider in VS Code.", {}],
    ["The tree code in this catalog identifies the species.", {}],
    ["Check the model in tree code tomorrow.", {}],
    [spoken, { inferenceScope: "noteFormatting" }],
    [spoken, { systemPrompt: "Keep it exact." }],
  ]) {
    await cleanup(text, config);
    assert.equal(hint, "");
  }
  useSettingsStore.setState({ customPrompts: { cleanup: "Keep it exact." } });
  await cleanup(spoken);
  assert.equal(hint, "");
  useSettingsStore.setState({ customPrompts: { cleanup: "" } });
  settings.setT3CodeSpellingHint(false);
  await cleanup(spoken);
  assert.equal(hint, "");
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
    window.electronAPI.chatgptSocketResponse = async () => ({ success: true, text: DUPLICATE });
    const row = { id: 123, text: RAW, raw_text: RAW };
    window.electronAPI.retryTranscription = async () => ({ success: true, transcription: row });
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
    const cleanupRoute = await vite.ssrLoadModule("/utils/cleanupRoute.ts");
    const toasts = [];
    let displayedRow;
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
      updateInStore: (value) => {
        displayedRow = value;
      },
      toast: (value) => toasts.push(value),
      t: (key) => key,
      providerErrorToastProps,
    });
    await retry(row.id);
    assert.strictEqual(displayedRow, row);
    assert.ok(
      toasts.some(
        (toast) => toast.description === "hooks.audioRecording.errorDescriptions.cleanupDuplicated"
      ),
      JSON.stringify(toasts)
    );

    // A clean retry confirms without a description.
    toasts.length = 0;
    window.electronAPI.chatgptSocketResponse = async () => ({ success: true, text: RAW });
    await retry(row.id);
    // Toasts are built in the vm's realm; copy them so deepEqual compares values.
    const shown = () => toasts.map((toast) => ({ ...toast }));
    assert.deepEqual(shown(), [{ title: "controlPanel.history.retrySuccess" }]);

    const provider = t.mock.method(window.electronAPI, "chatgptSocketResponse");
    for (const text of ["Hello!", "Please send me the report."]) {
      const shortRow = { ...row, text, raw_text: text };
      window.electronAPI.retryTranscription = async () => ({
        success: true,
        transcription: shortRow,
      });
      await retry(row.id);
      assert.strictEqual(displayedRow, shortRow);
      assert.equal(provider.mock.callCount(), 0, "short retries must skip Luna");
    }

    // A partial result must say so, as dictation does, while still confirming the
    // retry or recovery the user asked for.
    window.electronAPI.retryTranscription = async () => ({
      success: true,
      transcription: row,
      warning: "truncated",
    });
    for (const [options, title] of [
      [undefined, "controlPanel.history.retrySuccess"],
      [{ isRecover: true }, "controlPanel.history.discarded.recovered"],
    ]) {
      toasts.length = 0;
      await retry(row.id, options);
      assert.deepEqual(
        shown(),
        [{ title, description: "hooks.audioRecording.partialTranscription.description" }],
        JSON.stringify(options)
      );
    }
  });
});
