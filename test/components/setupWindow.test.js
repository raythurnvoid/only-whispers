const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

const I18N = `
  const t = (key) => key;
  export function useTranslation() { return { t, i18n: { language: "en" } }; }
  export const initReactI18next = { type: "3rdParty", init() {} };
`;

// Other main-process calls answer nothing. Listeners return an unsubscribe.
const fakeApi = (known) =>
  new Proxy(known, {
    get: (_, name) => known[name] ?? (/^on[A-Z]/.test(name) ? () => () => {} : async () => {}),
  });

test("the setup window shows the rows of what is missing, and nothing to close it", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  const download = t.mock.fn(async () => {});
  const speech = { state: "error", problem: "download", usable: false, provider: "kiita" };
  const qwen = { state: "error", totalBytes: 100, downloadedBytes: 42, removed: false };
  const electronAPI = fakeApi({
    getLocalModelStatus: async () => speech,
    getLocalCleanupStatus: async () => qwen,
    downloadLocalModel: download,
    chatgptStatus: async () => ({ signedIn: false, email: "" }),
  });
  installBrowserGlobals(t, { window: { electronAPI, location: { search: "?panel=true" } } });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-setup-window-",
    noExternal: ["react-i18next", "@radix-ui/react-dialog"],
    mockModules: {
      "react-i18next": I18N,
      // This fake page has no real focus or layers.
      "@radix-ui/react-dialog": `
        import React from "react";
        const Box = ({ children, onOpenAutoFocus, ...props }) =>
          React.createElement("div", props, children);
        export const Root = ({ open, onOpenChange, children }) =>
          React.createElement("div", { "data-can-close": onOpenChange && "" }, open && children);
        export const Portal = ({ children }) => children;
        export const Overlay = Box;
        export const Content = Box;
        export const Title = Box;
      `,
    },
  });
  const { default: SetupWindow } = await vite.ssrLoadModule("/components/SetupWindow.tsx");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const container = installInteractiveDom(t);
  root = createRoot(container);
  const show = (needs) =>
    React.act(async () =>
      root.render(
        React.createElement(ToastProvider, null, React.createElement(SetupWindow, { needs }))
      )
    );
  const text = () => container.textContent;
  const buttons = () => [...container.querySelectorAll("button")].map((b) => b.textContent);

  await show({ speech: false, cleanup: false });
  assert.equal(text(), "");
  assert.equal(download.mock.callCount(), 0);

  await show({ speech: true, cleanup: true });
  assert.match(text(), /setupWindow\.title/);
  assert.match(text(), /Kiita.*aiModels\.mistralKey.*Qwen 3\.5.*GPT-6 Luna/);
  assert.equal(text().match(/localSpeech\.downloadStoppedShort/g).length, 2);
  assert.doesNotMatch(text(), /downloadStopped(?!Short)|errorSeeLogs/, "Logs is out of reach");
  assert.doesNotMatch(text(), /appSetup\.mistralKey/, "not optional here");
  assert.equal(container.querySelectorAll("[data-active]").length, 0, "no badges");
  assert.deepEqual(buttons(), [
    "common.tryAgain",
    "common.tryAgain",
    "reasoning.chatgpt.signInWithChatGPT",
  ]);
  assert.equal(container.querySelectorAll("[data-can-close]").length, 0, "nothing can close it");
  assert.equal(download.mock.callCount(), 1, "Speech downloads by itself");

  await show({ speech: false, cleanup: true });
  assert.doesNotMatch(text(), /Kiita|mistral/);
  assert.match(text(), /Qwen 3\.5.*GPT-6 Luna/);
  await show({ speech: true, cleanup: false });
  assert.doesNotMatch(text(), /Qwen|Luna/);
});

test("the setup window comes after the first setup and the microphone screen, and only Speech turns the hotkeys off", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount()));
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let devices = [];
  let speech = { state: "missing", usable: false, provider: "kiita" };
  let hotkeysOff;
  let dictating = false;
  const status = t.mock.fn(async () => speech);
  const electronAPI = fakeApi({
    getSetupState: async () => ({ mistralKey: "none", dictating }),
    getLocalModelStatus: status,
    getLocalCleanupStatus: async () => ({ state: "missing", removed: false }),
    chatgptStatus: async () => ({ signedIn: false, email: "" }),
    checkMicrophoneAccess: async () => ({ granted: true }),
    setOnboardingActive: async (active) => {
      hotkeysOff = active;
    },
  });
  installBrowserGlobals(t, {
    window: { electronAPI, location: { search: "?panel=true" } },
  });
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    configurable: true,
    value: {
      enumerateDevices: async () => devices,
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const part = (name) => `
    import React from "react";
    export default function Part({ setupNeeds, onComplete }) {
      globalThis.completeSetup = onComplete ?? globalThis.completeSetup;
      const needs = setupNeeds && Object.keys(setupNeeds).filter((need) => setupNeeds[need]);
      return React.createElement("p", null, ["${name}", ...(needs ?? [])].join(" "));
    }
  `;
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-setup-order-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": I18N,
      "/hooks/useTheme": "export const useTheme = () => {};",
      "/hooks/useControlPanelWindowDrag": "export const useControlPanelWindowDrag = () => {};",
      "./App.jsx": part("pill"),
      "./components/ControlPanel.tsx": part("panel"),
      "./components/AppSetup.tsx": part("first setup"),
      "./components/MicrophoneRequired.tsx": part("microphone"),
      "/dictation/AgentDictationPillOverlay.tsx": part("overlay"),
      "/dictation/BrandMarkIcon.tsx": "export const BrandMarkIcon = () => null;",
      "/onboarding/PermissionGuideOverlay": "export const PermissionGuideOverlay = () => null;",
    },
  });
  const { default: AppRouter } = await vite.ssrLoadModule("/AppRouter.jsx");
  const container = installInteractiveDom(t);
  root = createRoot(container);
  // The screens load on demand, which takes longer on a busy computer.
  const settle = async () => {
    for (let i = 0; i < 5 || container.textContent.includes("common.loading"); i++) {
      await React.act(async () => new Promise((resolve) => setImmediate(resolve)));
    }
  };
  const next = async (ms) => {
    await React.act(async () => t.mock.timers.tick(ms));
    await settle();
  };
  await React.act(async () => root.render(React.createElement(AppRouter)));
  await settle();
  assert.equal(container.textContent, "first setup");
  assert.equal(status.mock.callCount(), 0, "nothing is asked during the first setup");
  assert.equal(hotkeysOff, true);

  await React.act(async () => globalThis.completeSetup());
  await settle();
  assert.equal(container.textContent, "microphone");
  assert.equal(status.mock.callCount(), 0, "the microphone comes first");
  assert.equal(hotkeysOff, true);

  devices = [{ kind: "audioinput" }];
  await next(2000);
  assert.equal(container.textContent, "panel speech cleanup");
  assert.equal(hotkeysOff, true, "Speech is missing");

  speech = { ...speech, state: "ready" };
  await next(1250);
  assert.equal(container.textContent, "panel cleanup");
  assert.equal(hotkeysOff, false, "dictation works without Cleanup");

  // A dictation starts while a slow status is read.
  status.mock.mockImplementation(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    dictating = true;
    return { ...speech, state: "downloading" };
  });
  await next(1250);
  assert.equal(hotkeysOff, false, "the hotkeys stay on, so the dictation goes on");
  dictating = false;
  status.mock.mockImplementation(async () => ({ ...speech, state: "downloading" }));
  await next(1250);
  assert.equal(hotkeysOff, true, "after the dictation");
});
