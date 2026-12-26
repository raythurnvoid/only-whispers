const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

// A new user has no saved hotkey, but main registers the default (Ctrl+Win on Windows).
test("a new user sees the registered hotkey and Hold", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  // Every main-process call answers nothing, like a fresh profile. Listeners return an unsubscribe.
  let denyKeyboardAccess;
  const savedModes = [];
  const answers = {
    onLinuxPttPermissionDenied: (callback) => {
      denyKeyboardAccess = callback;
      return () => {};
    },
    notifyActivationModeChanged: (mode) => savedModes.push(mode),
  };
  const electronAPI = new Proxy(answers, {
    get: (_, name) =>
      answers[name] ?? (/^on[A-Z]/.test(name) ? () => () => {} : async () => undefined),
  });
  installBrowserGlobals(t, { window: { electronAPI, location: { search: "?panel=true" } } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-settings-hotkey-default-",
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
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { formatHotkeyLabel } = await vite.ssrLoadModule("/utils/hotkeys.ts");
  assert.equal(useSettingsStore.getState().activationMode, "push", "Hold is the default mode");
  useSettingsStore.setState({ dictationKey: "", activeDictationKey: "Control+Super" });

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
          React.createElement(SettingsPage, { activeSection: "hotkeys" })
        )
      )
    )
  );
  const fields = container.textContent.split("hotkeyInput.clickToSet").length - 1;
  assert.equal(fields, 1, "only the paste-last field is empty");
  assert.ok(container.textContent.includes(formatHotkeyLabel("Control+Super")));
  const hold = [...container.querySelectorAll("button")].find(
    (b) => b.textContent.trim() === "common.hold"
  );
  assert.equal(hold.getAttribute("aria-pressed"), "true");

  // Linux without access to the keyboard: main uses Tap until the next start. Hold stays saved.
  await React.act(async () => denyKeyboardAccess());
  assert.deepEqual(savedModes, [], "Settings does not save Tap");
});
