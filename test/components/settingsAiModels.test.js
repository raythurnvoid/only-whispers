const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("AI Models shows the speech model first, then the cleanup model", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  // Every main-process call answers nothing, like a fresh profile. Listeners return an unsubscribe.
  const electronAPI = new Proxy(
    {},
    {
      get: (_, name) =>
        /^on[A-Z]/.test(name)
          ? () => () => {}
          : async () => (name === "chatgptStatus" ? { signedIn: false, email: "" } : undefined),
    }
  );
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
    "settingsPage.aiModels.speechTitle",
    "appSetup.mistralKey",
    "settingsPage.aiModels.cleanupTitle",
    "reasoning.chatgpt.title",
    "settingsPage.aiModels.customInstructions",
  ];
  const places = titles.map((title) => container.textContent.indexOf(title));
  assert.ok(
    places.every((place, i) => place > (places[i - 1] ?? -1)),
    places.join()
  );
});
