const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("AI Models is one simple page: three models, instructions, then the Mistral key", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  // Every main-process call answers nothing, like a fresh profile. Listeners return an unsubscribe.
  let sendStatus;
  const known = {
    chatgptStatus: async () => ({ signedIn: false, email: "" }),
    onChatGPTStatusChanged: (callback) => {
      sendStatus = callback;
      return () => {};
    },
    getLocalModelStatus: async () => ({ state: "ready", usable: false }),
    getLocalCleanupStatus: async () => ({ state: "ready", device: "GPU", installedBytes: 1 }),
  };
  const electronAPI = new Proxy(known, {
    get: (_, name) => known[name] ?? (/^on[A-Z]/.test(name) ? () => () => {} : async () => {}),
  });
  installBrowserGlobals(t, { window: { electronAPI, location: { search: "?panel=true" } } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-settings-ai-models-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: SettingsPage } = await vite.ssrLoadModule("/components/SettingsPage.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const container = installInteractiveDom(t);
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(
        SettingsProvider,
        null,
        React.createElement(
          ToastProvider,
          null,
          React.createElement(SettingsPage, { activeSection: "llms" })
        )
      )
    )
  );
  const titles = [
    "settingsPage.aiModels.title",
    "localSpeech.title",
    "localCleanup.title",
    "reasoning.chatgpt.title",
    // Cleanup is ready and there are no instructions.
    "reasoning.chatgpt.cleansLong",
    "settingsPage.aiModels.customInstructions",
    "appSetup.mistralKey",
    "settingsPage.aiModels.mistralHelp",
  ];
  const places = titles.map((title) => container.textContent.indexOf(title));
  assert.ok(
    places.every((place, i) => place > (places[i - 1] ?? -1)),
    places.join()
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  await React.act(async () => useSettingsStore.setState({ cleanupInstructions: "Be brief." }));
  assert.match(container.textContent, /cleansAll/, "with instructions, ChatGPT gets everything");
  await React.act(async () => sendStatus({ signedIn: true, email: "me@example.com" }));
  assert.match(container.textContent, /reasoning\.chatgpt\.signedInAs/);
  assert.doesNotMatch(container.textContent, /cleans(All|Long)/, "only before the sign-in");
});
