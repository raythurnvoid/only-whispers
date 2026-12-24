const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const dockVisibilityCalls = [];

const originalLoad = Module._load;
Module._load = function loadWindowManagerWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: () => undefined },
      screen: {
        getDisplayMatching: () => ({
          workArea: { x: 0, y: 0, width: 1440, height: 900 },
        }),
      },
    };
  }
  if (request === "./debugLogger") return {};
  if (request === "./hotkeyManager") return class {};
  if (request === "./dragManager") return class {};
  if (request === "./menuManager") return {};
  if (request === "./devServerManager") return {};
  if (request === "./dockManager") {
    return {
      setControlPanelVisible: (visible) => dockVisibilityCalls.push(visible),
    };
  }
  if (request === "./i18nMain") return { i18nMain: {} };
  if (request === "./windowConfig") {
    return {
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: {
        COMPACT: { width: 480, height: 624 },
        EXPANDED: { width: 1000, height: 740 },
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
Module._load = originalLoad;

function createControlPanelWindow({
  visible,
  bounds = { x: 120, y: 90, width: 1200, height: 800 },
}) {
  const calls = [];
  const sent = [];
  let currentBounds = { ...bounds };
  let isVisible = visible;

  return {
    calls,
    sent,
    isVisible: () => isVisible,
    window: {
      webContents: { send: (channel) => sent.push(channel) },
      isDestroyed: () => false,
      isVisible: () => isVisible,
      isFullScreen: () => false,
      isMaximized: () => false,
      isMinimized: () => false,
      getBounds: () => ({ ...currentBounds }),
      getContentBounds: () => ({ ...currentBounds }),
      setContentBounds: (nextBounds) => {
        currentBounds = { ...nextBounds };
        calls.push("setContentBounds");
      },
      isResizable: () => true,
      isMinimizable: () => true,
      isMaximizable: () => true,
      isClosable: () => true,
      isFullScreenable: () => true,
      getMinimumSize: () => [400, 300],
      setResizable: () => undefined,
      setMinimizable: () => undefined,
      setMaximizable: () => undefined,
      setClosable: () => undefined,
      setFullScreenable: () => undefined,
      setMinimumSize: () => undefined,
      setWindowButtonVisibility: () => undefined,
      show: () => {
        isVisible = true;
        calls.push("show");
      },
      focus: () => calls.push("focus"),
      hide: () => {
        isVisible = false;
        calls.push("hide");
      },
    },
  };
}

function createManager(windowOptions) {
  const manager = new WindowManager();
  const fake = createControlPanelWindow(windowOptions);
  manager.controlPanelWindow = fake.window;
  return { manager, ...fake };
}

test.beforeEach(() => {
  dockVisibilityCalls.length = 0;
});

test("the page of a plugin cannot turn into a website", () => {
  const handlers = new Map();
  const webContents = { on: (name, run) => handlers.set(name, run), setWindowOpenHandler() {} };
  new WindowManager().registerExternalLinkHandlers({ webContents }, true);
  const isBlocked = (url, isMainFrame = false) => {
    let blocked = false;
    handlers.get("will-frame-navigate")({
      url,
      isMainFrame,
      preventDefault: () => (blocked = true),
    });
    return blocked;
  };
  for (const url of [
    "https://example.com/",
    "file:///C:/secret.txt",
    "about:blank",
    "data:text/html,x",
  ])
    assert.equal(isBlocked(url), true, url);
  assert.equal(isBlocked("about:srcdoc"), false, "the page itself");
  assert.equal(
    isBlocked("https://example.com/", true),
    false,
    "will-navigate has the rule for the app"
  );
});

test("the page learns that the control panel went to the tray", () => {
  const { manager, sent, isVisible } = createManager({ visible: true });
  manager.hideControlPanelToTray();
  assert.equal(isVisible(), false);
  assert.deepEqual(sent, ["control-panel-hidden"]);
});

test("initial restore still reveals the renderer-sized control panel", () => {
  const { manager, calls, isVisible } = createManager({ visible: false });
  manager._controlPanelVisibilityTimer = 1;

  assert.equal(manager.setOnboardingWindowMode("restore"), true);

  assert.equal(isVisible(), true);
  assert.deepEqual(calls, ["show", "focus"]);
  assert.deepEqual(dockVisibilityCalls, [true]);
});

test("repeated restore preserves a control panel hidden to the tray", () => {
  const { manager, calls, isVisible } = createManager({ visible: true });
  manager._controlPanelVisibilityTimer = 1;
  manager.hideControlPanelToTray();
  calls.length = 0;
  dockVisibilityCalls.length = 0;

  assert.equal(manager.setOnboardingWindowMode("restore"), true);

  assert.equal(isVisible(), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(dockVisibilityCalls, []);
});

test("compact reauthentication can resize a tray-hidden panel without surfacing it", () => {
  const { manager, calls, isVisible } = createManager({ visible: true });
  manager._controlPanelVisibilityTimer = 1;
  manager.hideControlPanelToTray();
  calls.length = 0;
  dockVisibilityCalls.length = 0;

  assert.equal(manager.setOnboardingWindowMode("compact"), true);

  assert.equal(isVisible(), false);
  assert.deepEqual(calls, ["setContentBounds"]);
  assert.deepEqual(dockVisibilityCalls, []);
});

test("repeated compact resends keep a tray-hidden panel hidden", () => {
  // Already at the centered compact bounds, so no resize is needed.
  const { manager, calls, isVisible } = createManager({
    visible: true,
    bounds: { x: 480, y: 138, width: 480, height: 624 },
  });
  manager._controlPanelVisibilityTimer = 1;
  manager.hideControlPanelToTray();
  calls.length = 0;
  dockVisibilityCalls.length = 0;

  // First resend: bounds already match the target.
  assert.equal(manager.setOnboardingWindowMode("compact"), true);
  assert.equal(isVisible(), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(dockVisibilityCalls, []);

  // Second resend: the mode is already compact.
  assert.equal(manager.setOnboardingWindowMode("compact"), true);
  assert.equal(isVisible(), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(dockVisibilityCalls, []);
});

test("Edit on the dictionary toast opens the panel and hands it the word once", async () => {
  const sent = [];
  const fake = {
    controlPanelWindow: {
      isDestroyed: () => false,
      webContents: { send: (channel) => sent.push(channel) },
    },
    createControlPanelWindow: async () => sent.push("open"),
  };

  await WindowManager.prototype.openDictionaryWord.call(fake, "qwen");

  assert.deepEqual(sent, ["open", "show-dictionary-word"]);
  assert.equal(WindowManager.prototype.consumePendingDictionaryWord.call(fake), "qwen");
  assert.equal(WindowManager.prototype.consumePendingDictionaryWord.call(fake), null);
});

test("a message for the panel waits for the panel, not for a frame in it", () => {
  const sent = [];
  let finish;
  let panelLoads = true;
  const webContents = {
    isLoading: () => true, // Also true while only a plugin's page loads.
    isLoadingMainFrame: () => panelLoads,
    once: (event, run) => event === "did-finish-load" && (finish = run),
    send: (...message) => sent.push(message),
  };
  const fake = { controlPanelWindow: { isDestroyed: () => false, webContents } };
  const send = (data) =>
    WindowManager.prototype.sendToControlPanel.call(fake, "plugin-files-changed", data);

  send("first");
  assert.deepEqual(sent, []);
  finish();
  assert.deepEqual(sent, [["plugin-files-changed", "first"]]);

  panelLoads = false;
  send("second");
  assert.deepEqual(sent[1], ["plugin-files-changed", "second"]);
});
