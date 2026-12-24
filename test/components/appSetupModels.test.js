const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("setup starts with Speech and one of the two Cleanup models", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let speech;
  let cleanup;
  let signedIn;
  const download = t.mock.fn(async () => {
    throw new Error("offline");
  });
  const downloadQwen = t.mock.fn(async () => cleanup);
  // Other main-process calls answer nothing. Listeners return an unsubscribe.
  const known = {
    getLocalModelStatus: async () => speech,
    getLocalCleanupStatus: async () => cleanup,
    downloadLocalModel: download,
    downloadLocalCleanup: downloadQwen,
    chatgptStatus: async () => ({ signedIn, email: signedIn ? "lea@example.com" : "" }),
  };
  const electronAPI = new Proxy(known, {
    get: (_, name) => known[name] ?? (/^on[A-Z]/.test(name) ? () => () => {} : async () => {}),
  });
  installBrowserGlobals(t, { window: { electronAPI, location: { search: "?panel=true" } } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-setup-models-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/hooks/usePalazzoTheme": "export function usePalazzoTheme() {}",
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: AppSetup } = await vite.ssrLoadModule("/components/AppSetup.tsx");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");

  const container = installInteractiveDom(t);
  const microphone = { state: "ready", recheck: async () => {} };
  // A fresh mount reads each status once.
  const show = async (nextSpeech, nextCleanup, isSignedIn = false) => {
    speech = { provider: "kiita", usable: false, ...nextSpeech };
    cleanup = nextCleanup && {
      runtimeError: false,
      retrying: false,
      totalBytes: 3_246_098_293,
      downloadedBytes: 1_000_000_000,
      ...nextCleanup,
    };
    signedIn = isSignedIn;
    await React.act(async () => {
      root?.unmount();
      root = createRoot(container);
      root.render(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(AppSetup, { microphone, onComplete() {} })
        )
      );
    });
  };
  const buttons = () => [...container.querySelectorAll("button")];
  // The text of the start button, and whether a click works.
  const start = () => {
    const button = buttons().at(-1);
    const canStart = button.disabled === false || button.getAttribute("disabled") === null;
    return [button.textContent.replace("appSetup.start", ""), canStart];
  };
  const text = () => container.textContent;
  // Whether the ring of each section is a check.
  const checks = () =>
    [...container.querySelectorAll("section")].map(
      (section) => section.querySelectorAll("h3")[0].parentNode.querySelectorAll("svg").length === 1
    );
  const LOADING = { state: "downloading", percent: 42 };
  const READY = { state: "ready" };
  const MISSING = { state: "missing" };

  await show(LOADING, MISSING);
  assert.equal(download.mock.callCount(), 1, "Speech needs no click");
  assert.equal(downloadQwen.mock.callCount(), 0, "Qwen waits for a click");
  assert.deepEqual(start(), ["0/2", false]);
  assert.deepEqual(checks(), [false, false]);
  assert.equal(
    text(),
    "Only Whispers" +
      "localSpeech.titleKiitalocalSpeech.downloading" +
      "localCleanup.titleQwen 3.5localCleanup.download" +
      "GPT-6 Lunareasoning.chatgpt.signInWithChatGPT" +
      "appSetup.start0/2",
    "no explanation"
  );
  await React.act(async () => buttons()[0].dispatchEvent({ type: "click", bubbles: true }));
  assert.equal(downloadQwen.mock.callCount(), 1);

  await show(LOADING, { state: "downloading" });
  assert.deepEqual(start(), ["1/2", false], "Speech is still downloading");
  assert.deepEqual(checks(), [false, true]);
  await show(LOADING, MISSING, true);
  assert.deepEqual(start(), ["1/2", false]);
  await show(READY, MISSING);
  assert.deepEqual(start(), ["1/2", false], "Cleanup is not set up");
  assert.deepEqual(checks(), [true, false]);
  await show(READY, { state: "error" });
  assert.deepEqual(start(), ["1/2", false], "the Qwen download stopped");

  await show(READY, { state: "downloading" });
  assert.deepEqual(start(), ["", true], "the Qwen download goes on in the background");
  await show(READY, MISSING, true);
  assert.deepEqual(start(), ["", true], "signed in");
  assert.match(text(), /GPT-6 Lunareasoning\.chatgpt\.signedInAsappSetup/, "no Sign out");
  await show(READY, { state: "ready", device: "Test GPU" }, true);
  assert.deepEqual(start(), ["", true], "both");

  await show({ state: "error", problem: "download" }, MISSING);
  assert.deepEqual(start(), ["0/2", false]);
  assert.match(text(), /localSpeech\.downloadStoppedShortcommon\.tryAgain/);

  // A computer that can't run Qwen.
  await show(LOADING, null);
  assert.doesNotMatch(text(), /localCleanup|GPT-6 Luna/);
  assert.deepEqual(start(), ["", false], "one section needs no count");
  await show(READY, null);
  assert.deepEqual(start(), ["", true]);
});
