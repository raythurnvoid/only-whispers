const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const RAW = "um so can you uh send me the report by friday";
const CLEAN = "Can you send me the report by Friday?";
const lunaAnswer = () =>
  new Response(
    `data: ${JSON.stringify({ type: "response.output_text.delta", delta: CLEAN })}\n\n` +
      'data: {"type":"response.completed"}\n\n'
  );

// The hook in a page that is signed in, with a fake Luna and a fake Qwen.
test("the pill window cleans up phone dictations", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  let clean, cancel;
  const cleaned = [];
  const warnings = [];
  const api = {
    log: async (entry) => entry.level === "warn" && warnings.push(entry.meta),
    onPhoneTextToClean: (callback) => {
      clean = callback;
      return () => (clean = null);
    },
    onPhoneTextCancelled: (callback) => {
      cancel = callback;
      return () => (cancel = null);
    },
    phoneTextCleaned: (...args) => cleaned.push(args),
    chatgptStatus: async () => ({ signedIn: true }),
    getChatGPTAccessToken: async () => "plan-token",
    chatgptSocketResponse: t.mock.fn(async () => ({ success: true, text: CLEAN })),
  };
  installBrowserGlobals(t, { window: { electronAPI: api, dispatchEvent() {} } });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-phone-cleanup-" });
  const { usePhoneCleanup } = await vite.ssrLoadModule("/hooks/usePhoneCleanup.ts");
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  const Page = () => usePhoneCleanup() ?? null;
  await React.act(async () => root.render(React.createElement(Page)));

  await t.test("Luna gets it over HTTP, never on the sockets of a dictation", async () => {
    api.localCleanupReady = async () => false;
    const fetch = t.mock.method(globalThis, "fetch", async () => lunaAnswer());
    await clean("a", RAW);
    assert.deepEqual(cleaned.splice(0), [["a", CLEAN, false, undefined]]);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(api.chatgptSocketResponse.mock.callCount(), 0);
  });

  await t.test("Qwen gets the ID, so the main process can stop only this request", async () => {
    api.localCleanupReady = async () => true;
    api.localCleanupRequest = t.mock.fn(async () => ({ success: true, ready: true, text: CLEAN }));
    await clean("b", RAW);
    assert.deepEqual(cleaned.splice(0), [["b", CLEAN, false, undefined]]);
    assert.equal(api.localCleanupRequest.mock.calls[0].arguments[2].phoneTextId, "b");
  });

  await t.test("a crashed Qwen means Luna once, one that takes too long the raw text", async () => {
    const fetch = t.mock.method(globalThis, "fetch", async () => lunaAnswer());
    api.localCleanupRequest = async () => ({ success: false, error: "fetch failed" });
    await clean("crash", RAW);
    assert.equal(fetch.mock.callCount(), 1);
    assert.deepEqual(cleaned.splice(0), [["crash", CLEAN, false, undefined]]);
    api.localCleanupRequest = async () => ({ success: false, timedOut: true });
    await clean("late", RAW);
    assert.equal(fetch.mock.callCount(), 1, "Luna is not asked because of time");
    const failed = "hooks.audioRecording.errorDescriptions.localCleanupFailed";
    assert.deepEqual(cleaned.splice(0), [["late", RAW, true, failed]]);
    warnings.length = 0;
  });

  await t.test("a cancel stops the Luna request", async () => {
    api.localCleanupReady = async () => false;
    const asked = Promise.withResolvers();
    t.mock.method(globalThis, "fetch", (_url, { signal }) => {
      asked.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    });
    const work = clean("c", RAW);
    const signal = await asked.promise;
    cancel("other");
    assert.equal(signal.aborted, false);
    cancel("c");
    assert.equal(signal.aborted, true);
    await work;
    cleaned.length = 0;
    assert.deepEqual(warnings, [], "a cancel is not a failure");
  });

  await t.test("after a failure the text comes back without cleanup", async () => {
    t.mock.method(globalThis, "fetch", async () => new Response("no", { status: 500 }));
    await clean("d", RAW);
    assert.deepEqual(cleaned.splice(0), [["d", RAW, true, undefined]]);
    assert.equal(warnings.at(-1)?.error, "cleanup_failed", "the log gets only a safe code");
  });

  await t.test("a desktop Retry can explain a failed local cleanup", async () => {
    api.chatgptStatus = async () => ({ signedIn: false });
    api.localCleanupReady = async () => true;
    api.localCleanupRequest = async () => ({ success: false, error: "Private provider detail" });
    await clean("e", RAW);
    assert.equal(cleaned[0][3], "hooks.audioRecording.errorDescriptions.localCleanupFailed");
    assert.deepEqual(cleaned[0].slice(0, 3), ["e", RAW, true]);
    assert.equal(warnings.at(-1)?.error, "cleanup_failed");
  });

  await React.act(async () => root.unmount());
  root = null;
  assert.equal(clean, null);
  assert.equal(cancel, null);
});
