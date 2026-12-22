const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("setup downloads Speech by itself and waits only for Speech", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let speech;
  let cleanup;
  const download = t.mock.fn(async () => {
    throw new Error("offline");
  });
  // Other main-process calls answer nothing. Listeners return an unsubscribe.
  const known = {
    getLocalModelStatus: async () => speech,
    getLocalCleanupStatus: async () => cleanup,
    downloadLocalModel: download,
    chatgptStatus: async () => ({ signedIn: false, email: "" }),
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
  const show = async (nextSpeech, nextCleanup) => {
    speech = nextSpeech;
    cleanup = nextCleanup;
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
  const start = () =>
    [...container.querySelectorAll("button")].find((b) => b.textContent === "appSetup.start");
  const canStart = () => start().disabled === false || start().getAttribute("disabled") === null;
  const text = () => container.textContent;
  const loading = {
    state: "downloading",
    runtimeError: false,
    totalBytes: 3_246_098_293,
    downloadedBytes: 1_000_000_000,
  };

  await show({ state: "downloading", percent: 42, usable: false }, loading);
  assert.equal(download.mock.callCount(), 1, "no click needed");
  assert.equal(canStart(), false, "Speech is still downloading");
  assert.doesNotMatch(text(), /appSetup\.canStart/);
  assert.doesNotMatch(text(), /common\.remove/);

  await show({ state: "ready", usable: false }, loading);
  assert.equal(canStart(), true, "Cleanup is still downloading");
  assert.match(text(), /appSetup\.canStart/);
  assert.match(text(), /reasoning\.chatgpt\.cleansAll/, "says what ChatGPT gets to see");

  await show(
    { state: "ready", usable: false },
    { ...loading, state: "missing", unsupported: "gpu" }
  );
  assert.equal(canStart(), true);
  assert.match(text(), /localCleanup\.cantRun(?!SignedIn)/);
  assert.doesNotMatch(text(), /appSetup\.canStart/, "Cleanup never begins here");

  await show({ state: "error", problem: "download", usable: false }, null);
  assert.equal(canStart(), false);
  assert.match(text(), /localSpeech\.downloadStopped/);
  assert.doesNotMatch(text(), /localCleanup/, "no Cleanup row on a Mac");
});
