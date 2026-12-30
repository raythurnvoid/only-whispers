const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const vm = require("node:vm");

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
    FakeHotkeyManager.isMouseButtonHotkey = (key) => key.startsWith("MouseButton");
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
const localModel = require("../../src/helpers/localModel");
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

test("each press names the local models of that moment", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { manager, sent } = makeManager();
  const presses = [
    () => manager.startWindowsPushToTalk("Control+Space"),
    () => manager.sendToggleDictation(),
  ];
  for (const press of presses) {
    for (const name of ["kiita", "parakeet"]) {
      t.mock.method(localModel, "localProvider", () => name);
      t.mock.method(localModel, "localCleanupModel", () => name + " cleanup");
      sent.length = 0;
      press();
      assert.equal(sent[0].channel, "prepare-dictation");
      assert.equal(sent[0].payload.localProvider, name);
      assert.equal(sent[0].payload.localCleanupModel, name + " cleanup");
      manager.resetWindowsPushState();
      manager.setDictationLifecycleState("idle");
    }
  }
});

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

test("a finished dictation delays a cleanup restart for five minutes", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { manager } = makeManager();
  manager.setDictationLifecycleState("recording");
  manager.setDictationLifecycleState("idle");
  assert.equal(manager.isDictationActive(), false);
  t.mock.timers.tick(299999);
  assert.equal(manager.isDictationActive(300000), true);
  t.mock.timers.tick(1);
  assert.equal(manager.isDictationActive(300000), false);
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

const TALK = {
  slot: "plugin:t3code:talk",
  run: 1,
  name: "T3 Code",
  title: "Talk to the agent",
  type: "dictation",
};
const NEXT = { ...TALK, slot: "plugin:t3code:next", title: "Next chat", type: "next-target" };
const TARGET = { id: "c1", name: "Release notes" };

function makePluginManager(t, { mode, platform = "win32", nativeShortcut = false, isKDE = false }) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(performance, "now", () => Date.now());
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...original, value: platform });
  t.after(() => Object.defineProperty(process, "platform", original));
  const harness = makeManager();
  const { manager, sent } = harness;
  const warmed = [];
  manager._cachedActivationMode = mode;
  Object.assign(manager.hotkeyManager, {
    isUsingNativeShortcut: () => nativeShortcut,
    isUsingKDE: () => isKDE,
    getSlotHotkey: () => "F22",
    supportsPushToTalk: (key) => key !== "Control+Alt",
    isPluginKeyHeldByDesktop: () => false,
  });
  manager.windowsKeyManager = { listeners: new Map(platform === "win32" ? [["F20"]] : []) };
  manager.linuxKeyManager = { listeners: new Map(platform === "linux" ? [["F20"]] : []) };
  const switches = [];
  // What the app has about the plugin now. isMissing: it needs a pick, and nothing is picked.
  const picked = { target: TARGET, isMissing: false, asked: 0 };
  manager.pluginManager = {
    warm: (plugin) => warmed.push(plugin),
    next: (plugin, from) => {
      switches.push(plugin);
      picked.from = from;
    },
    getTarget: () => picked.target,
    askForPick: () => {
      if (picked.isMissing) picked.asked++;
      return picked.isMissing;
    },
  };
  // What the pill window reports back once it records.
  const record = () => manager.setDictationLifecycleState("recording");
  const starts = () => sent.filter(({ channel }) => /^(start|toggle)-/.test(channel));
  return { ...harness, warmed, switches, picked, record, starts };
}

const PRESSES = [
  ["Tap", { mode: "tap" }, (manager) => manager.createPluginHotkeyCallback(TALK)("F22")],
  [
    "Tap with a modifier-only key",
    { mode: "tap" },
    (manager) => manager.sendToggleDictation("Control+Alt", TALK),
  ],
  ["Hold", { mode: "push" }, (manager) => manager.startWindowsPushToTalk("F22", TALK)],
  [
    "Hold on macOS",
    { mode: "push", platform: "darwin" },
    (manager) => manager.createPluginHotkeyCallback(TALK)("Command+J"),
  ],
  [
    "Hold on macOS with a single key",
    { mode: "push", platform: "darwin" },
    (manager) => manager.createPluginHotkeyCallback(TALK)("F8"),
  ],
  [
    "Hold on GNOME, KDE and Hyprland",
    { mode: "push", platform: "linux", nativeShortcut: true },
    (manager) => manager.createPluginHotkeyCallback(TALK)(undefined, "down"),
  ],
];

for (const [name, options, press] of PRESSES) {
  test(`the plugin and its target go with the recording: ${name}`, (t) => {
    const { manager, sent, warmed, picked, starts } = makePluginManager(t, options);
    press(manager);
    picked.target = { id: "b", name: "Late" }; // A slow add in Settings is ready now.
    t.mock.timers.tick(200);
    assert.deepEqual(sent[0].payload.plugin, { ...TALK, target: TARGET });
    assert.deepEqual(
      starts().map(({ payload }) => payload),
      [{ ...TALK, target: TARGET }]
    );
    assert.deepEqual(warmed, [TALK], "the plugin loads while the user speaks");
  });

  test(`with no pick, a plugin key starts nothing and says so: ${name}`, (t) => {
    const { manager, sent, warmed, picked } = makePluginManager(t, options);
    const touched = [];
    manager.showDictationPanel = () => touched.push("pill");
    manager.textEditMonitor = { captureTargetPid: () => touched.push("target") };
    picked.isMissing = true;
    for (let i = 1; i <= 2; i++) {
      press(manager);
      t.mock.timers.tick(1000);
      assert.deepEqual([sent, warmed, touched, picked.asked], [[], [], [], i]);
    }

    picked.isMissing = false;
    press(manager);
    t.mock.timers.tick(200);
    assert.equal(sent[0].channel, "prepare-dictation", "the next press after the pick starts");
  });
}

test("with no pick, a key that macOS repeats while it is held is one press", (t) => {
  const { manager, sent, picked } = makePluginManager(t, { mode: "push", platform: "darwin" });
  const press = manager.createPluginHotkeyCallback(TALK);
  const repeats = [];
  const { askForPick } = manager.pluginManager;
  manager.pluginManager.askForPick = (plugin, isRepeat) => {
    repeats.push(isRepeat);
    return askForPick(plugin);
  };
  picked.isMissing = true;
  for (const wait of [300, 50, 50, 1000]) {
    press("Command+J");
    t.mock.timers.tick(wait);
  }
  press("Command+J");
  assert.deepEqual(repeats, [false, true, true, true, false]);
  assert.deepEqual(sent, []);

  // With a pick, a second press starts at once, however fast it comes.
  picked.isMissing = false;
  t.mock.timers.tick(100);
  press("Command+J");
  assert.equal(sent[0].channel, "prepare-dictation");
});

for (const [name, mode, press] of [
  ["Tap", "tap", (manager) => manager.sendToggleDictation("F22", TALK)],
  ["double tap", "push", (manager) => manager.startWindowsPushToTalk("F22", TALK)],
]) {
  const start = (t, plugin) => {
    const all = makePluginManager(t, { mode });
    const { manager, channels, record } = all;
    if (mode === "tap") manager.sendToggleDictation("F21", plugin);
    else {
      const tap = () => {
        manager.startWindowsPushToTalk("F21", plugin);
        t.mock.timers.tick(100);
        manager.handleWindowsPushKeyUp("F21");
      };
      tap();
      record();
      tap();
      assert.equal(manager.winPushState.locked, true);
    }
    record();
    all.picked.isMissing = true;
    const before = channels().length;
    return { ...all, since: () => channels().slice(before) };
  };

  test(`with no pick, a plugin key does not end a normal dictation: ${name}`, (t) => {
    const { manager, picked, since } = start(t);
    press(manager);
    t.mock.timers.tick(1000);
    assert.deepEqual([since(), picked.asked], [[], 1]);
    assert.equal(manager.isDictating(), true);
  });

  test(`a plugin key ends its recording when the picked chat was removed: ${name}`, (t) => {
    const { manager, picked, since } = start(t, TALK);
    press(manager);
    assert.match(since().at(-1), /^(toggle|stop)-dictation$/);
    assert.equal(picked.asked, 0);
  });
}

test("Hold leaves a plugin press to the native key listener", (t) => {
  for (const platform of ["win32", "linux"]) {
    const { manager, sent } = makePluginManager(t, { mode: "push", platform });
    manager.createPluginHotkeyCallback(TALK)("F22");
    assert.deepEqual(sent, []);
    t.mock.timers.reset();
  }
});

test("a normal dictation has no plugin", (t) => {
  const { manager, sent, warmed, starts } = makePluginManager(t, { mode: "tap" });
  manager.sendToggleDictation("F21");
  manager.setDictationLifecycleState("idle");
  manager.startWindowsPushToTalk("F21");
  t.mock.timers.tick(200);
  assert.equal(starts().length, 2);
  assert.deepEqual(warmed, []);
  for (const { payload } of starts()) assert.equal(payload, undefined);
  for (const { payload } of sent) assert.equal(payload?.plugin, undefined);
});

for (const [name, options] of [
  ["our key listener", {}],
  ["GNOME, KDE and Hyprland", { platform: "linux", nativeShortcut: true }],
]) {
  const pressPlugin = (manager) =>
    options.nativeShortcut
      ? manager.createPluginHotkeyCallback(TALK)(undefined, "down")
      : manager.startWindowsPushToTalk("F22", TALK);

  test(`Hold: a normal press does not end a recording for a plugin (${name})`, (t) => {
    const { manager, channels, record } = makePluginManager(t, { mode: "push", ...options });
    pressPlugin(manager);
    t.mock.timers.tick(200);
    record();
    if (!options.nativeShortcut) manager.winPushState = null; // Such as a changed setting.
    const before = channels().length;
    for (const hold of [100, 1000]) {
      manager.startWindowsPushToTalk("F21");
      t.mock.timers.tick(hold);
      manager.handleWindowsPushKeyUp("F21");
      t.mock.timers.tick(1000);
    }
    assert.deepEqual(channels().slice(before), []);
  });

  test(`Hold: a plugin press does not end a normal recording (${name})`, (t) => {
    const { manager, channels, record } = makePluginManager(t, { mode: "push", ...options });
    manager.startWindowsPushToTalk("F21");
    t.mock.timers.tick(200);
    record();
    t.mock.timers.tick(200);
    const before = channels().length;
    pressPlugin(manager);
    manager.handleWindowsPushKeyUp("F22");
    t.mock.timers.tick(1000);
    assert.deepEqual(channels().slice(before), []);
    manager.handleWindowsPushKeyUp("F21");
    assert.equal(channels().at(-1), "stop-dictation");
  });

  test(`Hold: a plugin press ends a locked normal recording (${name})`, (t) => {
    const { manager, channels, record } = makePluginManager(t, { mode: "push", ...options });
    manager.startWindowsPushToTalk("F21");
    t.mock.timers.tick(100);
    record();
    manager.handleWindowsPushKeyUp("F21");
    manager.startWindowsPushToTalk("F21");
    manager.handleWindowsPushKeyUp("F21");
    t.mock.timers.tick(1000);
    assert.equal(manager.winPushState.locked, true);
    pressPlugin(manager);
    assert.deepEqual(channels().slice(-2), ["dictation-push-locked", "stop-dictation"]);
  });
}

test("a plugin press while the mic of a locked recording still opens keeps the lock", (t) => {
  const { manager, channels, record } = makePluginManager(t, { mode: "push" });
  manager.startWindowsPushToTalk("F21");
  manager.setDictationLifecycleState("preparing");
  t.mock.timers.tick(100);
  manager.handleWindowsPushKeyUp("F21");
  manager.startWindowsPushToTalk("F21");
  manager.startWindowsPushToTalk("F22", TALK);
  assert.equal(manager.winPushState?.locked, true);
  record();
  manager.startWindowsPushToTalk("F22", TALK);
  assert.equal(channels().at(-1), "stop-dictation");
});

test("Hold on macOS: a normal press does not end a recording for a plugin", (t) => {
  const { manager, channels, record } = makePluginManager(t, { mode: "push", platform: "darwin" });
  manager.createPluginHotkeyCallback(TALK)("F8"); // A single key is press to start and stop.
  record();
  const before = channels().length;
  manager.startMacCompoundPushToTalk("Command+D");
  t.mock.timers.tick(1000);
  manager.handleMacPushModifierUp("command");
  manager.sendToggleDictation("F9");
  assert.deepEqual(channels().slice(before), []);
  t.mock.timers.tick(1000);
  manager.createPluginHotkeyCallback(TALK)("F8");
  assert.equal(channels().at(-1), "toggle-dictation", "its own key ends it");
});

test("Tap: any dictation hotkey ends a recording", (t) => {
  const { manager, channels, record } = makePluginManager(t, { mode: "tap" });
  manager.sendToggleDictation("F22", TALK);
  record();
  manager.sendToggleDictation("F21");
  assert.deepEqual(channels(), ["prepare-dictation", "toggle-dictation", "toggle-dictation"]);
});

test("a shortcut that starts with a plugin hotkey cancels its recording", (t) => {
  const { manager, channels, hides } = makePluginManager(t, { mode: "push" });
  manager.startWindowsPushToTalk("Control+Alt", TALK);
  t.mock.timers.tick(200);
  manager.cancelWindowsShortcut("Control+Alt");
  assert.equal(hides.length, 1);
  assert.equal(channels().at(-1), "cancel-hotkey-pressed");
});

// Runs the native key handlers of main.js, the code between two marks, with this window manager.
function runMainHandlers(manager, from, to, { dictation, plugin, next }) {
  const main = fs.readFileSync(path.join(__dirname, "../../main.js"), "utf8");
  const start = main.indexOf(from);
  const end = main.indexOf(to, start);
  assert.ok(start !== -1 && end !== -1);
  const keys = new EventEmitter();
  const getSlotHotkeys = (slot) => (slot === "dictation" ? [dictation] : []);
  keys.progress = [];
  vm.runInNewContext(main.slice(start, end), {
    progress: (...args) => keys.progress.push(args),
    nativeKeyManager: keys,
    globeKeyManager: keys,
    windowManager: manager,
    hotkeyManager: {
      getSlotHotkeys,
      slotHasHotkey: (slot, key) => getSlotHotkeys(slot).includes(key),
      findPluginByHotkey: (key) => (key === plugin ? TALK : key === next ? NEXT : null),
      isInListeningMode: () => manager.hotkeyManager.isInListeningMode(),
    },
    isLiveWindow: Boolean,
    isGlobeLikeHotkey: (key) => key === "GLOBE",
    isMouseButtonHotkey: (key) => key.startsWith("MouseButton"),
    textEditMonitor: null,
    debugLogger: { debug() {} },
    setTimeout,
    Date,
  });
  return keys;
}
const runKeyListener = (manager, hotkeys) =>
  runMainHandlers(manager, "const isDictationKey =", 'nativeKeyManager.on("error"', hotkeys);
const runMacListener = (manager, hotkeys) =>
  runMainHandlers(manager, "let globeKeyDownTime = 0;", "// If accessibility is missing", hotkeys);

test("the key listener starts a plugin recording in Hold and Tap", (t) => {
  for (const mode of ["push", "tap"]) {
    const { manager, starts, channels, record } = makePluginManager(t, { mode });
    const keys = runKeyListener(manager, { dictation: "F21", plugin: "Control+Alt" });
    keys.emit("key-down", "Control+Alt");
    t.mock.timers.tick(300);
    record();
    assert.deepEqual(starts()[0].payload, { ...TALK, target: TARGET });
    keys.emit("key-up", "Control+Alt");
    assert.deepEqual(keys.progress, [["shortcut-down"], ["shortcut-up"]]);
    assert.equal(channels().at(-1), mode === "push" ? "stop-dictation" : "toggle-dictation");

    manager.setDictationLifecycleState("idle");
    keys.emit("key-down", "Control+Alt");
    keys.emit("key-cancel", "Control+Alt");
    assert.equal(channels().at(-1), "cancel-hotkey-pressed");

    t.mock.timers.tick(1000);
    keys.emit("key-down", "F21");
    t.mock.timers.tick(300);
    assert.ok(!starts().at(-1).payload, "the normal key has no plugin");
    t.mock.timers.reset();
  }
});

// The keys that our listener on macOS reports with their release, and the names of its events.
const MAC_EVENTS = {
  GLOBE: "globe",
  RightOption: "right-modifier",
  MouseButton4: "mouse-button",
};

// One key with the pill window behind it. The events are the ones that globalShortcut and our key
// listener give for it. `desktop` is for GNOME, KDE and Hyprland: who reports the key there, in
// this order. "desktop" gives the press and the release, "press only" just the press. With "press
// only" and "listener" it is an old KDE that holds through our key listener.
function makeKey(t, { platform, mode, key, plugin, desktop, isKDE }) {
  const nativeShortcut = Boolean(desktop);
  const harness = makePluginManager(t, { mode, platform, nativeShortcut, isKDE });
  const { manager, channels } = harness;
  manager.hotkeyManager.isPluginKeyHeldByDesktop = () => desktop.includes("listener");
  manager.hotkeyManager.getCurrentHotkey = () => (plugin ? other : key);
  manager.hotkeyManager.getSlotHotkey = () => key;
  const isMac = platform === "darwin";
  const other = "F19";
  const hotkeys = plugin ? { dictation: other, plugin: key } : { dictation: key, plugin: other };
  const keys = (isMac ? runMacListener : runKeyListener)(manager, hotkeys);
  const shortcut = plugin
    ? manager.createPluginHotkeyCallback(plugin)
    : manager.createHotkeyCallback();

  const { send } = manager.mainWindow.webContents;
  manager.mainWindow.webContents.send = (channel, payload) => {
    send(channel, payload);
    const isStart =
      channel === "toggle-dictation" ? !manager.isDictating() : /^start/.test(channel);
    if (isStart) manager.setDictationLifecycleState("recording");
    else if (/^(toggle|stop)-dictation$|^cancel-hotkey-pressed$/.test(channel))
      manager.setDictationLifecycleState("idle");
  };

  const isModifierOnly = key === "Control+Alt";
  const isWatched = isModifierOnly || mode === "push";
  const report = (event) => {
    for (const reporter of desktop) {
      if (reporter === "listener") keys.emit(`key-${event}`, key);
      else if (reporter === "desktop") shortcut(undefined, event);
      else if (event === "down") shortcut();
      t.mock.timers.tick(20);
    }
  };
  const down = () => {
    if (desktop) return report("down");
    if (MAC_EVENTS[key]) return keys.emit(`${MAC_EVENTS[key]}-down`, key);
    if (!isMac && isWatched) keys.emit("key-down", key);
    if (!isModifierOnly) shortcut(key);
  };
  const up = () => {
    if (desktop) return report("up");
    if (MAC_EVENTS[key]) return keys.emit(`${MAC_EVENTS[key]}-up`, key);
    if (isMac && key === "Command+J") keys.emit("modifier-up", "command");
    if (!isMac && isWatched) keys.emit("key-up", key);
  };
  const press = (holdMs, waitMs) => {
    down();
    t.mock.timers.tick(holdMs);
    up();
    t.mock.timers.tick(waitMs);
  };
  t.mock.timers.tick(1000);
  // What the pill window gets for one gesture.
  const during = (gesture) => {
    const before = channels().length;
    gesture();
    return channels().slice(before);
  };
  return { ...harness, keys, press, down, up, during, shortcut };
}

test("GNOME, KDE and Hyprland: our key listener watches only the keys that hold", (t) => {
  const { manager } = makePluginManager(t, { platform: "linux", mode: "push" });
  const slots = { dictation: "F21", [TALK.slot]: "F22", [NEXT.slot]: "F20" };
  let isNative = true;
  let isHeld = true;
  let watched;
  Object.assign(manager.hotkeyManager, {
    isUsingNativeShortcut: () => isNative,
    getNativeListenerKeys: () => ["F21", "F22", "F20"],
    slotHasHotkey: (slot, key) => slots[slot] === key,
    findSlotByHotkey: (key) => Object.keys(slots).find((slot) => slots[slot] === key),
    isPluginKeyHeldByDesktop: (slot) => slot === TALK.slot && isHeld,
  });
  manager.linuxKeyManager.setKeys = (keys) => (watched = keys);
  const check = (keys) => {
    manager.reconcileNativeKeyListeners();
    assert.deepEqual(watched, keys);
  };
  check(["F21", "F22"]);
  isHeld = false; // A second report of the press would stop the recording at once.
  check(["F21"]);
  manager._cachedActivationMode = "tap";
  check([]);
  isNative = false;
  check(["F21", "F22", "F20"]);
});

// A plugin key and the normal key do the same.
const HELD = ["prepare-dictation", "start-dictation", "stop-dictation"];
for (const [name, plugin] of [
  ["the normal key", undefined],
  ["a plugin key", TALK],
]) {
  const checkStarts = (starts) => {
    const expected = plugin && { ...TALK, target: TARGET };
    for (const { payload } of starts()) assert.deepEqual(payload ?? undefined, expected);
  };

  for (const [platform, key, desktop] of [
    ...["win32", "linux"].flatMap((platform) =>
      ["Control+Alt", "Control+Alt+Z", "F22"].map((key) => [platform, key])
    ),
    // With access to the keyboard, our listener reports each press on these desktops too.
    ["linux", "F22", ["desktop"]],
    ["linux", "F22", ["listener", "desktop"]],
    ["linux", "F22", ["desktop", "listener"]],
    ["linux", "F22", ["listener", "press only"]],
    ["linux", "F22", ["press only", "listener"]],
  ]) {
    const place = desktop ? `GNOME, KDE and Hyprland (${desktop.join(", ")})` : platform;
    test(`${name} ${key} on ${place}: hold, short tap and double tap with Hold on`, (t) => {
      const options = { platform, mode: "push", key, plugin, desktop };
      const { press, during, starts } = makeKey(t, options);
      assert.deepEqual(
        during(() => press(1000, 1000)),
        HELD,
        "hold"
      );
      const tap = during(() => press(100, 1000));
      assert.equal(tap.at(-1), "cancel-hotkey-pressed", "a short tap is dropped");
      assert.ok(!tap.includes("stop-dictation"));

      const lock = during(() => {
        press(100, 100);
        press(100, 10_000);
      });
      assert.deepEqual(
        lock,
        ["prepare-dictation", "start-dictation", "dictation-push-locked"],
        "a double tap records with no key held"
      );
      assert.deepEqual(
        during(() => press(100, 1000)),
        ["dictation-push-locked", "stop-dictation"],
        "the next press ends it"
      );
      assert.equal(starts().length, 3);
      checkStarts(starts);
    });
  }

  // An old KDE sends the press again and again while the key is down, and the last one can come
  // after our listener saw the release.
  test(`${name} on an old KDE: a repeated press starts nothing after the release`, (t) => {
    const options = {
      platform: "linux",
      mode: "push",
      key: "F22",
      plugin,
      desktop: ["press only", "listener"],
    };
    const { down, up, during, shortcut } = makeKey(t, options);
    const sent = during(() => {
      down();
      t.mock.timers.tick(661);
      for (let i = 0; i < 20; i++) {
        shortcut();
        t.mock.timers.tick(40);
      }
      up();
      shortcut();
      t.mock.timers.tick(2000);
    });
    assert.deepEqual(sent, HELD);
  });

  for (const key of ["Command+J", ...Object.keys(MAC_EVENTS)]) {
    test(`${name} ${key} on macOS: hold and short tap with Hold on, and no double tap`, (t) => {
      const { press, during, starts } = makeKey(t, {
        platform: "darwin",
        mode: "push",
        key,
        plugin,
      });
      assert.deepEqual(
        during(() => press(1000, 1000)),
        HELD,
        "hold"
      );
      const tap = ["prepare-dictation", "cancel-dictation-preparation"];
      assert.deepEqual(
        during(() => press(100, 400)),
        tap,
        "a short tap is dropped"
      );
      assert.deepEqual(
        during(() => press(100, 10_000)),
        tap,
        "a second tap locks nothing"
      );
      press(1000, 100);
      assert.deepEqual(
        during(() => press(1000, 1000)),
        key === "Command+J" ? HELD : [],
        "a press right after a release"
      );
      assert.equal(starts().length, key === "Command+J" ? 3 : 2);
      checkStarts(starts);
    });
  }

  // Our listener on macOS does not report a normal key alone, so there Hold cannot work.
  for (const [platform, mode, key, desktop] of [
    ...["win32", "linux"].flatMap((platform) =>
      ["Control+Alt", "Control+Alt+Z", "F22"].map((key) => [platform, "tap", key])
    ),
    ...["Command+J", "F8", ...Object.keys(MAC_EVENTS)].map((key) => ["darwin", "tap", key]),
    ["darwin", "push", "F8"],
    ["linux", "tap", "F22", ["desktop"]],
    ["linux", "tap", "F22", ["press only"]],
    // Hold is refused for the normal key here. A plugin key works without it.
    ...(plugin
      ? [
          ["linux", "push", "Control+Alt", ["desktop"]],
          ["linux", "push", "Control+Alt", ["press only"]],
          ["linux", "push", "F22", ["press only"]],
        ]
      : []),
  ]) {
    const place = desktop ? `GNOME, KDE and Hyprland (${desktop.join(", ")})` : platform;
    test(`${name} ${key} on ${place}, ${mode}: press to start, press to stop`, (t) => {
      const { press, during, starts } = makeKey(t, { platform, mode, key, plugin, desktop });
      assert.deepEqual(
        during(() => press(1000, 1000)),
        ["prepare-dictation", "toggle-dictation"]
      );
      assert.deepEqual(
        during(() => press(100, 1000)),
        ["toggle-dictation"]
      );
      checkStarts(starts);
    });
  }

  // `quick` is how many of four presses count, one every 700 ms. On KDE a press 700 ms after the
  // last one looks like the first repeat of a held key.
  for (const [place, desktop, isKDE, firstRepeatMs, quick] of [
    ["KDE", ["desktop"], true, 699, 2],
    ["an old KDE", ["press only"], true, 699, 2],
    ["X11", undefined, false, 500, 4],
  ]) {
    test(`${name} on ${place}, tap: a held key is one press, a press every 900 ms counts`, (t) => {
      const options = { platform: "linux", mode: "tap", key: "F22", plugin, desktop, isKDE };
      const { press, down, up, during, shortcut } = makeKey(t, options);
      const toggles = (gesture) => during(gesture).filter((sent) => sent === "toggle-dictation");
      const held = toggles(() => {
        const start = Date.now();
        down();
        t.mock.timers.tick(firstRepeatMs - (Date.now() - start));
        for (let i = 0; i < 20; i++) {
          if (desktop?.[0] === "desktop") shortcut(undefined, "down");
          else shortcut(desktop ? undefined : "F22");
          t.mock.timers.tick(40);
        }
        up();
        t.mock.timers.tick(1000);
      });
      assert.equal(held.length, 1, "a held key");
      const pressEvery = (ms) => () => {
        for (let i = 0; i < 4; i++) {
          const start = Date.now();
          press(100, 0);
          t.mock.timers.tick(ms - (Date.now() - start));
        }
      };
      assert.equal(toggles(pressEvery(900)).length, 4, "a press every 900 ms");
      t.mock.timers.tick(1000);
      assert.equal(toggles(pressEvery(700)).length, quick, "a press every 700 ms");
    });
  }

  for (const [what, interrupt] of [
    [
      "the user stops it on the pill",
      (manager) => manager.setDictationLifecycleState("processing"),
    ],
    ["a setting changes", (manager) => manager.resetWindowsPushState()],
  ]) {
    for (const desktop of [["desktop"], ["desktop", "listener"]]) {
      const place = `GNOME, KDE and Hyprland (${desktop.join(", ")})`;
      test(`${name} on ${place}: ${what} during a hold, and the next one works`, (t) => {
        const options = { platform: "linux", mode: "push", key: "F22", plugin, desktop };
        const { manager, press, down, up, during } = makeKey(t, options);
        delete manager.isDictationProcessing;
        down();
        t.mock.timers.tick(500);
        interrupt(manager);
        t.mock.timers.tick(100);
        up();
        assert.equal(manager.winPushState, null, "no hold is left");
        manager.setDictationLifecycleState("idle");
        t.mock.timers.tick(1000);
        assert.deepEqual(
          during(() => press(1000, 1000)),
          HELD
        );
      });
    }
  }

  test(`${name} Fn on macOS: another key in the hold drops the recording`, (t) => {
    const options = { platform: "darwin", mode: "push", key: "GLOBE", plugin };
    const { keys, down, during } = makeKey(t, options);
    for (const [holdMs, last] of [
      [100, "cancel-dictation-preparation"],
      [1000, "cancel-hotkey-pressed"],
    ]) {
      const sent = during(() => {
        down();
        t.mock.timers.tick(holdMs);
        keys.emit("globe-interrupted");
        t.mock.timers.tick(1000);
        keys.emit("globe-up");
        t.mock.timers.tick(1000);
      });
      assert.equal(sent.at(-1), last);
      assert.ok(!sent.includes("stop-dictation"));
    }
  });
}

test("macOS: a plugin key does nothing while Settings waits for a hotkey", (t) => {
  for (const key of Object.keys(MAC_EVENTS)) {
    const options = { platform: "darwin", mode: "push", key, plugin: TALK };
    const { manager, down, channels } = makeKey(t, options);
    manager.hotkeyManager.isInListeningMode = () => true;
    down();
    assert.equal(manager.macCompoundPushState, null);
    assert.deepEqual(channels(), []);
    t.mock.timers.reset();
  }
});

test("macOS: Next chat on a key of our listener works while a plugin key is held", (t) => {
  const { manager, switches, channels } = makePluginManager(t, {
    mode: "push",
    platform: "darwin",
  });
  const keys = runMacListener(manager, { dictation: "F19", plugin: "GLOBE", next: "MouseButton4" });
  t.mock.timers.tick(1000);
  keys.emit("globe-down");
  t.mock.timers.tick(1000);
  keys.emit("mouse-button-down", "MouseButton4");
  keys.emit("mouse-button-up", "MouseButton4");
  assert.equal(switches.length, 1);
  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation"]);
  keys.emit("globe-up");
  assert.equal(channels().at(-1), "stop-dictation");
});

for (const [key, event] of Object.entries(MAC_EVENTS)) {
  test(`macOS ${key}: in Tap the normal key ends a recording for a plugin`, (t) => {
    const { manager, starts, record } = makePluginManager(t, { mode: "tap", platform: "darwin" });
    const keys = runMacListener(manager, { dictation: key, plugin: "F8" });
    manager.createPluginHotkeyCallback(TALK)("F8");
    record();
    keys.emit(`${event}-down`, key);
    assert.equal(starts().length, 2);
  });

  test(`macOS ${key}: a normal Hold does not end a recording for a plugin`, (t) => {
    const { manager, channels, record } = makePluginManager(t, {
      mode: "push",
      platform: "darwin",
    });
    const keys = runMacListener(manager, { dictation: key, plugin: "F8" });
    t.mock.timers.tick(1000);
    const hold = () => {
      const before = channels().length;
      keys.emit(`${event}-down`, key);
      t.mock.timers.tick(1000);
      keys.emit(`${event}-up`, key);
      return channels().slice(before);
    };
    manager.createPluginHotkeyCallback(TALK)("F8");
    record();
    assert.deepEqual(hold(), []);
    manager.setDictationLifecycleState("idle");
    assert.deepEqual(hold(), ["prepare-dictation", "start-dictation", "stop-dictation"]);
  });
}

for (const mode of ["push", "tap"]) {
  for (const platform of ["win32", "linux"]) {
    test(`Next key on ${platform}, ${mode}: both ways see a press, and it is one step`, (t) => {
      const { manager, switches, sent } = makePluginManager(t, { mode, platform });
      const keys = runKeyListener(manager, { dictation: "F21", next: "F20" });
      const shortcut = manager.createPluginHotkeyCallback(NEXT);
      for (let press = 0; press < 3; press++) {
        shortcut("F20");
        keys.emit("key-down", "F20");
        keys.emit("key-up", "F20");
      }
      assert.deepEqual(switches, [NEXT, NEXT, NEXT]);
      assert.deepEqual(sent, [], "no recording starts");
    });
  }

  for (const [name, options] of [
    ["macOS", { platform: "darwin" }],
    ["GNOME, KDE and Hyprland", { platform: "linux", nativeShortcut: true }],
    ["Windows while no key listener runs for it", {}],
  ]) {
    test(`Next key on ${name}, ${mode}: a held key is one step`, (t) => {
      const { manager, switches, sent } = makePluginManager(t, { mode, ...options });
      const shortcut = manager.createPluginHotkeyCallback(NEXT);
      for (let repeat = 0; repeat < 20; repeat++) {
        shortcut(options.nativeShortcut ? undefined : "Control+K");
        t.mock.timers.tick(90);
      }
      assert.equal(switches.length, 1);
      t.mock.timers.tick(600);
      shortcut("Control+K");
      assert.equal(switches.length, 2);
      assert.deepEqual(sent, []);
    });
  }

  for (const [event, key] of [
    ["globe", "GLOBE"],
    ["right-modifier", "RightOption"],
    ["mouse-button", "MouseButton4"],
  ]) {
    test(`Next key on macOS, ${mode}: ${key}`, (t) => {
      const { manager, switches, sent } = makePluginManager(t, { mode, platform: "darwin" });
      const keys = runMacListener(manager, { dictation: "F8", next: key });
      keys.emit(`${event}-down`, key);
      keys.emit(`${event}-down`, key);
      assert.equal(switches.length, 2);
      assert.deepEqual(sent, []);
    });
  }
}

test("the Next key does not touch a recording that runs, held or locked", (t) => {
  const { manager, switches, channels, record } = makePluginManager(t, { mode: "push" });
  const keys = runKeyListener(manager, { dictation: "F21", next: "F20" });
  const next = () => {
    keys.emit("key-down", "F20");
    keys.emit("key-up", "F20");
  };
  keys.emit("key-down", "F21");
  t.mock.timers.tick(300);
  record();
  next();
  assert.deepEqual(channels(), ["prepare-dictation", "start-dictation"]);
  keys.emit("key-up", "F21");
  assert.equal(channels().at(-1), "stop-dictation");

  manager.setDictationLifecycleState("idle");
  keys.emit("key-down", "F21");
  t.mock.timers.tick(100);
  record();
  keys.emit("key-up", "F21");
  next(); // Between the two taps.
  keys.emit("key-down", "F21");
  keys.emit("key-up", "F21");
  next();
  t.mock.timers.tick(1000);
  assert.equal(manager.winPushState.locked, true);
  assert.equal(channels().at(-1), "dictation-push-locked");
  assert.equal(switches.length, 3);
});

test("the Next key does nothing during setup and while a hotkey is picked", (t) => {
  const { manager, switches } = makePluginManager(t, { mode: "tap" });
  manager._onboardingActive = true;
  manager.pressNextTarget(NEXT);
  manager._onboardingActive = false;
  manager.hotkeyManager.isInListeningMode = () => true;
  manager.pressNextTarget(NEXT);
  assert.deepEqual(switches, []);
});

test("the plugin's page in Settings gets a new target too, also without the pill window", (t) => {
  const { manager } = makePluginManager(t, { mode: "tap" });
  const got = [];
  const webContents = { send: (...args) => got.push(args) };
  let closed = false;
  manager.controlPanelWindow = { isDestroyed: () => closed, webContents };
  manager.mainWindow = null;
  const change = { id: "t3code", pressed: true };
  manager.sendPluginTarget(change);
  closed = true;
  manager.sendPluginTarget(change);
  assert.deepEqual(got, [["plugin-target", change]]);
});

test("the Next key goes on from the target of the recording that runs", (t) => {
  const { manager, picked, starts, record } = makePluginManager(t, { mode: "push" });
  const [LATE, OTHER] = [
    { id: "c2", name: "Late" },
    { id: "c3", name: "Other" },
  ];
  manager.startWindowsPushToTalk("F22", TALK);
  // In the 60 ms before the start. Only the first one is a press of its Next key.
  manager.sendPluginTarget({ id: "t3code", pressed: true, target: OTHER });
  manager.sendPluginTarget({ id: "another", pressed: true, target: LATE });
  manager.sendPluginTarget({ id: "t3code", pressed: true, target: null });
  manager.sendPluginTarget({ id: "t3code", pressed: false, target: LATE });
  picked.target = LATE;
  t.mock.timers.tick(60);
  assert.deepEqual(starts()[0].payload.target, OTHER);
  record();
  manager.pressNextTarget(NEXT);
  assert.deepEqual(picked.from, OTHER);
  for (const state of ["processing", "idle"]) {
    if (state === "processing") delete manager.isDictationProcessing;
    manager.setDictationLifecycleState(state);
    manager.pressNextTarget(NEXT);
    assert.equal(picked.from, undefined, `${state}: from the choice for the next recording`);
  }
});

test("a press shows the pill window, and a new name of the target does not", (t) => {
  const { manager, sent, record } = makePluginManager(t, { mode: "tap" });
  const shows = [];
  manager.showDictationPanel = (options) => shows.push(options);
  manager.sendPluginTarget({ id: "t3code", pressed: false });
  assert.deepEqual(shows, []);
  manager.sendPluginTarget({ id: "t3code", pressed: true });
  record();
  manager.sendPluginTarget({ id: "t3code", pressed: true });
  assert.deepEqual(shows, [{ reposition: true }, { reposition: false }]);
  assert.deepEqual(
    sent.map(({ channel, payload }) => [channel, payload.pressed]),
    [
      ["plugin-target", false],
      ["plugin-target", true],
      ["plugin-target", true],
    ]
  );
});

// The text of the last dictation is processed, and the native key listener watches both keys.
function makeProcessing(t, { platform = "win32", mode = "push" } = {}) {
  const harness = makePluginManager(t, { mode, platform });
  const { manager } = harness;
  delete manager.isDictationProcessing;
  const { listeners } = platform === "win32" ? manager.windowsKeyManager : manager.linuxKeyManager;
  listeners.set("F21").set("F22");
  manager.setDictationLifecycleState("processing");
  // The renderer says idle when the text is ready.
  const ready = () => {
    manager.setDictationLifecycleState("idle");
    t.mock.timers.tick(60);
  };
  return { ...harness, ready, keys: runKeyListener(manager, { dictation: "F21", plugin: "F22" }) };
}

test("Hold: a key held while the text is processed starts the recording when it is ready", (t) => {
  const { manager, keys, channels, record, ready } = makeProcessing(t);
  for (let round = 0; round < 2; round++) {
    const before = channels().length;
    keys.emit("key-down", "F21");
    t.mock.timers.tick(500);
    assert.deepEqual(channels().slice(before), [], "nothing starts too early");
    ready();
    assert.deepEqual(channels().slice(before), ["prepare-dictation", "start-dictation"]);
    record();
    t.mock.timers.tick(500);
    keys.emit("key-up", "F21");
    assert.equal(channels().at(-1), "stop-dictation");
    manager.setDictationLifecycleState("processing");
  }
  const before = channels().length;
  ready();
  assert.deepEqual(channels().slice(before), [], "the key was let go");
});

for (const [name, events, starts] of [
  ["let go before the text is ready", [["key-up", "F21"]], 0],
  ["used for a Windows shortcut", [["key-cancel", "F21"]], 0],
  ["held while another key is let go", [["key-up", "F22"]], 1],
  ["held while another key is cancelled", [["key-cancel", "F22"]], 1],
]) {
  test(`Hold: a key that went down while the text is processed, ${name}`, (t) => {
    const { keys, starts: started, ready } = makeProcessing(t);
    keys.emit("key-down", "F21");
    for (const event of events) keys.emit(...event);
    ready();
    assert.equal(started().length, starts);
  });
}

test("Hold: a held key whose listener stopped does not start after a later dictation", (t) => {
  const { manager, keys, channels, record, ready } = makeProcessing(t);
  const { listeners } = manager.windowsKeyManager;
  keys.emit("key-down", "F21");
  listeners.delete("F21");
  ready();
  listeners.set("F21"); // It runs again.
  record();
  ready();
  assert.deepEqual(channels(), []);
});

test("Hold: a plugin key pressed during a normal recording starts nothing after it", (t) => {
  const { manager, keys, channels, record, ready } = makeProcessing(t);
  ready();
  record();
  keys.emit("key-down", "F22");
  manager.setDictationLifecycleState("processing");
  ready();
  assert.deepEqual(channels(), []);
});

test("Hold: a plugin key held while the text is processed keeps its plugin", (t) => {
  const { manager, keys, sent, starts, ready } = makeProcessing(t);
  keys.emit("key-down", "F22");
  ready();
  assert.deepEqual(sent[0].payload.plugin, { ...TALK, target: TARGET });
  assert.deepEqual(starts()[0].payload, { ...TALK, target: TARGET });
  assert.equal(manager._recordingSlot, TALK.slot);
});

test("Hold: with no pick, a plugin key held while the text is processed starts nothing", (t) => {
  const { keys, channels, picked, ready } = makeProcessing(t);
  picked.isMissing = true;
  keys.emit("key-down", "F22");
  assert.equal(picked.asked, 1, "the pill says it at the press");
  ready();
  assert.deepEqual([channels(), picked.asked], [[], 1]);
});

test("a key held while the text is processed starts nothing in Tap or without its listener", (t) => {
  for (const change of [
    { mode: "tap" },
    { platform: "linux" }, // There the paste waits until the keys are let go.
    { act: (manager) => manager.windowsKeyManager.listeners.delete("F21") },
    { act: (manager) => manager.resetWindowsPushState() }, // Such as a changed setting.
    { act: (manager) => manager.setHotkeyListeningMode(true) }, // Settings waits for a hotkey.
  ]) {
    const { manager, keys, channels, ready } = makeProcessing(t, change);
    manager.hotkeyManager.setListeningMode = () => {};
    keys.emit("key-down", "F21");
    change.act?.(manager);
    ready();
    assert.deepEqual(channels(), []);
    t.mock.timers.reset();
  }
});
