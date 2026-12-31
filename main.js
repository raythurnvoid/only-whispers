// Chromium picks the display backend before JS runs, so appendSwitch is too
// late — the flag has to come from a relaunch.
const { XWAYLAND_FLAG, shouldForceXWayland } = require("./src/helpers/xwayland");
const { createHotkeyRepeatGate } = require("./src/helpers/hotkeyRepeatGate");
const { shouldDisableGpuCompositing } = require("./src/helpers/linuxGpuCompositing");

if (shouldForceXWayland(process.argv)) {
  const { spawn } = require("child_process");
  spawn(process.execPath, [...process.argv.slice(1), XWAYLAND_FLAG], {
    stdio: "inherit",
    detached: true,
  }).unref();
  process.exit(0);
}

const {
  app,
  desktopCapturer,
  globalShortcut,
  BrowserWindow,
  dialog,
  ipcMain,
  session,
  systemPreferences,
} = require("electron");
const path = require("path");
const tls = require("tls");
require("dotenv").config({ path: path.join(__dirname, ".env") });

// Extend Node's TLS trust with the OS store so ws and https.get see corporate
// CAs that Chromium already trusts.
try {
  const currentCAs = tls.getCACertificates();
  const systemCAs = tls.getCACertificates("system");
  if (systemCAs?.length) {
    tls.setDefaultCACertificates([...currentCAs, ...systemCAs]);
  }
} catch (err) {
  require("./src/helpers/debugLogger").warn("System CA merge failed; using existing CA list", {
    error: err?.message,
  });
}

const VALID_CHANNELS = new Set(["development", "staging", "production"]);
const BASE_WINDOWS_APP_ID = "com.raythurnvoid.only-whispers";

function isElectronBinaryExec() {
  const execPath = (process.execPath || "").toLowerCase();
  return (
    execPath.includes("/electron.app/contents/macos/electron") ||
    execPath.endsWith("/electron") ||
    execPath.endsWith("\\electron.exe")
  );
}

function inferDefaultChannel() {
  if (process.env.NODE_ENV === "development" || process.defaultApp || isElectronBinaryExec()) {
    return "development";
  }
  return "production";
}

function resolveAppChannel() {
  const rawChannel = (
    process.env.ONLY_WHISPERS_CHANNEL ||
    process.env.VITE_ONLY_WHISPERS_CHANNEL ||
    ""
  )
    .trim()
    .toLowerCase();

  if (VALID_CHANNELS.has(rawChannel)) {
    return rawChannel;
  }

  return inferDefaultChannel();
}

const APP_CHANNEL = resolveAppChannel();
process.env.ONLY_WHISPERS_CHANNEL = APP_CHANNEL;

function configureChannelUserDataPath() {
  if (APP_CHANNEL === "production") {
    return;
  }

  const isolatedPath = path.join(app.getPath("appData"), `only-whispers-${APP_CHANNEL}`);
  app.setPath("userData", isolatedPath);
}

configureChannelUserDataPath();

// Load userData .env (contains DICTATION_KEY, API keys, etc.) early — before
// hotkey registration, which needs DICTATION_KEY before the renderer loads.
require("dotenv").config({
  path: path.join(app.getPath("userData"), ".env"),
  override: false,
});

// Chromium's Windows-only occlusion tracker misclassifies the always-on-top
// transparent pill as occluded, throttling its renderer and jittering animations.
if (process.platform === "win32") {
  app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
}

// Fix transparent window flickering on Linux: --enable-transparent-visuals requires
// the compositor to set up an ARGB visual before any windows are created.
if (process.platform === "linux") {
  app.commandLine.appendSwitch("gtk-version", "3");
  app.commandLine.appendSwitch("enable-transparent-visuals");
}

// Linux composites on the GPU except while an NVIDIA driver is loaded (#203). Anyone else whose
// transparent windows flicker can add --disable-gpu-compositing to the launcher's flags file
// (scripts/lib/linux-launcher.js).
const gpuCompositingDisabledForNvidia = shouldDisableGpuCompositing();
if (gpuCompositingDisabledForNvidia) {
  app.commandLine.appendSwitch("disable-gpu-compositing");
}

// Wayland: packaged builds use the wrapper script (scripts/afterPack.js) to
// force --ozone-platform=x11 before Electron starts. appendSwitch below is a
// best-effort fallback for unpackaged dev mode (may not take effect on E39+).
if (process.platform === "linux" && process.env.XDG_SESSION_TYPE === "wayland") {
  app.commandLine.appendSwitch("enable-features", "WaylandWindowDecorations");
}

// Set desktop filename so Wayland compositors can match windows to the .desktop entry.
// This allows XDG portals (e.g. PipeWire) to persist permissions across sessions.
if (process.platform === "linux") {
  app.setDesktopName("only-whispers.desktop");
}

// Group all windows under single taskbar entry on Windows
if (process.platform === "win32") {
  const windowsAppId =
    APP_CHANNEL === "production" ? BASE_WINDOWS_APP_ID : `${BASE_WINDOWS_APP_ID}.${APP_CHANNEL}`;
  app.setAppUserModelId(windowsAppId);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.exit(0);
}

const isLiveWindow = (window) => window && !window.isDestroyed();

// Ensure macOS menus use the proper casing for the app name
if (process.platform === "darwin" && app.getName() !== "only-whispers") {
  app.setName("only-whispers");
}

// Add global error handling for uncaught exceptions
process.on("uncaughtException", (error) => {
  console.error("Uncaught Exception:", error);
  // Don't exit the process for EPIPE errors as they're harmless
  if (error.code === "EPIPE") {
    return;
  }
  // For other errors, log and continue
  console.error("Error stack:", error.stack);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

// Import helper module classes (but don't instantiate yet - wait for app.whenReady())
const EnvironmentManager = require("./src/helpers/environment");
const WindowManager = require("./src/helpers/windowManager");
const DatabaseManager = require("./src/helpers/database");
const ClipboardManager = require("./src/helpers/clipboard");
const TrayManager = require("./src/helpers/tray");
const PluginManager = require("./src/helpers/pluginManager");
const dockManager = require("./src/helpers/dockManager");
const autoStart = require("./src/helpers/autoStart");
const IPCHandlers = require("./src/helpers/ipcHandlers");
const UpdateManager = require("./src/updater");
const GlobeKeyManager = require("./src/helpers/globeKeyManager");
const WindowsKeyManager = require("./src/helpers/windowsKeyManager");
const { startProgressLog, progress } = require("./src/helpers/dictationProgress");
const LinuxKeyManager = require("./src/helpers/linuxKeyManager");
const TextEditMonitor = require("./src/helpers/textEditMonitor");
const SelectionManager = require("./src/helpers/selectionManager");
const { PermissionGuideManager } = require("./src/helpers/permissionGuideManager");
const { i18nMain, changeLanguage } = require("./src/helpers/i18nMain");
const { ensureYdotool } = require("./src/helpers/ensureYdotool");
const sidecarRegistry = require("./src/helpers/sidecarRegistry");
const { reapStaleSidecars } = require("./src/helpers/sidecarReaper");

// Manager instances - initialized after app.whenReady()
let debugLogger = null;
let environmentManager = null;
let windowManager = null;
let hotkeyManager = null;
let databaseManager = null;
let clipboardManager = null;
let trayManager = null;
let updateManager = null;
let globeKeyManager = null;
let windowsKeyManager = null;
let linuxKeyManager = null;
let textEditMonitor = null;
let selectionManager = null;
let pluginManager = null;
let ipcHandlers = null;
let globeKeyAlertShown = false;
let macAccessibilityFeaturesReady = false;
let startMacAccessibilityFeatures = null;

// Set up PATH for production builds to find system tools (ffmpeg)
function setupProductionPath() {
  if (process.platform === "darwin" && process.env.NODE_ENV !== "development") {
    const commonPaths = [
      "/usr/local/bin",
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ];

    const currentPath = process.env.PATH || "";
    const pathsToAdd = commonPaths.filter((p) => !currentPath.includes(p));

    if (pathsToAdd.length > 0) {
      process.env.PATH = `${currentPath}:${pathsToAdd.join(":")}`;
    }
  }
}

// Phase 1: Initialize managers + IPC handlers before window content loads
// Best-effort cleanup of the orphaned portal restore-token file older builds wrote. See PR #904.
const LINUX_RESTORE_TOKEN_FILENAME = ".linux-system-audio-restore-token.json";

function cleanupOrphanedLinuxRestoreToken() {
  if (process.platform !== "linux") return;
  try {
    const fs = require("fs");
    fs.unlinkSync(path.join(app.getPath("userData"), LINUX_RESTORE_TOKEN_FILENAME));
  } catch {}
}

function syncAutoStartEntry() {
  try {
    if (autoStart.syncAutoStartEntry()) {
      debugLogger.info("Re-pointed the launch-at-login entry at the current executable");
    }
  } catch (error) {
    debugLogger.warn("Failed to sync the launch-at-login entry", { error: error?.message });
  }
}

// Reading the login item touches the OS, and failing to answer "did the session
// start us?" must not stop the app from starting at all. Falling back to false
// just shows the window, which is what every launch did before.
function wasLaunchedAtLoginHidden() {
  try {
    return autoStart.wasLaunchedAtLoginHidden();
  } catch (error) {
    if (debugLogger) debugLogger.warn("Failed to detect a login launch", { error: error?.message });
    return false;
  }
}

// Native, so no page can click it.
async function confirmPluginTurnOn({ name, folder }) {
  const { response } = await dialog.showMessageBox(windowManager.controlPanelWindow, {
    type: "warning",
    buttons: [i18nMain.t("common.cancel"), i18nMain.t("plugins.turnOn")],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: i18nMain.t("plugins.dialog.title", { name }),
    detail: [
      i18nMain.t("plugins.dialog.rights"),
      i18nMain.t("plugins.dialog.text"),
      i18nMain.t("plugins.dialog.folder", { folder }),
    ].join("\n\n"),
  });
  return response === 1;
}

function initializeCoreManagers() {
  setupProductionPath();

  debugLogger = require("./src/helpers/debugLogger");
  debugLogger.ensureFileLogging();
  if (process.platform === "linux") {
    // The compositing mode is settled once the GPU process has reported its info; a GPU
    // process crash can still drop it to software later, logged below.
    app
      .getGPUInfo("basic")
      .catch(() => {})
      .then(() => {
        debugLogger.info("Linux GPU compositing", {
          status: app.getGPUFeatureStatus().gpu_compositing,
          disabledForNvidia: gpuCompositingDisabledForNvidia,
        });
      });
  }
  app.on("child-process-gone", (_event, details) => {
    if (details.type !== "GPU") return;
    debugLogger.warn("GPU process gone", { reason: details.reason, exitCode: details.exitCode });
  });
  environmentManager = new EnvironmentManager();
  const uiLanguage = environmentManager.getUiLanguage(app.getLocale());
  changeLanguage(uiLanguage);
  debugLogger.refreshLogLevel();

  startProgressLog(app.getPath("userData"));
  windowManager = new WindowManager();
  hotkeyManager = windowManager.hotkeyManager;
  databaseManager = new DatabaseManager();
  clipboardManager = new ClipboardManager();
  updateManager = new UpdateManager();
  updateManager.setWindowManager(windowManager);
  // Settings can check for updates as soon as the control panel opens.
  updateManager.start();
  windowsKeyManager = new WindowsKeyManager();
  linuxKeyManager = new LinuxKeyManager();
  textEditMonitor = new TextEditMonitor();
  selectionManager = new SelectionManager({ clipboardManager, textEditMonitor });
  cleanupOrphanedLinuxRestoreToken();
  syncAutoStartEntry();
  windowManager.textEditMonitor = textEditMonitor;
  windowManager.selectionManager = selectionManager;
  windowManager.windowsKeyManager = windowsKeyManager;
  windowManager.linuxKeyManager = linuxKeyManager;
  windowManager.permissionGuide = new PermissionGuideManager(windowManager);
  if (process.platform === "linux") {
    windowManager.hotkeyManager.nativeListenerProbe = () => linuxKeyManager.checkAvailability();
  } else if (process.platform === "win32") {
    windowManager.hotkeyManager.nativeListenerProbe = () => windowsKeyManager.checkAvailability();
  }

  pluginManager = new PluginManager(app.getPath("userData"), {
    hotkeyManager,
    windowManager,
    confirmTurnOn: confirmPluginTurnOn,
    // Not "hotkey-changed": that would cut a normal dictation that runs now.
    onHotkeysChanged: () => {
      windowManager.reconcileNativeKeyListeners();
      hotkeyManager.emit("plugin-hotkeys-changed");
    },
    onFilesChanged: async (name) => {
      // At a start the pill stays hidden until the page has checked the microphone.
      while (windowManager._onboardingActive) await new Promise((r) => setTimeout(r, 500));
      if (isLiveWindow(windowManager.mainWindow)) {
        windowManager.mainWindow.webContents.send("plugin-files-changed", name);
      }
    },
  });
  windowManager.pluginManager = pluginManager;
  sidecarRegistry.register("plugins", () => pluginManager.stopAll());

  // IPC handlers must be registered before window content loads
  ipcHandlers = new IPCHandlers({
    environmentManager,
    databaseManager,
    clipboardManager,
    windowManager,
    updateManager,
    windowsKeyManager,
    linuxKeyManager,
    textEditMonitor,
    selectionManager,
    pluginManager,
    getTrayManager: () => trayManager,
  });
  sidecarRegistry.register("phone-dictation", () => ipcHandlers.shutdownPhoneDictation());
}

// Phase 2: Non-critical setup after windows are visible
function initializeDeferredManagers() {
  ensureYdotool().catch((err) => {
    require("./src/helpers/debugLogger").warn(
      "ydotool setup error",
      { error: err?.message },
      "clipboard"
    );
  });
  if (process.platform !== "darwin") {
    clipboardManager.preWarmAccessibility();
  }
  trayManager = new TrayManager();
  globeKeyManager = new GlobeKeyManager({
    // Lets the listener put the user's macOS Globe action back after a crash.
    preferenceStatePath: path.join(app.getPath("userData"), "globe-preference-state.json"),
  });

  if (process.platform === "darwin") {
    globeKeyManager.on("error", (error) => {
      if (globeKeyAlertShown) {
        return;
      }
      globeKeyAlertShown = true;

      const detailLines = [
        error?.message || i18nMain.t("startup.globeHotkey.details.unknown"),
        i18nMain.t("startup.globeHotkey.details.fallback"),
      ];

      if (process.env.NODE_ENV === "development") {
        detailLines.push(i18nMain.t("startup.globeHotkey.details.devHint"));
      } else {
        detailLines.push(i18nMain.t("startup.globeHotkey.details.reinstallHint"));
      }

      dialog.showMessageBox({
        type: "warning",
        title: i18nMain.t("startup.globeHotkey.title"),
        message: i18nMain.t("startup.globeHotkey.message"),
        detail: detailLines.join("\n\n"),
      });
    });
  }
}

// Startup restores the saved activation mode before any hotkey registers. Desktop
// backends (GNOME, KDE, Hyprland) register the saved hotkey a moment later, in
// this mode, so check that hotkey rather than the provisional default it
// replaces: a supported Hold is kept and an unsupported one becomes Tap before
// registration. Elsewhere, check the hotkey that registered. This is a runtime
// fallback, not a change to the user's saved preference: the next launch retries it.
async function dropUnsupportedStartupHold() {
  if (windowManager.getActivationMode() !== "push") return;
  const manager = windowManager.hotkeyManager;
  const hotkey = manager.isUsingNativeShortcut()
    ? await manager.getSavedDictationHotkey()
    : manager.getCurrentHotkey();
  if (!manager.supportsPushToTalk(hotkey)) await useTapThisSession();
}

async function useTapThisSession() {
  const changed = await windowManager.setActivationModeCache("tap");
  if (changed) {
    for (const browserWindow of BrowserWindow.getAllWindows()) {
      if (!browserWindow.isDestroyed()) {
        browserWindow.webContents.send("setting-updated", {
          key: "activationMode",
          value: "tap",
        });
      }
    }
  }
}

// GNOME refused Hold, or the Linux key listener that Hold needs stopped.
function dropLostHold() {
  if (windowManager.getActivationMode() !== "push") return;
  useTapThisSession()
    .then(() => {
      windowManager.resetWindowsPushState();
      windowManager.reconcileNativeKeyListeners();
    })
    .catch((err) => {
      debugLogger.warn("Failed to change Hold to Tap", { error: err.message }, "hotkey");
    });
}

// A desktop backend that cannot register falls back to globalShortcut after the
// first check, and globalShortcut may still be reading the saved hotkey, so
// check again once that registration settles.
async function checkStartupHold() {
  windowManager.hotkeyManager.once("hotkey-loaded", () => {
    dropUnsupportedStartupHold().catch((err) => {
      debugLogger.warn("[HotkeyManager] Startup activation mode recheck failed", {
        error: err.message,
      });
    });
  });
  await dropUnsupportedStartupHold();
}

// Main application startup
async function startApp() {
  // Await so a stale sidecar is confirmed dead before new ones can spawn and
  // contend for its port or storage lock.
  await reapStaleSidecars();
  const localModel = require("./src/helpers/localModel");
  if (process.platform === "win32" && process.arch === "x64") {
    sidecarRegistry.register("gpu-speech", localModel.stopGpuSpeech);
    sidecarRegistry.register("gpu-speech-v2", localModel.stopEnglishGpuSpeech);
    localModel.upgradeGpuSpeech().catch((error) => {
      debugLogger.warn("GPU speech upgrade failed", { error: error.message }, "gpu-speech");
    });
  }
  sidecarRegistry.register("local-cleanup", localModel.stopLocalCleanup);
  localModel
    .startLocalCleanup(
      (quietMs) =>
        windowManager?.isDictationActive(quietMs) ||
        (quietMs && ipcHandlers?.phoneDictation.isDictationActive(quietMs))
    )
    .catch((error) => {
      debugLogger.warn("Local cleanup startup failed", { error: error.message }, "local-cleanup");
    });

  // Phase 1: Core managers + IPC handlers before windows
  initializeCoreManagers();
  await environmentManager.init();

  await windowManager.setActivationModeCache(environmentManager.getActivationMode());
  windowManager.setPanelStartPosition(environmentManager.getPanelStartPosition());

  let activationModeChangeQueue = Promise.resolve();
  ipcMain.on("activation-mode-changed", (_event, mode) => {
    activationModeChangeQueue = activationModeChangeQueue
      .then(async () => {
        const success = await windowManager.setActivationModeCache(mode);
        const effectiveMode = windowManager.getActivationMode();
        if (success) {
          environmentManager.saveActivationMode(effectiveMode);
        } else {
          for (const browserWindow of BrowserWindow.getAllWindows()) {
            if (!browserWindow.isDestroyed()) {
              browserWindow.webContents.send("setting-updated", {
                key: "activationMode",
                value: effectiveMode,
              });
            }
          }
        }
        windowManager.resetWindowsPushState();
        windowManager.reconcileNativeKeyListeners();
      })
      .catch((err) => {
        debugLogger.error("Failed to change activation mode", { error: err.message }, "hotkey");
      });
  });

  ipcMain.on("panel-start-position-changed", (_event, position) => {
    windowManager.setPanelStartPosition(position);
    environmentManager.savePanelStartPosition(position);
  });

  dockManager.init();

  // In development, wait for Vite dev server to be ready
  if (process.env.NODE_ENV === "development") {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  // Create windows FIRST so the user sees UI as soon as possible.
  // A login launch goes to the tray whatever the preference says: the user asked
  // the OS to start us, not to put a window in front of them at every login.
  const launchedHidden = wasLaunchedAtLoginHidden();
  const startMinimized = environmentManager.getStartMinimized() || launchedHidden;
  if (debugLogger) debugLogger.info("Start minimized", { enabled: startMinimized, launchedHidden });
  windowManager.startedMinimized = startMinimized;
  await windowManager.createMainWindow();
  await checkStartupHold();
  if (!startMinimized) {
    await windowManager.createControlPanelWindow();
  }

  await hotkeyManager.hyprlandRegistrationReady;

  // Set up voice agent hotkey (dictation routed straight to the dictation
  // agent, bypassing cleanup). Tap-only slots gate autorepeat like the
  // dictation toggle does.
  const isVoiceAgentPress = createHotkeyRepeatGate();
  const voiceAgentHotkeyCallback = () => {
    if (!isVoiceAgentPress()) return;
    windowManager.sendToggleVoiceAgent();
  };
  windowManager._voiceAgentHotkeyCallback = voiceAgentHotkeyCallback;
  // The voice assistant is hidden in this release, so a hotkey saved by an older
  // build is not registered: it would open a panel the user can't turn off.

  // Optional hotkey that pastes the newest transcript into the focus.
  const isPasteLastPress = createHotkeyRepeatGate();
  const pasteLastHotkeyCallback = () => {
    if (!isPasteLastPress()) return;
    windowManager.sendPasteLastTranscript();
  };
  windowManager._pasteLastHotkeyCallback = pasteLastHotkeyCallback;
  const savedPasteLastKey = environmentManager.getPasteLastKey() || "";
  if (savedPasteLastKey) {
    const result = await hotkeyManager.registerSlot(
      "pasteLast",
      savedPasteLastKey,
      pasteLastHotkeyCallback
    );
    if (!result.success) {
      debugLogger.warn(
        "Failed to restore paste last hotkey",
        { hotkey: savedPasteLastKey },
        "hotkey"
      );
    }
    hotkeyManager.notifyRestoreFailures(savedPasteLastKey, result);
  }

  pluginManager
    .restore()
    .catch((error) => {
      debugLogger.warn("Failed to restore plugins", { error: error.message }, "plugins");
    })
    .finally(() => hotkeyManager.setPluginKeysReady());
  void ipcHandlers.phoneDictation.start();

  // Phase 2: Initialize remaining managers after windows are visible
  initializeDeferredManagers();
  // The spell check behind the field context's English check and the paste
  // fit. Building it blocks the main process for about 0.2 s, so it loads
  // while the app is idle after startup, never during a dictation.
  setTimeout(() => {
    try {
      require("./src/utils/correctionLearner").getSpellCheck();
    } catch (error) {
      debugLogger.warn("Spell check failed to load", { error: error.message });
    }
  }, 5000);
  if (process.platform === "darwin") {
    // Restore a Globe preference marker left by a crash without starting any
    // Accessibility-protected event monitors during onboarding.
    await globeKeyManager.restoreLeftoverSystemPreference();
  }

  if (process.platform === "win32") {
    const nircmdStatus = clipboardManager.getNircmdStatus();
    debugLogger.debug("Windows paste tool status", nircmdStatus);
  }

  trayManager.setWindows(windowManager.mainWindow, windowManager.controlPanelWindow);
  trayManager.setWindowManager(windowManager);
  trayManager.setCreateControlPanelCallback(() => windowManager.createControlPanelWindow());
  await trayManager.createTray();

  if (process.platform === "darwin") {
    const { isGlobeLikeHotkey, isMouseButtonHotkey } = require("./src/helpers/hotkeyManager");
    let globeKeyDownTime = 0;
    let globeKeyIsRecording = false;
    let globeLastStopTime = 0;
    const MIN_HOLD_DURATION_MS = 150;
    const POST_STOP_COOLDOWN_MS = 300;

    // This listener also reports the release of these keys, so Hold works with them.
    const pressPluginHotkey = (key) => {
      if (hotkeyManager.isInListeningMode()) return;
      const plugin = hotkeyManager.findPluginByHotkey(key);
      if (plugin?.type === "next-target") windowManager.pressNextTarget(plugin);
      else if (plugin && windowManager.getActivationMode() === "push") {
        if (Date.now() - windowManager.macPushEndedAt < POST_STOP_COOLDOWN_MS) return;
        windowManager.startMacCompoundPushToTalk(key, plugin);
      } else if (plugin) windowManager.sendToggleDictation(key, plugin);
    };

    globeKeyManager.on("globe-down", async () => {
      const currentHotkey = hotkeyManager.getCurrentHotkey && hotkeyManager.getCurrentHotkey();
      const mainWindowLive = isLiveWindow(windowManager.mainWindow);
      debugLogger?.debug("[Globe] globe-down received", {
        currentHotkey,
        mainWindowLive,
        activationMode: mainWindowLive ? windowManager.getActivationMode() : "n/a",
      });

      // Forward to control panel for hotkey capture
      if (isLiveWindow(windowManager.controlPanelWindow)) {
        windowManager.controlPanelWindow.webContents.send("globe-key-pressed");
      }

      // Handle dictation if Globe/Fn is one of the dictation hotkeys
      const dictationUsesGlobe = hotkeyManager.getSlotHotkeys("dictation").some(isGlobeLikeHotkey);
      if (dictationUsesGlobe) {
        if (mainWindowLive && windowManager.isDictationProcessing()) {
          debugLogger?.debug("[Globe] Ignored — dictation processing");
        } else if (mainWindowLive) {
          // Capture target app PID BEFORE showing the overlay
          if (textEditMonitor) textEditMonitor.captureTargetPid();
          const activationMode = windowManager.getActivationMode();
          if (activationMode === "push") {
            if (windowManager.isOtherHotkeyRecording()) return;
            const now = Date.now();
            if (now - globeLastStopTime < POST_STOP_COOLDOWN_MS) {
              debugLogger?.debug("[Globe] Ignored — cooldown active");
              return;
            }
            windowManager.showDictationPanel();
            windowManager.sendPrepareDictation({ hotkeyAt: now });
            const pressTime = now;
            globeKeyDownTime = pressTime;
            globeKeyIsRecording = false;
            setTimeout(async () => {
              if (globeKeyDownTime === pressTime && !globeKeyIsRecording) {
                globeKeyIsRecording = true;
                debugLogger?.debug("[Globe] Starting dictation (push hold)");
                windowManager.sendStartDictation();
              }
            }, MIN_HOLD_DURATION_MS);
          } else {
            windowManager.sendToggleDictation();
          }
        } else {
          debugLogger?.debug("[Globe] Ignored — mainWindow not live");
        }
      }

      // Check voice agent slot for Globe/Fn key
      const voiceAgentUsesGlobe = hotkeyManager
        .getSlotHotkeys("voiceAgent")
        .some(isGlobeLikeHotkey);
      if (voiceAgentUsesGlobe) {
        windowManager.sendToggleVoiceAgent();
      }
      const pasteLastUsesGlobe = hotkeyManager.getSlotHotkeys("pasteLast").some(isGlobeLikeHotkey);
      if (pasteLastUsesGlobe) {
        windowManager.sendPasteLastTranscript();
      }
      pressPluginHotkey("GLOBE");
      pressPluginHotkey("Fn");
      if (!voiceAgentUsesGlobe && !pasteLastUsesGlobe && !dictationUsesGlobe) {
        debugLogger?.debug("[Globe] Ignored — hotkey is not GLOBE", { currentHotkey });
      }
    });

    globeKeyManager.on("globe-up", async () => {
      debugLogger?.debug("[Globe] globe-up received", { wasRecording: globeKeyIsRecording });

      // Forward to control panel for hotkey capture (Fn key released)
      if (isLiveWindow(windowManager.controlPanelWindow)) {
        windowManager.controlPanelWindow.webContents.send("globe-key-released");
      }

      if (hotkeyManager.getSlotHotkeys("dictation").some(isGlobeLikeHotkey)) {
        const activationMode = windowManager.getActivationMode();
        if (activationMode === "push") {
          if (globeKeyDownTime === 0 && !globeKeyIsRecording) {
            // The press was ignored (dictation was processing); releasing it
            // must not cancel preparation or hide the thinking pill.
            debugLogger?.debug("[Globe] Release without a registered press — ignored");
          } else {
            globeKeyDownTime = 0;
            globeLastStopTime = Date.now();
            if (globeKeyIsRecording) {
              globeKeyIsRecording = false;
              debugLogger?.debug("[Globe] Stopping dictation (push release)");
              windowManager.sendStopDictation();
            } else {
              windowManager.sendCancelDictationPreparation();
              windowManager.hideDictationPanel();
            }
          }
        }
      }

      // Fn release also stops a plugin's Fn, and compound push-to-talk for Fn+F-key hotkeys
      windowManager.handleMacPushModifierUp("fn");
    });

    // Another key was pressed while Fn was held — user is using Fn as a
    // navigation modifier (Fn+Arrow → Home, Fn+Backspace → Forward Delete, etc.).
    // Cancel any bare-Fn push-to-talk in progress instead of transcribing noise.
    // Only the bare-Fn path uses globeKeyDownTime/globeKeyIsRecording, so compound
    // Fn-hotkey push-to-talk and tap mode are untouched.
    globeKeyManager.on("globe-interrupted", () => {
      windowManager.handleMacPushModifierUp("fn", { cancel: true }); // The same for a plugin's Fn.
      if (globeKeyDownTime === 0 && !globeKeyIsRecording) {
        return;
      }
      const wasRecording = globeKeyIsRecording;
      debugLogger?.debug("[Globe] Fn+key interrupted push-to-talk", { wasRecording });
      globeKeyDownTime = 0;
      globeKeyIsRecording = false;
      globeLastStopTime = Date.now();
      if (wasRecording) {
        windowManager.sendCancelDictation();
      } else {
        windowManager.sendCancelDictationPreparation();
        windowManager.hideDictationPanel();
      }
    });

    globeKeyManager.on("modifier-up", (modifier) => {
      if (windowManager?.handleMacPushModifierUp) {
        windowManager.handleMacPushModifierUp(modifier);
      }
    });

    // Right-side single modifier handling (e.g., RightOption as hotkey)
    let rightModDownTime = 0;
    let rightModIsRecording = false;
    let rightModLastStopTime = 0;
    let rightModActiveKey = null;

    globeKeyManager.on("right-modifier-down", async (modifier) => {
      // Check voice agent slot for right-modifier
      if (hotkeyManager.slotHasHotkey("voiceAgent", modifier)) {
        windowManager.sendToggleVoiceAgent();
      }
      if (hotkeyManager.slotHasHotkey("pasteLast", modifier)) {
        windowManager.sendPasteLastTranscript();
      }
      pressPluginHotkey(modifier);

      if (!hotkeyManager.slotHasHotkey("dictation", modifier)) return;
      if (!isLiveWindow(windowManager.mainWindow)) return;
      if (windowManager.isDictationProcessing()) return;

      const activationMode = windowManager.getActivationMode();
      if (textEditMonitor) textEditMonitor.captureTargetPid();
      if (activationMode === "push") {
        if (windowManager.isOtherHotkeyRecording()) return;
        if (rightModActiveKey && rightModActiveKey !== modifier) return;
        const now = Date.now();
        if (now - rightModLastStopTime < POST_STOP_COOLDOWN_MS) return;
        windowManager.showDictationPanel();
        windowManager.sendPrepareDictation({ hotkeyAt: now });
        const pressTime = now;
        rightModActiveKey = modifier;
        rightModDownTime = pressTime;
        rightModIsRecording = false;
        setTimeout(() => {
          if (rightModDownTime === pressTime && !rightModIsRecording) {
            rightModIsRecording = true;
            windowManager.sendStartDictation();
          }
        }, MIN_HOLD_DURATION_MS);
      } else {
        windowManager.sendToggleDictation();
      }
    });

    globeKeyManager.on("right-modifier-up", async (modifier) => {
      if (hotkeyManager.slotHasHotkey("dictation", modifier)) {
        if (!isLiveWindow(windowManager.mainWindow)) return;

        const activationMode = windowManager.getActivationMode();
        if (activationMode === "push" && (!rightModActiveKey || rightModActiveKey === modifier)) {
          if (rightModDownTime === 0 && !rightModIsRecording) {
            // The press was ignored (dictation was processing); releasing it
            // must not cancel preparation or hide the thinking pill.
            debugLogger?.debug("[RightMod] Release without a registered press — ignored");
          } else {
            rightModActiveKey = null;
            rightModDownTime = 0;
            rightModLastStopTime = Date.now();
            if (rightModIsRecording) {
              rightModIsRecording = false;
              windowManager.sendStopDictation();
            } else {
              windowManager.sendCancelDictationPreparation();
              windowManager.hideDictationPanel();
            }
          }
        }
      }

      const rightModToBase = {
        RightCommand: "command",
        RightOption: "option",
        RightControl: "control",
        RightShift: "shift",
      };
      const baseMod = rightModToBase[modifier];
      if (baseMod && windowManager?.handleMacPushModifierUp) {
        windowManager.handleMacPushModifierUp(baseMod);
      }
    });

    const syncMacNativeHotkeyConfiguration = () => {
      globeKeyManager.setConfiguration(
        hotkeyManager.getMacNativeListenerConfig([...hotkeyManager.slots.keys()])
      );
    };

    // Mouse Button 4/5 handling (e.g., Logitech MX Master side buttons)
    let mouseButtonDownTime = 0;
    let mouseButtonIsRecording = false;
    let mouseButtonLastStopTime = 0;
    let mouseButtonActiveButton = null;

    globeKeyManager.on("mouse-button-down", async (button) => {
      if (hotkeyManager.isInListeningMode && hotkeyManager.isInListeningMode()) return;
      if (!isMouseButtonHotkey(button)) return;

      if (hotkeyManager.slotHasHotkey("voiceAgent", button)) {
        windowManager.sendToggleVoiceAgent();
      }
      if (hotkeyManager.slotHasHotkey("pasteLast", button)) {
        windowManager.sendPasteLastTranscript();
      }
      pressPluginHotkey(button);

      if (!hotkeyManager.slotHasHotkey("dictation", button)) return;
      if (!isLiveWindow(windowManager.mainWindow)) return;
      if (windowManager.isDictationProcessing()) return;

      const activationMode = windowManager.getActivationMode();
      if (textEditMonitor) textEditMonitor.captureTargetPid();

      if (activationMode === "push") {
        if (windowManager.isOtherHotkeyRecording()) return;
        if (mouseButtonActiveButton && mouseButtonActiveButton !== button) return;
        const now = Date.now();
        if (now - mouseButtonLastStopTime < POST_STOP_COOLDOWN_MS) return;
        windowManager.showDictationPanel();
        windowManager.sendPrepareDictation({ hotkeyAt: now });
        const pressTime = now;
        mouseButtonActiveButton = button;
        mouseButtonDownTime = pressTime;
        mouseButtonIsRecording = false;
        setTimeout(() => {
          if (mouseButtonDownTime === pressTime && !mouseButtonIsRecording) {
            mouseButtonIsRecording = true;
            windowManager.sendStartDictation();
          }
        }, MIN_HOLD_DURATION_MS);
      } else {
        windowManager.sendToggleDictation();
      }
    });

    globeKeyManager.on("mouse-button-up", async (button) => {
      if (hotkeyManager.isInListeningMode && hotkeyManager.isInListeningMode()) return;
      if (!isMouseButtonHotkey(button)) return;
      windowManager.handleMacPushModifierUp(button); // For a plugin.

      if (!hotkeyManager.slotHasHotkey("dictation", button)) return;
      if (!isLiveWindow(windowManager.mainWindow)) return;

      const activationMode = windowManager.getActivationMode();
      if (
        activationMode === "push" &&
        (!mouseButtonActiveButton || mouseButtonActiveButton === button)
      ) {
        if (mouseButtonDownTime === 0 && !mouseButtonIsRecording) {
          // The press was ignored (dictation was processing); releasing it
          // must not cancel preparation or hide the thinking pill.
          debugLogger?.debug("[MouseButton] Release without a registered press — ignored");
        } else {
          mouseButtonActiveButton = null;
          mouseButtonDownTime = 0;
          mouseButtonLastStopTime = Date.now();
          if (mouseButtonIsRecording) {
            mouseButtonIsRecording = false;
            windowManager.sendStopDictation();
          } else {
            windowManager.sendCancelDictationPreparation();
            windowManager.hideDictationPanel();
          }
        }
      }
    });

    // If accessibility is missing, notify the normal control panel after the
    // protected macOS features have started. During onboarding the permissions
    // screen owns this guidance, so its event has no ControlPanel listener.
    const checkAndNotifyAccessibility = () => {
      if (!systemPreferences.isTrustedAccessibilityClient(false)) {
        debugLogger.info("[Accessibility] macOS accessibility not trusted — notifying renderers");
        if (isLiveWindow(windowManager.controlPanelWindow)) {
          windowManager.controlPanelWindow.webContents.send("accessibility-missing");
        }
      }
    };

    let accessibilityFeaturesStarted = false;
    startMacAccessibilityFeatures = () => {
      if (accessibilityFeaturesStarted) return;
      accessibilityFeaturesStarted = true;
      clipboardManager.preWarmAccessibility();
      syncMacNativeHotkeyConfiguration();
      globeKeyManager.start();
      setTimeout(checkAndNotifyAccessibility, 3000);
    };

    if (macAccessibilityFeaturesReady) {
      startMacAccessibilityFeatures();
    }

    hotkeyManager.on("hotkey-loaded", syncMacNativeHotkeyConfiguration);
    hotkeyManager.on("plugin-hotkeys-changed", syncMacNativeHotkeyConfiguration);

    ipcMain.on("hotkey-listening-mode-changed", (_event, enabled) => {
      if (enabled) {
        startMacAccessibilityFeatures();
        // Let mouse buttons through so they can be captured, but keep macOS's
        // Globe action down so choosing Globe cannot flash the emoji viewer.
        globeKeyManager.setConfiguration({ mouseButtons: [], suppressGlobeAction: true });
      } else {
        syncMacNativeHotkeyConfiguration();
      }
    });

    // Reset native key state when hotkey changes
    ipcMain.on("hotkey-changed", (_event, _newHotkey) => {
      globeKeyDownTime = 0;
      globeKeyIsRecording = false;
      globeLastStopTime = 0;
      rightModDownTime = 0;
      rightModIsRecording = false;
      rightModLastStopTime = 0;
      mouseButtonDownTime = 0;
      mouseButtonIsRecording = false;
      mouseButtonLastStopTime = 0;
      syncMacNativeHotkeyConfiguration();
    });
  }

  // Windows and Linux share the same native low-level key listener model: one hook
  // process per watched key (Electron globalShortcut can't see modifier-only or
  // right-side-modifier combos), routed to the owning slot here. macOS is handled
  // separately above via globeKeyManager.
  if (process.platform === "win32" || process.platform === "linux") {
    const isWindows = process.platform === "win32";
    const nativeKeyManager = isWindows ? windowsKeyManager : linuxKeyManager;
    debugLogger.debug("[Push-to-Talk] Native key listener setup starting");

    // Dictation and plugins support push-to-talk and need the overlay window; the other
    // slots drive other windows (matching their globalShortcut callbacks and macOS).
    const isDictationKey = (key) =>
      hotkeyManager.slotHasHotkey("dictation", key) ||
      hotkeyManager.findPluginByHotkey(key)?.type === "dictation";
    const dispatchNativeKeyDown = (key) => {
      const plugin = hotkeyManager.findPluginByHotkey(key);
      if (plugin?.type === "next-target") {
        windowManager.pressNextTarget(plugin);
        return;
      }
      if (isDictationKey(key)) {
        progress("shortcut-down");
        if (!isLiveWindow(windowManager.mainWindow)) return;
        if (windowManager.getActivationMode() === "push") {
          windowManager.startWindowsPushToTalk(key, plugin);
        } else {
          windowManager.sendToggleDictation(key, plugin);
        }
        return;
      }
      if (hotkeyManager.slotHasHotkey("voiceAgent", key)) {
        windowManager.sendToggleVoiceAgent();
      }
      if (hotkeyManager.slotHasHotkey("pasteLast", key)) {
        windowManager.sendPasteLastTranscript();
      }
    };

    // Only dictation and plugin keys drive push-to-talk, so only their key-up matters.
    const dispatchNativeKeyUp = (key) => {
      if (!isDictationKey(key)) return;
      progress("shortcut-up");
      windowManager.handleWindowsPushKeyUp(key);
    };

    nativeKeyManager.on("key-down", dispatchNativeKeyDown);
    nativeKeyManager.on("key-up", dispatchNativeKeyUp);
    nativeKeyManager.on("key-cancel", (key) => {
      if (isDictationKey(key)) windowManager.cancelWindowsShortcut(key);
    });

    nativeKeyManager.on("error", (error) => {
      debugLogger.warn("[Push-to-Talk] Native key listener error", { error: error.message });
      if (isWindows && isLiveWindow(windowManager.mainWindow)) {
        windowManager.mainWindow.webContents.send("windows-ptt-unavailable", {
          reason: "error",
          message: error.message,
        });
      }
      if (hotkeyManager.reliesOnLinuxKeyListener()) dropLostHold();
    });

    nativeKeyManager.on("unavailable", () => {
      debugLogger.debug(
        "[Push-to-Talk] Native key listener unavailable - falling back to toggle mode"
      );
      if (isWindows && isLiveWindow(windowManager.mainWindow)) {
        windowManager.mainWindow.webContents.send("windows-ptt-unavailable", {
          reason: "binary_not_found",
          message: i18nMain.t("windows.pttUnavailable"),
        });
      }
    });

    nativeKeyManager.on("ready", () => {
      debugLogger.debug("[Push-to-Talk] Native key listener ready and listening");
    });

    if (!isWindows) {
      nativeKeyManager.on("permission-denied", () => {
        debugLogger.warn(
          "[Push-to-Talk] Linux key listener has no permission to access input devices"
        );
        // GNOME, KDE and Hyprland run this listener only as a spare release
        // source in Hold; their own shortcut still presses and releases.
        if (!hotkeyManager.reliesOnLinuxKeyListener()) return;
        dropLostHold();
        // Settings owns the toast and the setup box, and it renders in the
        // control panel, not the pill this event used to reach.
        for (const browserWindow of BrowserWindow.getAllWindows()) {
          if (!browserWindow.isDestroyed()) {
            browserWindow.webContents.send("linux-ptt-permission-denied");
          }
        }
      });
    }

    const STARTUP_DELAY_MS = 3000;
    setTimeout(() => windowManager.reconcileNativeKeyListeners(), STARTUP_DELAY_MS);
    hotkeyManager.on("plugin-hotkeys-changed", () => windowManager.reconcileNativeKeyListeners());
    hotkeyManager.on("hold-lost", dropLostHold);

    ipcMain.on("hotkey-changed", () => {
      windowManager.resetWindowsPushState();
      windowManager.reconcileNativeKeyListeners();
    });
  }
}

ipcMain.on("mac-accessibility-features-ready", () => {
  if (process.platform !== "darwin") return;
  macAccessibilityFeaturesReady = true;
  startMacAccessibilityFeatures?.();
});

// App event handlers
if (gotSingleInstanceLock) {
  app.on("second-instance", async () => {
    await app.whenReady();
    if (!windowManager) {
      return;
    }

    if (isLiveWindow(windowManager.controlPanelWindow)) {
      windowManager.showControlPanel();
      if (windowManager.controlPanelWindow.webContents.isCrashed()) {
        windowManager.loadControlPanel();
      }
    } else {
      windowManager.createControlPanelWindow();
    }

    if (isLiveWindow(windowManager.mainWindow)) {
      windowManager.enforceMainWindowOnTop();
    } else {
      windowManager.createMainWindow();
    }
  });

  app
    .whenReady()
    .then(() => {
      // On Linux, --enable-transparent-visuals requires a short delay before creating
      // windows to allow the compositor to set up the ARGB visual correctly.
      // Without this delay, transparent windows flicker on both X11 and Wayland.
      const delay = process.platform === "linux" ? 300 : 0;
      return new Promise((resolve) => setTimeout(resolve, delay));
    })
    .then(() => {
      if (process.platform === "win32") {
        session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
          // Only the loopback audio track is used; the video source is
          // discarded by the renderer, so skip thumbnail generation.
          desktopCapturer
            .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
            .then((sources) => {
              if (sources.length > 0) {
                callback({ video: sources[0], audio: "loopback" });
              } else {
                callback(null);
              }
            })
            .catch((error) => {
              console.error("Display media request failed:", error);
              callback(null);
            });
        });
      }

      startApp().catch((error) => {
        console.error("Failed to start app:", error);
        dialog.showErrorBox(
          i18nMain.t("startup.error.title"),
          i18nMain.t("startup.error.message", { error: error.message })
        );
        app.exit(1);
      });
    });

  app.on("window-all-closed", () => {
    // Don't quit on macOS when all windows are closed
    // The app should stay in the dock/menu bar
    if (process.platform !== "darwin") {
      app.quit();
    }
    // On macOS, keep the app running even without windows
  });

  app.on("browser-window-focus", (event, window) => {
    // Only apply always-on-top to the dictation window, not the control panel
    if (windowManager && isLiveWindow(windowManager.mainWindow)) {
      // Check if the focused window is the dictation window
      if (window === windowManager.mainWindow) {
        windowManager.enforceMainWindowOnTop();
      }
    }

    // Control panel doesn't need any special handling on focus
    // It should behave like a normal window
  });

  app.on("activate", () => {
    // On macOS, re-create windows when dock icon is clicked
    if (BrowserWindow.getAllWindows().length === 0) {
      if (windowManager) {
        windowManager.createMainWindow();
        windowManager.createControlPanelWindow();
      }
    } else {
      // Show control panel when dock icon is clicked (most common user action)
      if (windowManager && isLiveWindow(windowManager.controlPanelWindow)) {
        windowManager.showControlPanel();
      } else if (windowManager) {
        // If control panel doesn't exist, create it
        windowManager.createControlPanelWindow();
      }

      // Ensure dictation panel maintains its always-on-top status
      if (windowManager && isLiveWindow(windowManager.mainWindow)) {
        windowManager.enforceMainWindowOnTop();
      }
    }
  });

  let isShuttingDown = false;
  app.on("before-quit", (event) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    if (updateManager && updateManager.isQuittingForUpdate) {
      // Quit must proceed for the installer to run, so no preventDefault;
      // sidecar shutdown is best-effort (the reaper cleans up orphans on relaunch).
      performSyncTeardown();
      sidecarRegistry.shutdownAll(true).catch(() => {});
      return;
    }
    event.preventDefault();
    performSyncTeardown();
    sidecarRegistry
      .shutdownAll()
      .catch(() => {})
      .finally(() => app.exit(0));
  });
}

function performSyncTeardown() {
  if (hotkeyManager) {
    hotkeyManager.unregisterAll();
  } else {
    globalShortcut.unregisterAll();
  }
  if (globeKeyManager) globeKeyManager.stop();
  if (windowsKeyManager) windowsKeyManager.stop();
  if (linuxKeyManager) linuxKeyManager.stop();
  if (ipcHandlers) ipcHandlers._cleanupTextEditMonitor();
  if (textEditMonitor) textEditMonitor.stopMonitoring();
  if (updateManager) updateManager.cleanup();
}
