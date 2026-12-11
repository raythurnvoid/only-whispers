const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("the card says Luna cleans up only when Luna can", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let sendStatus = null;
  let status = {
    state: "ready",
    enabled: true,
    starting: false,
    runtimeError: true,
    model: "Qwen 3.5 4B",
    totalBytes: 1,
    downloadedBytes: 1,
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getLocalCleanupStatus: async () => status,
        chatgptStatus: async () => ({ signedIn: true, email: "me@example.com" }),
        onChatGPTStatusChanged: (callback) => {
          sendStatus = callback;
          return () => {};
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-local-cleanup-card-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: LocalCleanupSettings } = await vite.ssrLoadModule(
    "/components/settings/LocalCleanupSettings.tsx"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  const container = installInteractiveDom(t);
  root = createRoot(container);
  // disabled: "Enable text cleanup" is off.
  const render = (disabled = false) =>
    React.act(async () => root.render(React.createElement(LocalCleanupSettings, { disabled })));
  const line = () =>
    [...container.textContent.matchAll(/localCleanup\.(fallbackNoLuna|fallback|lowMemory)/g)].map(
      (match) => match[1]
    );

  useSettingsStore.setState({ localCleanupOnly: false });
  await render();
  assert.deepEqual(line(), ["fallback"], "signed in: Luna cleans up");

  await React.act(async () => sendStatus({ signedIn: false, email: "", expired: true }));
  assert.deepEqual(line(), ["fallbackNoLuna"], "signed out: nothing cleans up");

  await React.act(async () => sendStatus({ signedIn: true, email: "me@example.com" }));
  await React.act(async () => useSettingsStore.setState({ localCleanupOnly: true }));
  assert.deepEqual(line(), ["fallbackNoLuna"], "Never use Luna: nothing cleans up");

  await React.act(async () => useSettingsStore.setState({ localCleanupOnly: false }));
  await render(true);
  assert.deepEqual(line(), ["fallbackNoLuna"], "cleanup off: nothing cleans up");

  // The other states make no claim about Luna.
  status = { ...status, problem: "memory" };
  await React.act(async () => {
    root.unmount();
    root = createRoot(container);
  });
  await render();
  assert.deepEqual(line(), ["lowMemory"]);
});
