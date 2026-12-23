const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("AI Models names each model and what it does now, under Speech and Cleanup", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  // Every main-process call answers nothing, like a fresh profile. Listeners return an unsubscribe.
  const listeners = new Set();
  const sendStatus = (status) => listeners.forEach((listener) => listener(status));
  const known = {
    chatgptStatus: async () => ({ signedIn: false, email: "" }),
    onChatGPTStatusChanged: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    getLocalModelStatus: async () => ({ state: "ready", usable: false, provider: "kiita" }),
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
  const text = () => container.textContent;
  // A star marks a lit badge.
  const badges = () =>
    [...container.querySelectorAll("[data-active]")].map((badge) => {
      const lit = badge.getAttribute("data-active") === "true";
      return badge.textContent.split(".").at(-1) + (lit ? "*" : "");
    });
  const inOrder = (parts) => {
    const places = parts.map((part) => text().indexOf(part));
    assert.ok(
      places.every((place, i) => place > (places[i - 1] ?? -1)),
      places.join()
    );
  };
  inOrder([
    "localSpeech.title",
    "Kiita",
    "settingsPage.aiModels.onThisComputer",
    "appSetup.mistralKey",
    "appSetup.getMistralKey",
    "settingsPage.aiModels.mistralHelp",
    "localCleanup.title",
    "Qwen 3.5",
    "GPT-6 Luna",
    "reasoning.chatgpt.cleansLong",
    "reasoning.chatgpt.signInWithChatGPT",
    "settingsPage.aiModels.customInstructions",
  ]);
  assert.match(
    container.querySelector("a").getAttribute("href"),
    /^https:\/\/admin\.mistral\.ai\//
  );
  assert.doesNotMatch(text(), /Voxtral|localSpeech\.description|localCleanup\.description/);
  assert.deepEqual(badges(), ["inUse*", "all*", "optional"], "signed out");

  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const set = (state) => React.act(async () => useSettingsStore.setState(state));
  await set({ cleanupInstructions: "Be brief." });
  assert.match(text(), /cleansAll/, "with instructions, ChatGPT gets everything");
  assert.deepEqual(badges(), ["inUse*", "all*", "optional"], "signed out, Qwen follows them");
  await React.act(async () => sendStatus({ signedIn: true, email: "me@example.com" }));
  assert.match(text(), /ChatGPT · me@example\.com/);
  assert.doesNotMatch(text(), /cleans(All|Long)/, "only before the sign-in");
  assert.deepEqual(badges(), ["inUse*", "notUsed", "all*"], "ChatGPT follows the instructions");
  assert.match(text(), /settingsPage\.aiModels\.followsInstructions/);
  await set({ cleanupInstructions: "  " });
  assert.deepEqual(badges(), ["inUse*", "short*", "long*"], "blank instructions don't count");
  await React.act(async () => sendStatus({ signedIn: false, email: "", expired: true }));
  assert.deepEqual(badges(), ["inUse*", "all*", "off"]);
  assert.match(text(), /reasoning\.chatgpt\.expiredShort/);

  await set({ mistralApiKey: "test-key" });
  inOrder(["Voxtral", "voxtralOnline", "Kiita", "onThisComputerBackup", "aiModels.mistralKey"]);
  assert.deepEqual(badges(), ["first*", "backup", "all*", "off"]);
  assert.doesNotMatch(text(), /getMistralKey|mistralHelp/, "only before a key is saved");
});
