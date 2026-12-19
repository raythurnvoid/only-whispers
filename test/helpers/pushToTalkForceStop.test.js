const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// WindowManager pulls in electron and its sibling managers at require time; only
// the pieces the push-to-talk state machine touches need to behave.
const originalLoad = Module._load;
Module._load = function loadWindowManagerWithStubs(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: { on: () => undefined },
      screen: { on: () => undefined, getPrimaryDisplay: () => ({}) },
      BrowserWindow: class {},
      Menu: {},
      shell: {},
      dialog: {},
    };
  }
  if (request === "./debugLogger") {
    return { warn: () => undefined, debug: () => undefined, log: () => undefined };
  }
  if (request === "./hotkeyManager") {
    const FakeHotkeyManager = class {};
    FakeHotkeyManager.isGlobeLikeHotkey = () => false;
    return FakeHotkeyManager;
  }
  if (request === "./dragManager") return class {};
  if (request === "./menuManager") return {};
  if (request === "./devServerManager") {
    return {
      DEV_SERVER_PORT: 5173,
      DEV_SERVER_URL: "http://localhost:5173",
      getAppFilePath: () => ({ path: "/app/index.html", query: {} }),
      waitForDevServer: async () => undefined,
    };
  }
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  if (request === "./windowConfig") {
    return {
      MAIN_WINDOW_CONFIG: {},
      CONTROL_PANEL_CONFIG: {},
      NOTIFICATION_WINDOW_CONFIG: {},
      WINDOW_SIZES: { BASE: { width: 96, height: 96 } },
      ONBOARDING_WINDOW_SIZES: { COMPACT: {}, EXPANDED: {} },
      WindowPositionUtil: {
        setupAlwaysOnTop: () => undefined,
        clampToWorkArea: (b) => b,
        getMainWindowPosition: () => ({ x: 0, y: 0 }),
      },
      fitAssistantWindowToWorkArea: (s) => s,
      fitAssistantContentWindowToWorkArea: (h) => ({ width: 466, height: h }),
      resolveHorizontalWindowDirection: () => "right",
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const WindowManager = require("../../src/helpers/windowManager");
const WindowsKeyManager = require("../../src/helpers/windowsKeyManager");
Module._load = originalLoad;

// Returns the manager plus the channels it pushed to the renderer, in order.
function makeManager() {
  const sent = [];
  const manager = new WindowManager();
  manager.hotkeyManager = { isInListeningMode: () => false };
  // Before mainWindow is attached, so its own teardown sends stay out of `sent`.
  manager.setOnboardingActive(false);
  manager.mainWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  manager.showDictationPanel = () => undefined;
  manager.isDictationProcessing = () => false;
  const hides = [];
  manager.hideDictationPanel = () => hides.push(true);
  return {
    manager,
    sent,
    hides,
    channels: () => sent.map((entry) => entry.channel),
  };
}

function startPush(t) {
  const harness = makeManager();
  harness.manager.showDictationPanel = () => t.mock.timers.tick(5);
  harness.manager.startWindowsPushToTalk("Control+Space");
  t.mock.timers.tick(150); // MIN_HOLD_DURATION_MS — recording actually begins
  assert.deepEqual(harness.channels(), ["prepare-dictation", "start-dictation"]);
  assert.equal(harness.sent[0].payload.hotkeyAt, harness.manager.winPushState.downTime);
  return harness;
}

test("Ctrl+Win shortcut cancels before or after hold confirmation without a stop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const key = "Control+Super";
  for (const delay of [30, 850]) {
    const { manager, channels, sent, hides } = makeManager();
    const keys = new WindowsKeyManager();
    keys.on("key-down", (key) => manager.startWindowsPushToTalk(key));
    keys.on("key-cancel", (key) => manager.cancelWindowsShortcut(key));
    keys.on("key-up", (key) => manager.handleWindowsPushKeyUp(key));
    keys.handleOutputLine("KEY_DOWN", key);
    t.mock.timers.tick(delay);
    manager.cancelWindowsShortcut("RightControl");
    assert.equal(hides.length, 0);
    keys.handleOutputLine("KEY_CANCEL", key);
    assert.equal(hides.length, 1, "hide immediately on a third key");
    assert.equal(sent.at(-1).payload.skipHistory, true, "never save a Windows shortcut");
    keys.handleOutputLine("KEY_UP", key);
    t.mock.timers.tick(900_001);
    assert.deepEqual(channels(), [
      "prepare-dictation",
      ...(delay >= 60 ? ["start-dictation"] : []),
      "cancel-dictation-preparation",
      "cancel-hotkey-pressed",
    ]);
  }
});

test("a shortcut can cancel a Tap start but never a stop or a double-tap lock", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const key = "Control+Super";
  const { manager, channels, hides } = makeManager();
  manager.sendToggleDictation(key);
  manager.cancelWindowsShortcut(key);
  manager.handleWindowsPushKeyUp(key);
  assert.equal(hides.length, 1, "cancel a Tap start");
  assert.equal(channels().at(-1), "cancel-hotkey-pressed");
  manager.setDictationLifecycleState("recording");
  manager.sendToggleDictation(key);
  manager.cancelWindowsShortcut(key);
  assert.equal(channels().at(-1), "toggle-dictation");
  manager.setDictationLifecycleState("idle");
  manager.startWindowsPushToTalk(key);
  t.mock.timers.tick(100);
  manager.handleWindowsPushKeyUp(key);
  manager.startWindowsPushToTalk(key);
  manager.cancelWindowsShortcut(key);
  assert.equal(channels().at(-1), "dictation-push-locked", "keep a double-tap lock");
  assert.equal(hides.length, 1);
});

test("a physical release stops dictation without reporting a forced stop", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());

  const { manager, channels, sent } = startPush(t);
  assert.equal(sent[0].payload.pillShownAt, manager.winPushState.downTime + 5);
  t.mock.timers.tick(200); // held past DOUBLE_TAP_MAX_PRESS_MS, so not a tap
  manager.handleWindowsPushKeyUp("Control+Space");

  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation", "stop-dictation"]);
});

// Tap, then press again: the recording keeps going after both releases and the
// next press stops it.
test("a double tap locks the recording until the next press", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());

  const { manager, sent, channels } = startPush(t);
  manager.isDictating = () => true;
  manager.handleWindowsPushKeyUp("Control+Space");
  t.mock.timers.tick(100);
  manager.startWindowsPushToTalk("Control+Space");
  manager.handleWindowsPushKeyUp("Control+Space");
  t.mock.timers.tick(5_000);
  // The pill hears about the lock so it can show its ring.
  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation", "dictation-push-locked"]);
  assert.equal(sent.at(-1).payload, true);

  manager.startWindowsPushToTalk("Control+Space");
  manager.handleWindowsPushKeyUp("Control+Space");

  assert.deepEqual(channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-push-locked",
    "dictation-push-locked",
    "stop-dictation",
  ]);
  assert.equal(sent.at(-2).payload, false);
});

test("a lone tap is cancelled instead of transcribed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());

  const { manager, channels } = startPush(t);
  manager.handleWindowsPushKeyUp("Control+Space");
  t.mock.timers.tick(350); // DOUBLE_TAP_WINDOW_MS with no second press

  assert.deepEqual(channels(), [
    "prepare-dictation",
    "start-dictation",
    "cancel-dictation-preparation",
    "cancel-hotkey-pressed",
  ]);
});

// The pill can stop a locked recording; the next press must start a new one.
test("a press after the pill stopped a locked recording starts a new push", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());

  const { manager, channels } = startPush(t);
  manager.isDictating = () => false;
  manager.handleWindowsPushKeyUp("Control+Space");
  manager.startWindowsPushToTalk("Control+Space");
  t.mock.timers.tick(1_000);
  manager.startWindowsPushToTalk("Control+Space");

  assert.deepEqual(channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-push-locked",
    "dictation-push-locked",
    "prepare-dictation",
  ]);
});

// A reset ends a locked push without a press, so the pill must drop its ring too.
test("a reset while locked tells the pill the lock ended", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => t.mock.timers.reset());

  const { manager, sent, channels } = startPush(t);
  manager.handleWindowsPushKeyUp("Control+Space");
  manager.startWindowsPushToTalk("Control+Space");
  manager.resetWindowsPushState();

  assert.deepEqual(channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-push-locked",
    "dictation-push-locked",
    "stop-dictation",
  ]);
  assert.equal(sent.at(-2).payload, false);
});

// The safety ceiling ends the push while the trigger keys are still physically
// down. The renderer has to know, or it pastes into those held modifiers and the
// transcript is lost with no error (#2047).
test("the safety ceiling reports a forced stop before the stop it causes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { sent, channels } = startPush(t);
  // MAX_PUSH_DURATION_MS: nothing stops before 15 minutes.
  t.mock.timers.tick(900_000 - 200);
  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation"]);
  t.mock.timers.tick(200);

  assert.deepEqual(channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-force-stopped",
    "stop-dictation",
  ]);
  assert.deepEqual(sent.at(-2).payload, { reason: "timeout" });
});

// Driven through the real ceiling rather than by calling forceStop directly, so
// the "timeout" argument at the timer itself stays pinned.
test("the macOS compound ceiling reports a forced stop on the same channel", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const harness = makeManager();
  harness.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(150);
  assert.deepEqual(harness.channels(), ["prepare-dictation", "start-dictation"]);

  t.mock.timers.tick(900_000 - 200);
  assert.deepEqual(harness.channels(), ["prepare-dictation", "start-dictation"]);
  t.mock.timers.tick(200);

  assert.deepEqual(harness.channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-force-stopped",
    "stop-dictation",
  ]);
  assert.deepEqual(harness.sent.at(-2).payload, { reason: "timeout" });
});

// The transcript arrives seconds after the stop and is surfaced by a toast inside
// this window, so hiding it here would render the recovery pill invisibly.
test("a forced stop leaves the window up for the transcript still being processed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const mac = makeManager();
  mac.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(150);
  t.mock.timers.tick(900_000);
  assert.deepEqual(mac.hides, [], "macOS compound");

  const win = startPush(t);
  t.mock.timers.tick(900_000);
  assert.deepEqual(win.hides, [], "windows/linux");
});

// The complementary half: with nothing being transcribed there is no pill to
// keep the window open for, so it still goes away.
test("a forced stop before recording began still hides the window", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const mac = makeManager();
  mac.manager.startMacCompoundPushToTalk("Control+Option");
  t.mock.timers.tick(100); // still inside MIN_HOLD_DURATION_MS
  mac.manager.forceStopMacCompoundPush("timeout");

  assert.deepEqual(mac.channels(), [
    "prepare-dictation",
    "dictation-force-stopped",
    "cancel-dictation-preparation",
  ]);
  assert.deepEqual(mac.hides, [true]);
});

// Changing the hotkey or activation mode mid-push ends it without a release too.
test("a settings-driven reset reports a forced stop, not a release", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const { manager, sent, channels } = startPush(t);
  manager.resetWindowsPushState();

  assert.deepEqual(channels(), [
    "prepare-dictation",
    "start-dictation",
    "dictation-force-stopped",
    "stop-dictation",
  ]);
  assert.deepEqual(sent.at(-2).payload, { reason: "reset" });
});
