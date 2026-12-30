const { app, screen, BrowserWindow, dialog, ipcMain, Menu, nativeTheme } = require("electron");
const debugLogger = require("./debugLogger");
const { randomUUID } = require("node:crypto");
const { progress } = require("./dictationProgress");
const { createLinuxWindowInputRegion } = require("./linuxWindowInputRegion");
// Aliased: this class has an openExternalUrl method wrapping the helper.
const { openExternalUrl: openUrlInExternalBrowser } = require("./externalUrlOpener");
const HotkeyManager = require("./hotkeyManager");
const { isGlobeLikeHotkey, isMouseButtonHotkey } = HotkeyManager;
const DragManager = require("./dragManager");
const MainWindowPlacementCoordinator = require("./mainWindowPlacementCoordinator");
const { plasmaWorkAreas } = require("./plasmaWorkAreas");
const MenuManager = require("./menuManager");
const DevServerManager = require("./devServerManager");
const {
  isAllowedAppNavigation,
  isExternalBrowserUrl,
  isExternalOpenUrl,
} = require("./navigationGuard");
const { pathToFileURL } = require("url");
const dockManager = require("./dockManager");
const { i18nMain } = require("./i18nMain");
const localModel = require("./localModel");
const {
  DICTATION_LIFECYCLE,
  DICTATION_INPUT_KIND,
  normalizeDictationLifecycle,
  normalizeDictationInputKind,
  resolveAgentDictationPillState,
  shouldIgnoreDictationHotkey,
  isDictationRecording,
  shouldBlockDictationWhilePanelOpen,
} = require("./dictationLifecycle");
const { DEV_SERVER_PORT } = DevServerManager;
// Too short to say anything, so a press this short is a tap, not a dictation.
const DOUBLE_TAP_MAX_PRESS_MS = 250;
const DOUBLE_TAP_WINDOW_MS = 350;
const SAME_PRESS_MS = 1000;
const {
  MAIN_WINDOW_CONFIG,
  CONTROL_PANEL_CONFIG,
  ONBOARDING_WINDOW_SIZES,
  NOTIFICATION_WINDOW_CONFIG,
  fitAssistantContentWindowToWorkArea,
  fitAssistantWindowToWorkArea,
  resolveHorizontalWindowDirection,
  WINDOW_SIZES,
  WindowPositionUtil,
} = require("./windowConfig");
const AGENT_DICTATION_PILL_SIZE = Object.freeze({ ...WINDOW_SIZES.BASE });
// The system's window buttons over the control panel's top bar (Windows and
// Linux). Clear, so the page shows under them. The symbols use --ink-muted
// (styles/palazzo.css), like the bar's own icons; the app has no theme
// setting, so the page follows the system theme too. 40 px: the height of the
// top bar, which starts at the window's top edge.
const controlPanelTitleBarOverlay = () => ({
  color: "#00000000",
  symbolColor: nativeTheme.shouldUseDarkColors ? "#b39e86" : "#76624f",
  height: 40,
});
const { centeredBounds, clampedBounds } = require("./onboardingWindowBounds");
const { createHotkeyRepeatGate } = require("./hotkeyRepeatGate");

class WindowManager {
  constructor() {
    this.mainWindow = null;
    this.controlPanelWindow = null;
    this._resizeMaskTokenCounter = 0;
    this._controlPanelVisibilityTimer = null;
    this._onboardingRestoreBounds = null;
    this._onboardingWindowMode = null;
    this._onboardingWindowState = null;
    // Fail closed until AppRouter has resolved persisted onboarding state and
    // committed the normal app. This covers the startup gap before React mounts.
    this._onboardingActive = true;
    // Set by main.js: an app started to the tray creates no control panel.
    this.startedMinimized = false;
    this.agentDictationPillWindow = null;
    this._agentDictationPillReady = false;
    this._agentDictationPillSize = AGENT_DICTATION_PILL_SIZE;
    this._agentDictationPillHorizontalDirection = "left";
    this._agentDictationPillScreenListener = null;
    this.tray = null;
    this.hotkeyManager = new HotkeyManager();
    this.dragManager = new DragManager();
    this._mainWindowPlacementCoordinator = new MainWindowPlacementCoordinator();
    this.isQuitting = false;
    this.loadErrorShown = false;
    this.macCompoundPushState = null;
    this.macPushEndedAt = 0;
    this.winPushState = null;
    this._windowsStartKey = null;
    this._heldPush = null; // A key that went down while the text was processed.
    this._recordingSlot = null; // The plugin hotkey that started the recording.
    this._recordingTarget = undefined; // Where the text of that recording goes.
    this.pluginManager = null; // Set by main.js.
    this._cachedActivationMode = "tap";
    this._panelStartPosition = "bottom-right";
    this._activeHorizontalDirection = null;
    this._isDictatingToggle = false;
    this._dictationLifecycleState = DICTATION_LIFECYCLE.IDLE;
    this._dictationInputKind = DICTATION_INPUT_KIND.DICTATION;
    this._assistantPanelOpen = false;
    this._assistantPanelBusy = false;
    this._pendingNoteNavigation = null;
    this._pendingSettingsSection = null;

    app.on("before-quit", () => {
      this.isQuitting = true;
      this.hotkeyManager.unregisterAll();
    });
  }

  async createMainWindow() {
    void plasmaWorkAreas.start(() => {
      this.positionAgentDictationPill();
      return this._reanchorMainWindow();
    });
    const cursorPos = screen.getCursorScreenPoint();
    const display = plasmaWorkAreas.resolve(screen.getDisplayNearestPoint(cursorPos));
    const position = WindowPositionUtil.getMainWindowPosition(
      display,
      null,
      this._panelStartPosition
    );

    this.mainWindow = new BrowserWindow({
      ...MAIN_WINDOW_CONFIG,
      ...position,
    });

    this.setMainWindowInteractivity(false);
    this.registerMainWindowEvents();
    this.registerAssistantSelectionContextMenu();
    this.registerExternalLinkHandlers(this.mainWindow, false);

    // Register load event handlers BEFORE loading to catch all events
    this.mainWindow.webContents.on(
      "did-fail-load",
      async (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        if (
          process.env.NODE_ENV === "development" &&
          validatedURL &&
          validatedURL.includes(`localhost:${DEV_SERVER_PORT}`)
        ) {
          setTimeout(async () => {
            const isReady = await DevServerManager.waitForDevServer();
            if (isReady) {
              this.mainWindow.reload();
            }
          }, 2000);
        } else {
          this.showLoadFailureDialog("Dictation panel", errorCode, errorDescription, validatedURL);
        }
      }
    );

    this.mainWindow.webContents.on("did-finish-load", () => {
      // A reload has not resolved its route yet. AppRouter releases this gate
      // after it renders the normal app; fresh onboarding keeps it active.
      this.setOnboardingActive(true);
      this.mainWindow.setTitle(i18nMain.t("window.voiceRecorderTitle"));
      this.enforceMainWindowOnTop();
      this._notifyMainWindowHorizontalDirection();
    });

    await this.loadMainWindow();
    await this.initializeHotkey();
    MenuManager.setupMainMenu(() => this.openSettings());
  }

  registerAssistantSelectionContextMenu() {
    this.mainWindow?.webContents.on("context-menu", (_event, params) => {
      if (!this._assistantPanelOpen || !params?.selectionText?.trim()) return;

      Menu.buildFromTemplate([{ role: "copy" }]).popup({ window: this.mainWindow });
    });
  }

  // Electron shows no right-click menu by default, so text fields get the usual
  // Cut / Copy / Paste menu. A page that handles right-click itself (and calls
  // preventDefault) never reaches this event.
  registerEditContextMenu(window) {
    window.webContents.on("context-menu", (_event, params) => {
      let template;
      if (params.isEditable) {
        const flags = params.editFlags;
        template = [
          { role: "cut", enabled: flags.canCut },
          { role: "copy", enabled: flags.canCopy },
          { role: "paste", enabled: flags.canPaste },
          { type: "separator" },
          { role: "selectAll", enabled: flags.canSelectAll },
        ];
      } else if (params.selectionText?.trim()) {
        template = [{ role: "copy" }];
      } else {
        return;
      }
      Menu.buildFromTemplate(template).popup({ window });
    });
  }

  _updateMainContentProtection() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.setContentProtection(
      Boolean(this._screenContextProtection || this._assistantPanelOpen)
    );
  }

  setScreenContextProtection(enabled) {
    this._screenContextProtection = Boolean(enabled);
    this._updateMainContentProtection();
  }

  // The pill window is created focusable:false so it never steals focus; the
  // assistant panel makes it focusable so it can take keyboard input at all.
  // How it then becomes key is platform-split — see the branches below.
  setAssistantPanelOpen(open) {
    this._assistantPanelOpen = Boolean(open);
    if (!this._assistantPanelOpen) {
      this._assistantPanelBusy = false;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this._assistantPanelOpen) {
        // The window may have been hidden while the command was in flight
        // (PTT tap, auto-hide, tray); focus() is a no-op on a hidden window.
        if (!this.mainWindow.isVisible()) this.mainWindow.showInactive();
        this.mainWindow.setFocusable(true);
        // macOS: never request app activation for the overlay. focus() calls
        // NSApp activate, and when another only-whispers window (control panel)
        // lives on a different Space, macOS answers a granted activation by
        // sliding the whole desktop to it — the "massive flash" on panel
        // open/close. The window is a non-activating panel, so clicking its
        // input still makes it key (typing and Escape work from then on)
        // without activating the app or stealing the user's keyboard.
        if (process.platform !== "darwin") {
          this.mainWindow.focus();
        }
        // Linux: focusable:false made the pill an override-redirect X11 window,
        // which no window manager focuses, so focus() can't reach it there.
        if (process.platform === "linux") this._focusLinuxMainWindow();
      } else {
        // Read before blur(): it clears isFocused() even where X focus stays
        // on the Linux pill.
        const hadFocus = this.mainWindow.isFocused();
        // On Windows the pill is a normal window, so focus() activated
        // only-whispers — blur before dropping focusability to hand the
        // foreground back to the app the user was in (Linux needs the remap
        // below). On macOS nothing was activated, and blur() would only churn
        // key-window state.
        if (process.platform !== "darwin") {
          this.mainWindow.blur();
        }
        this.mainWindow.setFocusable(false);
        if (process.platform === "linux") {
          // A click on Close sends its focus request before the panel closes,
          // and the helper can still be granting it; hand back after it lands.
          const focusRequest = this._linuxFocusRequest;
          if (focusRequest) {
            void focusRequest.then(() => {
              if (!this._assistantPanelOpen) this.returnLinuxKeyboardFocus();
            });
          } else if (hadFocus) {
            this.returnLinuxKeyboardFocus();
          }
        }
      }
      this.enforceMainWindowOnTop();
    }
    if (this._assistantPanelOpen) this.showAgentDictationPill();
    else this.hideAgentDictationPill();
    this._updateMainContentProtection();
  }

  // blur() leaves X focus on the Linux pill, and GNOME hands focus back to the
  // previous app only when the focused override-redirect window unmaps. A hidden
  // pill holds no focus, and remapping it would undo whatever hid it.
  returnLinuxKeyboardFocus() {
    const win = this.mainWindow;
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    win.hide();
    win.showInactive();
  }

  setAssistantPanelBusy(busy) {
    this._assistantPanelBusy = Boolean(busy);
  }

  setMainWindowInteractivity(shouldCapture) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return;
    }

    if (process.platform === "win32") {
      // Click-through on Windows follows the pill's input region instead
      // (setMainWindowInputRegion); this only sets the starting state.
      this.mainWindow.setIgnoreMouseEvents(false);
      return;
    }

    // On macOS, releasing the hotkey can change capture between two identical samples.
    this._mainWindowCapture = undefined;
    if (process.platform === "linux") {
      // Native capture is the fallback when the input-region helper is unavailable.
      this.mainWindow.setIgnoreMouseEvents(!shouldCapture);
    } else if (shouldCapture) {
      this.mainWindow.setIgnoreMouseEvents(false);
    } else {
      this.mainWindow.setIgnoreMouseEvents(true, { forward: true });
    }
  }

  _mainWindowInputRegion() {
    const win = this.mainWindow;
    if (this._linuxWindowInputRegion?.window !== win) {
      this._linuxWindowInputRegion?.stop();
      this._linuxWindowInputRegion = { window: win, ...createLinuxWindowInputRegion(win) };
    }
    return this._linuxWindowInputRegion;
  }

  // The writer logs its own failure.
  _focusLinuxMainWindow() {
    const request = this._mainWindowInputRegion()
      .focus()
      .catch(() => {});
    this._linuxFocusRequest = request;
    void request.then(() => {
      if (this._linuxFocusRequest === request) this._linuxFocusRequest = null;
    });
  }

  async setMainWindowInputRegion(region) {
    const win = this.mainWindow;
    if (!win || win.isDestroyed()) return false;
    if (process.platform === "win32" || process.platform === "darwin") {
      // On Windows and for mic warnings on macOS, check the cursor
      // against the pill and toast cards. The rest of the window
      // lets them through. No { forward: true }: that adds a system-wide mouse
      // hook, and the samples already cover hover.
      const bounds = win.getContentBounds();
      const cursor = screen.getCursorScreenPoint();
      const x = cursor.x - bounds.x;
      const y = cursor.y - bounds.y;
      const capture =
        !region ||
        [region, ...(region.toastRects ?? [])].some(
          (rect) =>
            x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height
        );
      if (capture !== this._mainWindowCapture) {
        this._mainWindowCapture = capture;
        win.setIgnoreMouseEvents(!capture);
      }
      return win.isVisible() && !win.isMinimized();
    }
    if (process.platform !== "linux") return false;
    try {
      await this._mainWindowInputRegion().set(region);
      return !win.isDestroyed() && win.isVisible() && !win.isMinimized();
    } catch (error) {
      // The writer rejects after its process closes, so an old shape cannot
      // overwrite this fallback and leave native hover unreachable.
      if (!win.isDestroyed()) win.setIgnoreMouseEvents(false);
      throw error;
    }
  }

  resizeMainWindow(sizeKey) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: "Window not available" };
    }
    return this._enqueueMainWindowMutation(() => this._performMainWindowResize(sizeKey));
  }

  resizeAssistantWindowToContent(surfaceHeight) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: "Window not available" };
    }

    // Content-height resizing belongs to Live Transcript. Agent Mode keeps the
    // shared modal at its normal responsive footprint and scrolls its center.
    if (this._assistantPanelOpen) {
      return this.resizeMainWindow("ASSISTANT");
    }

    return this._enqueueMainWindowMutation(() =>
      this._performMainWindowResize("ASSISTANT_CONTENT", { surfaceHeight })
    );
  }

  // Deliberate moves are not anchored resizes: the renderer must drop any live
  // resize mask rather than hold a translation against invalidated bounds.
  _clearRendererResizeMask() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("main-window-will-resize", { anchor: "none" });
  }

  async _prepareRendererForMainWindowResize(bounds, anchor) {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    // The renderer must install screen-space anchor compensation before
    // setBounds reaches the OS compositor. Without this handshake, Windows
    // and macOS can paint the new viewport size one frame before the
    // corresponding window position, which visibly kicks the pill or panel.
    // A fixed sleep loses that race whenever the renderer is mid-task (an
    // entrance commit, mic warm-up), so wait for its explicit ack; the
    // timeout only covers an unresponsive or torn-down renderer.
    const token = ++this._resizeMaskTokenCounter;
    const ackPromise = new Promise((resolve) => {
      const listener = (_event, ackToken) => {
        if (ackToken !== token) return;
        ipcMain.removeListener("main-window-resize-mask-ready", listener);
        clearTimeout(timeout);
        resolve();
      };
      const timeout = setTimeout(() => {
        ipcMain.removeListener("main-window-resize-mask-ready", listener);
        resolve();
      }, 60);
      ipcMain.on("main-window-resize-mask-ready", listener);
    });
    this.mainWindow.webContents.send("main-window-will-resize", { bounds, anchor, token });
    await ackPromise;
  }

  _enqueueMainWindowMutation(run) {
    // Renderer voice requests are latest-wins, while errors and other overlays
    // and active-display placement can also mutate the native bounds. Serialize
    // once more at the native boundary so setBounds calls cannot interleave.
    this._mainWindowResizeQueue = (this._mainWindowResizeQueue || Promise.resolve()).then(run, run);
    return this._mainWindowResizeQueue;
  }

  // The pill is bottom-anchored, so the display that owns its bottom-center
  // point is the one that must keep it through resizes and repositions.
  _getMainWindowDisplayFor(bounds) {
    return plasmaWorkAreas.resolve(
      screen.getDisplayNearestPoint({
        x: bounds.x + bounds.width / 2,
        y: bounds.y + bounds.height,
      })
    );
  }

  _resolveMainWindowSize(sizeKey, workArea, request) {
    switch (sizeKey) {
      case "ASSISTANT":
        return fitAssistantWindowToWorkArea(WINDOW_SIZES.ASSISTANT, workArea);
      case "ASSISTANT_CONTENT":
        return fitAssistantContentWindowToWorkArea(request?.surfaceHeight, workArea);
      default:
        return WINDOW_SIZES[sizeKey] || WINDOW_SIZES.BASE;
    }
  }

  // Only the warning is centered. Keep the pill's own bounds, including a manual move.
  _micWarningBounds(display) {
    const area = display.workArea || display.bounds;
    const { width, height } = this._micWarning.size;
    return WindowPositionUtil.getMainWindowPosition(
      display,
      { width: Math.min(width, area.width), height: Math.min(height, area.height) },
      "center"
    );
  }

  _mainWindowStartBounds(display, size) {
    if (this._micWarning) {
      this._micWarning.returnBounds = WindowPositionUtil.getMainWindowPosition(
        display,
        null,
        this._panelStartPosition
      );
      return this._micWarningBounds(display);
    }
    return WindowPositionUtil.getMainWindowPosition(display, size, this._panelStartPosition);
  }

  async _performMainWindowResize(sizeKey, request) {
    // The queue can drain after the window is gone (quit, recreate); the
    // caller's guard ran before enqueueing.
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, error: "Main window not available" };
    }
    // Bounds, display and the work-area fit are all sampled inside the queue:
    // a queued cross-display move would otherwise leave a fit computed at
    // enqueue time describing the display the window is about to leave.
    const actualBounds = this.mainWindow.getBounds();
    const display = this._getMainWindowDisplayFor(actualBounds);
    const currentBounds = this._micWarning?.returnBounds ?? actualBounds;
    if (sizeKey === "MIC_WARNING" || sizeKey === "MIC_WARNING_STACK") {
      this._micWarning = { returnBounds: currentBounds, size: WINDOW_SIZES[sizeKey] };
      const bounds = this._micWarningBounds(display);
      this._clearRendererResizeMask();
      this.mainWindow.setBounds(bounds);
      return { success: true, bounds, changed: true };
    }
    this._micWarning = null;
    const newSize = this._resolveMainWindowSize(
      sizeKey,
      display.workArea || display.bounds,
      request
    );

    // A window moved since the last resize (a new start position, or the OS
    // moved it) means the captured BASE bounds no longer describe where the
    // pill belongs — drop them. Tolerate a couple of pixels: fractional DPI
    // scaling can round setBounds values, and treating that as a move would
    // defeat the restore forever.
    const MOVE_TOLERANCE_PX = 2;
    if (
      this._lastResizeBounds &&
      (Math.abs(currentBounds.x - this._lastResizeBounds.x) > MOVE_TOLERANCE_PX ||
        Math.abs(currentBounds.y - this._lastResizeBounds.y) > MOVE_TOLERANCE_PX)
    ) {
      this._baseBoundsBeforeResize = null;
      this._activeHorizontalDirection = null;
    }

    // Returning to BASE restores the exact pre-grow bounds. Anchoring the
    // shrink on the grown bounds instead would re-anchor on whatever the
    // work-area clamp did on the way up, walking the pill away from where the
    // user put it a little more on every grow/shrink cycle.
    if (sizeKey === "BASE" && this._baseBoundsBeforeResize) {
      // The work area can shrink while the window is grown (dock/taskbar
      // reappearing, resolution change) — clamp the restore so the pill
      // cannot come back off-screen.
      const restored = {
        ...this._baseBoundsBeforeResize,
        ...WindowPositionUtil.clampToWorkArea(this._baseBoundsBeforeResize, display),
      };
      const restoreAnchor =
        this._panelStartPosition === "center"
          ? "center"
          : `bottom-${this._activeHorizontalDirection || this.getMainWindowHorizontalDirection()}`;
      this._baseBoundsBeforeResize = null;
      if (
        restored.x === actualBounds.x &&
        restored.y === actualBounds.y &&
        restored.width === actualBounds.width &&
        restored.height === actualBounds.height
      ) {
        // Nothing moved (BASE and the grown size share bounds) — skip the mask
        // handshake and setBounds so the restore cannot perturb the renderer.
        this._lastResizeBounds = restored;
        this._activeHorizontalDirection = null;
        this._notifyMainWindowHorizontalDirection();
        return { success: true, bounds: restored, changed: false };
      }
      await this._prepareRendererForMainWindowResize(restored, restoreAnchor);
      if (!this.mainWindow || this.mainWindow.isDestroyed()) {
        return { success: false, message: "Window not available" };
      }
      this._lastResizeBounds = restored;
      this.mainWindow.setBounds(restored);
      this._activeHorizontalDirection = null;
      this._notifyMainWindowHorizontalDirection();
      return { success: true, bounds: restored, changed: true };
    }

    if (
      sizeKey !== "BASE" &&
      !this._baseBoundsBeforeResize &&
      currentBounds.width === WINDOW_SIZES.BASE.width &&
      currentBounds.height === WINDOW_SIZES.BASE.height
    ) {
      this._baseBoundsBeforeResize = { ...currentBounds };
      this._activeHorizontalDirection = resolveHorizontalWindowDirection(
        currentBounds,
        display,
        this._panelStartPosition
      );
    }

    if (sizeKey !== "BASE" && !this._activeHorizontalDirection) {
      this._activeHorizontalDirection = resolveHorizontalWindowDirection(
        currentBounds,
        display,
        this._panelStartPosition
      );
    }
    const position =
      this._panelStartPosition === "center"
        ? "center"
        : `bottom-${this._activeHorizontalDirection || this.getMainWindowHorizontalDirection()}`;

    let newX, newY;

    if (position === "bottom-left") {
      // Anchor bottom-left corner: keep x, expand rightward and upward
      newX = currentBounds.x;
      newY = currentBounds.y + currentBounds.height - newSize.height;
    } else if (position === "center") {
      // Anchor bottom-center: expand symmetrically and upward
      const centerX = currentBounds.x + currentBounds.width / 2;
      newX = centerX - newSize.width / 2;
      newY = currentBounds.y + currentBounds.height - newSize.height;
    } else {
      // bottom-right (default): anchor bottom-right corner, expand leftward and upward
      const bottomRightX = currentBounds.x + currentBounds.width;
      newX = bottomRightX - newSize.width;
      newY = currentBounds.y + currentBounds.height - newSize.height;
    }

    const clamped = WindowPositionUtil.clampToWorkArea({ x: newX, y: newY, ...newSize }, display);
    const newBounds = { ...clamped, ...newSize };

    // Opening a voice mode and the size-priority effect can request the same
    // footprint in adjacent ticks. Avoid asking the OS compositor to rebuild
    // an unchanged transparent window surface.
    if (
      actualBounds.x === newBounds.x &&
      actualBounds.y === newBounds.y &&
      actualBounds.width === newBounds.width &&
      actualBounds.height === newBounds.height
    ) {
      this._lastResizeBounds = { ...actualBounds };
      if (sizeKey === "BASE") {
        this._activeHorizontalDirection = null;
        this._notifyMainWindowHorizontalDirection();
      }
      return { success: true, bounds: actualBounds, changed: false };
    }

    await this._prepareRendererForMainWindowResize(newBounds, position);
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return { success: false, message: "Window not available" };
    }
    this.mainWindow.setBounds(newBounds);
    this._lastResizeBounds = newBounds;
    if (sizeKey === "BASE") {
      this._activeHorizontalDirection = null;
      this._notifyMainWindowHorizontalDirection();
    }

    return { success: true, bounds: newBounds, changed: true };
  }

  async loadWindowContent(window, isControlPanel = false) {
    if (process.env.NODE_ENV === "development") {
      const appUrl = DevServerManager.getAppUrl(isControlPanel);
      await DevServerManager.waitForDevServer();
      await window.loadURL(appUrl);
    } else {
      const fileInfo = DevServerManager.getAppFilePath(isControlPanel);
      if (!fileInfo) {
        throw new Error("Failed to get app file path");
      }

      const fs = require("fs");
      if (!fs.existsSync(fileInfo.path)) {
        throw new Error(`HTML file not found: ${fileInfo.path}`);
      }

      await window.loadFile(fileInfo.path, { query: fileInfo.query });
    }
  }

  async loadMainWindow() {
    await this.loadWindowContent(this.mainWindow, false);
  }

  createHotkeyCallback() {
    const isPress = createHotkeyRepeatGate();

    // globalShortcut registrations pass the hotkey that fired; native shortcuts
    // use down/up phases and resolve their primary hotkey from the active slot.
    return async (triggeredHotkey, phase) => {
      if (this.hotkeyManager.isInListeningMode()) {
        return;
      }
      if (phase !== "up" && this.isDictationProcessing()) {
        return;
      }

      const activationMode = this.getActivationMode();
      const currentHotkey = triggeredHotkey || this.hotkeyManager.getCurrentHotkey?.();

      if (process.platform === "linux" && activationMode === "push") {
        if (phase === "down") {
          this.startWindowsPushToTalk(currentHotkey, undefined, { fromDesktop: true });
        } else if (phase === "up") {
          this.handleWindowsPushKeyUp(currentHotkey);
        }
        return;
      }
      if (phase === "up") return;

      if (
        process.platform === "darwin" &&
        activationMode === "push" &&
        currentHotkey &&
        !isGlobeLikeHotkey(currentHotkey) &&
        currentHotkey.includes("+")
      ) {
        this.startMacCompoundPushToTalk(currentHotkey);
        return;
      }

      // Push mode: defer to native listener (globalShortcut can't detect key-up)
      if (
        (process.platform === "win32" || process.platform === "linux") &&
        activationMode === "push"
      ) {
        return;
      }

      if (!isPress(this.hotkeyManager.isUsingKDE())) return;
      this.sendToggleDictation();
    };
  }

  // `plugin` goes with the recording, so its text goes to the plugin and is not pasted.
  // GNOME, KDE and Hyprland call it with a phase when they also tell us the release.
  createPluginHotkeyCallback(plugin) {
    const isPress = createHotkeyRepeatGate();
    return (hotkey, phase) => {
      if (this.hotkeyManager.isInListeningMode()) return;
      if (phase && this.getActivationMode() === "push" && plugin.type === "dictation") {
        const key = this.hotkeyManager.getSlotHotkey(plugin.slot);
        if (this.hotkeyManager.supportsPushToTalk(key)) {
          if (phase === "down") this.startWindowsPushToTalk(key, plugin, { fromDesktop: true });
          else this.handleWindowsPushKeyUp(key);
          return;
        }
      }
      if (phase === "up") return;
      if (plugin.type === "next-target") {
        // The native key listener handles this press, so one press is never two steps.
        const keyManager =
          process.platform === "win32" ? this.windowsKeyManager : this.linuxKeyManager;
        if (keyManager.listeners.has(hotkey)) return;
        if (isPress()) this.pressNextTarget(plugin);
        return;
      }
      if (this.getActivationMode() === "push") {
        if (process.platform === "darwin" && hotkey.includes("+")) {
          // macOS calls this again and again while the key is held.
          this.startMacCompoundPushToTalk(hotkey, plugin, { isRepeat: !isPress() });
          return;
        }
        // The native key listener handles this press, also on an old KDE that reports no release.
        const isListenerKey =
          !this.hotkeyManager.isUsingNativeShortcut() ||
          this.hotkeyManager.isPluginKeyHeldByDesktop(plugin.slot);
        if (process.platform !== "darwin" && isListenerKey) return;
      }
      if (isPress(this.hotkeyManager.isUsingKDE())) this.sendToggleDictation(hotkey, plugin);
    };
  }

  pressNextTarget(plugin) {
    if (!this._isOnboardingInputAllowed() || this.hotkeyManager.isInListeningMode()) return;
    const [, id] = plugin.slot.split(":");
    const target = this._isPluginRecording(id) ? this._recordingTarget : undefined;
    this.pluginManager.next(plugin, target);
  }

  _isPluginRecording(id) {
    const isRecording = this.isDictationActive() && !this.isDictationProcessing();
    return isRecording && this._recordingSlot?.split(":")[1] === id;
  }

  // Some plugins need a target that the user picked in Settings. Without it, their key starts
  // nothing and touches no other dictation. It still ends a recording that it started before.
  _isPickMissing(plugin, isRepeat) {
    if (!plugin || this._isPluginRecording(plugin.slot.split(":")[1])) return false;
    return this.pluginManager.askForPick(plugin, isRepeat);
  }

  // The pill shows where the words go. A press shows it for a moment, also with no recording.
  // Goes to the pill and to the plugin's page in Settings.
  sendPluginTarget(change) {
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.controlPanelWindow.webContents.send("plugin-target", change);
    }
    // Before a Hold is confirmed, the pill window does not know the recording yet.
    if (change.pressed && change.target && this._recordingSlot?.split(":")[1] === change.id) {
      this._recordingTarget = change.target;
    }
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (change.pressed) this.showDictationPanel({ reposition: !this.isDictationActive() });
    this.mainWindow.webContents.send("plugin-target", change);
  }

  // A recording has the target of its press. After that, only a press of Next changes it.
  _withTarget(plugin) {
    if (!plugin) return plugin;
    const isPressed = plugin.slot === this._recordingSlot;
    return {
      ...plugin,
      target: isPressed ? this._recordingTarget : this.pluginManager.getTarget(plugin),
    };
  }

  // For a plugin, hotkey can also be one key that our key listener reports: Fn, a right-side
  // modifier or a mouse button.
  startMacCompoundPushToTalk(hotkey, plugin, { isRepeat = false } = {}) {
    if (!this._isOnboardingInputAllowed()) return;
    if (this.macCompoundPushState?.active || this.isDictationProcessing()) {
      return;
    }
    if (this._isPickMissing(plugin, isRepeat) || this.isOtherHotkeyRecording(plugin)) return;

    const requiredModifiers = this.getMacRequiredModifiers(hotkey);
    if (requiredModifiers.size === 0) {
      return;
    }

    const MIN_HOLD_DURATION_MS = 150;
    const MAX_PUSH_DURATION_MS = 900000; // 15 minutes max recording
    const downTime = Date.now();

    const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
    this.showDictationPanel({ reposition: true, targetPidPromise });
    this.sendPrepareDictation({ hotkeyAt: downTime, plugin });

    const safetyTimeoutId = setTimeout(() => {
      if (this.macCompoundPushState?.active) {
        debugLogger.warn("Compound PTT safety timeout", undefined, "ptt");
        this.forceStopMacCompoundPush("timeout");
      }
    }, MAX_PUSH_DURATION_MS);

    this.macCompoundPushState = {
      active: true,
      downTime,
      isRecording: false,
      requiredModifiers,
      safetyTimeoutId,
    };

    setTimeout(() => {
      if (!this.macCompoundPushState || this.macCompoundPushState.downTime !== downTime) {
        return;
      }

      if (!this.macCompoundPushState.isRecording) {
        this.macCompoundPushState.isRecording = true;
        this.sendStartDictation(plugin);
      }
    }, MIN_HOLD_DURATION_MS);
  }

  handleMacPushModifierUp(modifier, { cancel = false } = {}) {
    if (!this.macCompoundPushState?.active) {
      return;
    }

    if (!this.macCompoundPushState.requiredModifiers.has(modifier)) {
      return;
    }

    if (this.macCompoundPushState.safetyTimeoutId) {
      clearTimeout(this.macCompoundPushState.safetyTimeoutId);
    }

    const wasRecording = this.macCompoundPushState.isRecording;
    this.macCompoundPushState = null;
    this.macPushEndedAt = Date.now();

    if (wasRecording && cancel) {
      this.sendCancelDictation();
    } else if (wasRecording) {
      this.sendStopDictation();
    } else {
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
    }
  }

  // A push that ends without a physical release leaves the trigger keys down, so
  // an injected paste shortcut lands in a modifier state the target app cannot
  // interpret and the transcript is lost. Tell the renderer to hold the text
  // back instead of pasting it.
  _notifyPushForceStopped(reason) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("dictation-force-stopped", { reason });
    }
  }

  // Lets the pill show that a double tap locked the recording.
  _notifyPushLocked(locked) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("dictation-push-locked", locked);
    }
  }

  forceStopMacCompoundPush(reason = "manual") {
    if (!this.macCompoundPushState) {
      return;
    }

    if (this.macCompoundPushState.safetyTimeoutId) {
      clearTimeout(this.macCompoundPushState.safetyTimeoutId);
    }

    const wasRecording = this.macCompoundPushState.isRecording;
    this.macCompoundPushState = null;

    this._notifyPushForceStopped(reason);

    if (wasRecording) {
      this.sendStopDictation();
    } else {
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
    }
  }

  getMacRequiredModifiers(hotkey) {
    const required = new Set();
    const parts = hotkey.split("+").map((part) => part.trim());

    for (const part of parts) {
      switch (part) {
        case "Command":
        case "Cmd":
        case "RightCommand":
        case "RightCmd":
        case "CommandOrControl":
        case "Super":
        case "Meta":
          required.add("command");
          break;
        case "Control":
        case "Ctrl":
        case "RightControl":
        case "RightCtrl":
          required.add("control");
          break;
        case "Alt":
        case "Option":
        case "RightAlt":
        case "RightOption":
          required.add("option");
          break;
        case "Shift":
        case "RightShift":
          required.add("shift");
          break;
        case "Fn":
        case "GLOBE":
          required.add("fn");
          break;
        default:
          if (isMouseButtonHotkey(part)) required.add(part);
          break;
      }
    }

    return required;
  }

  // Double-tap locks the recording: a press released within DOUBLE_TAP_MAX_PRESS_MS
  // keeps it running for DOUBLE_TAP_WINDOW_MS, a second press in that time locks
  // it, and the next press stops it. Without a second press the tap is cancelled.
  startWindowsPushToTalk(key, plugin, { fromDesktop = false } = {}) {
    if (!this._isOnboardingInputAllowed()) return;
    // On GNOME, KDE and Hyprland the desktop and our key listener can both report one press.
    // Counted twice, the second press of a double tap would also end the recording.
    const last = this._lastPush;
    const isSamePress = last?.key === key && last.fromDesktop !== fromDesktop;
    if (isSamePress && Date.now() - last.at < SAME_PRESS_MS) return;
    this._lastPush = { key, fromDesktop, at: Date.now() };
    if (this._isPickMissing(plugin)) return;
    const state = this.winPushState;
    // Too early to record. If the key is still held when the text is ready, it starts then.
    if (this.isDictationProcessing()) this._heldPush = { key, plugin };
    // After a double tap, any dictation hotkey stops the recording.
    if (this.isOtherHotkeyRecording(plugin) && !(state?.locked && this.isDictating())) return;
    if (state?.locked) {
      clearTimeout(state.safetyTimeoutId);
      this.winPushState = null;
      this._notifyPushLocked(false);
      // Not dictating means the pill already stopped it; this press starts anew.
      if (this.isDictating()) {
        this.sendStopDictation();
        return;
      }
    } else if (state?.tapped && (!key || !state.key || key === state.key)) {
      clearTimeout(state.tapTimeoutId);
      state.tapped = false;
      state.locked = true;
      this._notifyPushLocked(true);
      return;
    }
    if (this.winPushState?.active || this.isDictationProcessing()) {
      return;
    }

    // The cue and mic start on key-down. Only the hold check waits.
    const MIN_HOLD_DURATION_MS = 60;
    const MAX_PUSH_DURATION_MS = 900000; // 15 minutes max recording
    const downTime = Date.now();

    this.showDictationPanel({ reposition: true });
    this.sendPrepareDictation({ hotkeyAt: downTime, key, plugin });

    const safetyTimeoutId = setTimeout(() => {
      if (!this.winPushState || this.winPushState.downTime !== downTime) return;
      debugLogger.warn("Native PTT safety timeout", undefined, "ptt");
      this.handleWindowsPushKeyUp(undefined, { reason: "timeout" });
    }, MAX_PUSH_DURATION_MS);

    this.winPushState = {
      active: true,
      key,
      downTime,
      isRecording: false,
      safetyTimeoutId,
    };

    setTimeout(() => {
      if (!this.winPushState || this.winPushState.downTime !== downTime) {
        return;
      }

      if (!this.winPushState.isRecording) {
        this.winPushState.isRecording = true;
        this.sendStartDictation(plugin);
      }
    }, MIN_HOLD_DURATION_MS);
  }

  cancelWindowsShortcut(key) {
    if (this._heldPush?.key === key) this._heldPush = null;
    // Only the original press owns the start. A lock or toggle-off does not.
    if (this._windowsStartKey !== key) return;
    this._windowsStartKey = null;
    if (this.winPushState) {
      clearTimeout(this.winPushState.safetyTimeoutId);
      this.winPushState = null;
    }
    this.sendCancelDictation({ skipHistory: true });
    this.hideDictationPanel();
  }

  // With several dictation hotkeys bound, only the key that started the push may
  // stop it; called without a key to force-stop. "release" is the user letting
  // go; every other reason ends a push whose trigger keys are still physically
  // down, which the renderer must know before it pastes.
  handleWindowsPushKeyUp(key, { reason = "release" } = {}) {
    if (this._heldPush?.key === key) this._heldPush = null;
    if (!key || this._windowsStartKey === key) this._windowsStartKey = null;
    if (!this.winPushState?.active) {
      return;
    }
    if (key && this.winPushState.key && key !== this.winPushState.key) {
      return;
    }

    const state = this.winPushState;
    if (reason === "release") {
      // A locked recording ignores releases; waiting taps have no key down.
      if (state.locked || state.tapped) return;
      if (Date.now() - state.downTime < DOUBLE_TAP_MAX_PRESS_MS) {
        state.tapped = true;
        state.tapTimeoutId = setTimeout(() => {
          if (this.winPushState === state) {
            this.handleWindowsPushKeyUp(undefined, { reason: "tap" });
          }
        }, DOUBLE_TAP_WINDOW_MS);
        return;
      }
    }

    clearTimeout(state.safetyTimeoutId);
    clearTimeout(state.tapTimeoutId);
    this.winPushState = null;
    if (state.locked) this._notifyPushLocked(false);

    if (state.tapped) {
      // A lone tap: drop it instead of transcribing a split second of audio.
      if (state.isRecording) {
        this.sendCancelDictation();
      } else {
        this.sendCancelDictationPreparation();
        this.hideDictationPanel();
      }
      return;
    }

    // Keys are up while locked, so the transcript can paste as usual.
    if (reason !== "release" && !state.locked) this._notifyPushForceStopped(reason);

    const wasRecording = state.isRecording;
    if (wasRecording) {
      this.sendStopDictation();
    } else {
      this.sendCancelDictationPreparation();
      this.hideDictationPanel();
    }
  }

  resetWindowsPushState() {
    this._heldPush = null;
    if (!this.winPushState?.active) {
      return;
    }

    this.handleWindowsPushKeyUp(undefined, { reason: "reset" });
  }

  _isOnboardingInputAllowed() {
    return !this._onboardingActive;
  }

  // Visibility is part of "available": a ready pill that is merely hidden
  // (onboarding took the screen, a panel close hid it) cannot show a
  // recording, so counting it as a live surface would let dictation start
  // with nothing on screen. A blocked press re-kicks the show below.
  _isAgentDictationPillAvailable() {
    const pillWindow = this.agentDictationPillWindow;
    return Boolean(
      pillWindow &&
      !pillWindow.isDestroyed() &&
      this._agentDictationPillReady &&
      pillWindow.isVisible()
    );
  }

  _shouldBlockDictationInput(inputKind) {
    const blocked = shouldBlockDictationWhilePanelOpen({
      assistantPanelOpen: this._assistantPanelOpen,
      assistantPanelBusy: this._assistantPanelBusy,
      inputKind,
      companionAvailable: this._isAgentDictationPillAvailable(),
    });
    // A dictation press that lost to a missing companion re-kicks its load
    // (a companion mid-load is left alone), so the surface can come back and
    // the next press can land.
    if (blocked && this._assistantPanelOpen && inputKind === DICTATION_INPUT_KIND.DICTATION) {
      this.showAgentDictationPill();
    }
    // Fail-closed by design: while the companion is recreating after a crash
    // (blocked && !companionAvailable above), a blocked "dictation" press
    // could actually be a STOP of an already-running recording, not a start —
    // this blanket block doesn't distinguish them. That costs the user one
    // extra press with a hot mic (Escape/the cancel hotkey still work in the
    // meantime). If that gap ever needs closing, a future reader should
    // consider letting the press through when `this._isDictatingToggle` is
    // already true, rather than loosening the block for starts too.
    return blocked;
  }

  _sendDictationToggle(channel, inputKind, key, plugin) {
    if (!this._isOnboardingInputAllowed()) return;
    if (this._shouldBlockDictationInput(inputKind)) {
      return;
    }
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) {
      debugLogger.debug("Ignoring dictation toggle while transcription is processing", {
        channel,
      });
      return;
    }
    if (this._isPickMissing(plugin)) return;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const hotkeyAt = Date.now();
      const isStarting = !this._isDictatingToggle;
      // Capture the paste target and any selection on every toggle press,
      // before the overlay steals focus — the paste can't refocus the target
      // otherwise (#668). The renderer owns the real recording state and may
      // decline a toggle (mic error, silence gate, Esc cancel), so gating this
      // on _isDictatingToggle desyncs and leaves a stale target from a
      // previous app. Press-time capture matches the dictation hotkey call
      // sites in main.js; a stop-press capture resolves the same frontmost
      // app, since NSWorkspace ignores the overlay panel.
      const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
      void this.selectionManager?.captureTarget?.({ force: !isStarting });
      if (!isStarting) {
        this._mainWindowPlacementCoordinator.cancelPending();
      }
      this.showDictationPanel({
        reposition: isStarting,
        targetPidPromise,
      });
      // About-to-start guess: open the mic one IPC message ahead of the toggle.
      // A wrong guess (renderer declines) is bounded by the prepared capture's
      // max-age expiry, and the renderer dedups its own prepare call. Pass the
      // toggle's own kind, which the panel-open check reads.
      if (isStarting) {
        this.sendPrepareDictation({ inputKind, hotkeyAt, key, plugin });
      }
      this.mainWindow.webContents.send(channel, this._withTarget(plugin));
    }
  }

  setDictationLifecycleState(state, inputKind = DICTATION_INPUT_KIND.DICTATION) {
    const nextState = normalizeDictationLifecycle(state);
    const nextInputKind = normalizeDictationInputKind(inputKind);
    if (nextState === this._dictationLifecycleState && nextInputKind === this._dictationInputKind) {
      return;
    }

    this._dictationLifecycleState = nextState;
    if (nextState === DICTATION_LIFECYCLE.IDLE) this.lastDictationEnd = Date.now();
    this._dictationInputKind = nextInputKind;
    this._isDictatingToggle = isDictationRecording(nextState);
    this._sendAgentDictationPillState();

    // Processing just ended. Only on Windows: on Linux the paste waits until the keys are let
    // go. Without its listener, nobody would report the release.
    const held = this._heldPush;
    this._heldPush = null;
    if (held && this.windowsKeyManager?.listeners.has(held.key)) {
      this.startWindowsPushToTalk(held.key, held.plugin);
    }
  }

  isDictating() {
    return this._isDictatingToggle;
  }

  // From the start of the recording until its text is ready.
  isDictationActive(quietMs = 0) {
    return (
      this._dictationLifecycleState !== DICTATION_LIFECYCLE.IDLE ||
      (quietMs > 0 && Date.now() - this.lastDictationEnd < quietMs)
    );
  }

  // With Hold on, only the hotkey that started a recording ends it. Without this rule, a
  // normal press would cut a recording for a plugin, and the other way round.
  isOtherHotkeyRecording(plugin) {
    return this.isDictationActive() && this._recordingSlot !== (plugin?.slot ?? null);
  }

  _sendAgentDictationPillState() {
    const pillWindow = this.agentDictationPillWindow;
    if (!pillWindow || pillWindow.isDestroyed() || !this._agentDictationPillReady) return;
    pillWindow.webContents.send(
      "agent-dictation-pill-state-changed",
      this.getAgentDictationPillState()
    );
  }

  getAgentDictationPillState() {
    return {
      ...resolveAgentDictationPillState(this._dictationLifecycleState, this._dictationInputKind),
      horizontalDirection: this._agentDictationPillHorizontalDirection,
    };
  }

  setDictationAudioLevel(level) {
    if (
      !this._assistantPanelOpen ||
      this._dictationLifecycleState !== DICTATION_LIFECYCLE.RECORDING ||
      this._dictationInputKind !== DICTATION_INPUT_KIND.DICTATION
    ) {
      return;
    }
    const numericLevel = Number(level);
    if (!Number.isFinite(numericLevel)) return;
    const pillWindow = this.agentDictationPillWindow;
    if (!pillWindow || pillWindow.isDestroyed() || !this._agentDictationPillReady) return;
    pillWindow.webContents.send("agent-dictation-pill-audio-level-changed", numericLevel);
  }

  isDictationProcessing() {
    return shouldIgnoreDictationHotkey(this._dictationLifecycleState);
  }

  sendToggleDictation(key, plugin) {
    if (this.getActivationMode() === "push" && this.isOtherHotkeyRecording(plugin)) {
      // After a double tap, any dictation hotkey stops the recording.
      if (this.winPushState?.locked) this.startWindowsPushToTalk(key, plugin);
      return;
    }
    this._sendDictationToggle("toggle-dictation", "dictation", key, plugin);
  }

  sendToggleVoiceAgent() {
    this._sendDictationToggle("toggle-voice-agent", "assistant");
  }

  // The pill window pastes the newest history item into the focus.
  sendPasteLastTranscript() {
    if (!this._isOnboardingInputAllowed() || this.hotkeyManager.isInListeningMode()) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("paste-last-transcript");
  }

  // The tray's Ask assistant. Only the renderer can open the panel, and only it
  // knows the policy and recording state the pill menu gates the item on, so it
  // decides: nothing is shown or created here, and an accepted command surfaces
  // the pill itself through setAssistantPanelOpen. Onboarding blocks it.
  sendOpenAssistantPanel() {
    if (this.hotkeyManager.isInListeningMode() || this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("open-assistant-panel");
  }

  sendStartDictation(plugin) {
    if (!this._isOnboardingInputAllowed()) return;
    if (this._shouldBlockDictationInput("dictation")) {
      return;
    }
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
      void this.selectionManager?.captureTarget?.();
      this.showDictationPanel({ reposition: true, targetPidPromise });
      this.mainWindow.webContents.send("start-dictation", this._withTarget(plugin));
    }
  }

  sendStopDictation() {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("stop-dictation");
    }
  }

  sendPrepareDictation({ inputKind = "dictation", hotkeyAt = Date.now(), key, plugin } = {}) {
    // Each prepare follows the first show call, before any push-to-talk hold delay.
    const pillShownAt = Date.now();
    if (!this._isOnboardingInputAllowed()) return;
    if (this._shouldBlockDictationInput(inputKind)) {
      return;
    }
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (shouldIgnoreDictationHotkey(this._dictationLifecycleState)) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this._dictationLifecycleState === DICTATION_LIFECYCLE.IDLE) {
        this._windowsStartKey = key;
        this._recordingSlot = plugin?.slot ?? null;
        this._recordingTarget = plugin && this.pluginManager.getTarget(plugin);
      }
      if (plugin) this.pluginManager.warm(plugin);
      const recordingId = randomUUID();
      progress("prepare", recordingId);
      this.mainWindow.webContents.send("prepare-dictation", {
        recordingId,
        inputKind,
        hotkeyAt,
        pillShownAt,
        plugin: this._withTarget(plugin),
        localProvider: localModel.localProvider(),
        localCleanupModel: localModel.localCleanupModel(),
      });
    }
  }

  sendCancelDictationPreparation() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("cancel-dictation-preparation");
    }
  }

  sendCancelDictation(options) {
    if (this.hotkeyManager.isInListeningMode()) {
      return;
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("cancel-dictation-preparation");
      this.mainWindow.webContents.send("cancel-hotkey-pressed", options);
    }
  }

  // Unlike sendCancelDictation (a silent input reset: preparation and
  // recording only), this also cancels a transcript still processing. The
  // companion pill's cancel control lives in another window, but only the
  // main window's renderer owns the recording state, so it decides what
  // "cancel" means at arrival time.
  sendCancelActiveDictation() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("cancel-dictation");
    }
  }

  getActivationMode() {
    return this._cachedActivationMode;
  }

  async setActivationModeCache(mode) {
    const nextMode = mode === "push" ? "push" : "tap";
    const success = await this.hotkeyManager.setActivationMode(nextMode);
    if (!success) return false;
    this._cachedActivationMode = nextMode;
    return true;
  }

  /**
   * Sync the native low-level key listeners (Windows/Linux) so every hotkey slot
   * that needs one is watched. Call after any change to a slot hotkey or the
   * activation mode. No-op during hotkey capture (listeners are stopped then).
   */
  reconcileNativeKeyListeners() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (this.hotkeyManager.isInListeningMode()) return;
    const activationMode = this.getActivationMode();
    const nativeListenerKeys = this.hotkeyManager.getNativeListenerKeys(activationMode);
    // Native desktop shortcuts replace the low-level listener in tap mode. In
    // push mode, keep the listener for the keys that hold as a release-event fallback;
    // startWindowsPushToTalk drops the second report of a press.
    const isHeldByDesktop = (key) =>
      this.hotkeyManager.slotHasHotkey("dictation", key) ||
      this.hotkeyManager.isPluginKeyHeldByDesktop(this.hotkeyManager.findSlotByHotkey(key));
    const keys = this.hotkeyManager.isUsingNativeShortcut()
      ? activationMode === "push"
        ? nativeListenerKeys.filter(isHeldByDesktop)
        : []
      : nativeListenerKeys;
    if (process.platform === "win32" && this.windowsKeyManager) {
      this.windowsKeyManager.setKeys(keys);
    } else if (process.platform === "linux" && this.linuxKeyManager) {
      this.linuxKeyManager.setKeys(keys);
    }
  }

  getMainWindowHorizontalDirection() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return this._panelStartPosition === "bottom-left" ? "left" : "right";
    }
    const bounds = this._micWarning?.returnBounds ?? this.mainWindow.getBounds();
    const display = this._getMainWindowDisplayFor(bounds);
    return resolveHorizontalWindowDirection(bounds, display, this._panelStartPosition);
  }

  _notifyMainWindowHorizontalDirection() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(
      "main-window-horizontal-direction-changed",
      this.getMainWindowHorizontalDirection()
    );
  }

  setPanelStartPosition(position) {
    this._panelStartPosition = position || "bottom-right";
    this._mainWindowPlacementCoordinator.cancelPending();
    this._activeHorizontalDirection = null;
    // Reposition the window immediately
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const currentBounds = this.mainWindow.getBounds();
      const display = this._getMainWindowDisplayFor(currentBounds);
      const newPos = this._mainWindowStartBounds(display, currentBounds);
      this._clearRendererResizeMask();
      this.mainWindow.setBounds(newPos);
      this._notifyMainWindowHorizontalDirection();
    }
  }

  setHotkeyListeningMode(enabled) {
    this._heldPush = null; // The key listeners stop, so nobody sees the release.
    this.hotkeyManager.setListeningMode(enabled);
  }

  async initializeHotkey() {
    await this.hotkeyManager.initializeHotkey(this.mainWindow, this.createHotkeyCallback());
  }

  async updateHotkey(hotkey) {
    return await this.hotkeyManager.updateHotkey(hotkey, this.createHotkeyCallback());
  }

  isUsingGnomeHotkeys() {
    return this.hotkeyManager.isUsingGnome();
  }

  isUsingHyprlandHotkeys() {
    return this.hotkeyManager.isUsingHyprland();
  }

  getHyprlandConfigStatus() {
    return this.hotkeyManager.getHyprlandConfigStatus();
  }

  isUsingKDEHotkeys() {
    return this.hotkeyManager.isUsingKDE();
  }

  isUsingNativeShortcutHotkeys() {
    return this.hotkeyManager.isUsingNativeShortcut();
  }

  // The control panel is transparent on macOS, where Electron ignores
  // `-webkit-app-region: drag` entirely — the renderer recreates its titlebar
  // drag through the DragManager instead (useControlPanelWindowDrag).
  async startControlPanelDrag() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return { success: false, message: "Window not available" };
    }
    return await this.dragManager.startWindowDrag(this.controlPanelWindow);
  }

  async stopControlPanelDrag() {
    return await this.dragManager.stopWindowDrag();
  }

  openExternalUrl(url, showError = true) {
    openUrlInExternalBrowser(url).catch((error) => {
      if (showError) {
        dialog.showErrorBox(
          i18nMain.t("dialog.openLink.title"),
          i18nMain.t("dialog.openLink.message", { url, error: error.message })
        );
      }
    });
  }

  // Links in either window open in the default browser, never in an in-app
  // window or by navigating the app away from itself.
  registerExternalLinkHandlers(window, isControlPanel) {
    window.webContents.on("will-navigate", (event, url) => {
      // getAppUrl() is null in packaged builds; exactly one of the two is set.
      const appUrl =
        DevServerManager.getAppUrl(isControlPanel) ??
        pathToFileURL(DevServerManager.getAppFilePath(isControlPanel).path).href;

      if (isAllowedAppNavigation(url, appUrl)) {
        return;
      }

      event.preventDefault();
      if (isExternalBrowserUrl(url)) {
        this.openExternalUrl(url);
      } else {
        debugLogger.debug("Blocked untrusted navigation", { url }, "window");
      }
    });

    // The page of a plugin is in a frame. It must stay that page and never show a website.
    window.webContents.on("will-frame-navigate", (event) => {
      if (!event.isMainFrame && event.url !== "about:srcdoc") event.preventDefault();
    });

    window.webContents.setWindowOpenHandler(({ url }) => {
      if (isExternalOpenUrl(url)) {
        this.openExternalUrl(url);
      } else {
        debugLogger.debug("Blocked untrusted window open", { url }, "window");
      }
      return { action: "deny" };
    });

    window.webContents.on("did-create-window", (childWindow, details) => {
      childWindow.close();
      if (details.url && isExternalOpenUrl(details.url)) {
        this.openExternalUrl(details.url, false);
      }
    });
  }

  async createControlPanelWindow(options) {
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.showControlPanel(options);
      return;
    }

    this.controlPanelWindow = new BrowserWindow({
      ...CONTROL_PANEL_CONFIG,
      ...(process.platform !== "darwin" && { titleBarOverlay: controlPanelTitleBarOverlay() }),
    });
    this._onboardingRestoreBounds = null;
    this._onboardingWindowMode = null;
    this._onboardingWindowState = null;

    this.registerExternalLinkHandlers(this.controlPanelWindow, true);
    this.registerEditContextMenu(this.controlPanelWindow);

    // Nothing else shows this window: ready-to-show deliberately doesn't, so the
    // renderer can pick the onboarding size first and avoid a visible
    // expanded → compact flash on fresh installs. That makes this the only
    // backstop if the renderer never gets that far — it loads but throws, a lazy
    // chunk fails, or auth/policy resolution never settles — so it must outlive
    // did-finish-load. Only a real show cancels it.
    this._controlPanelVisibilityTimer = setTimeout(() => {
      this._showControlPanel();
    }, 10000);

    this.controlPanelWindow.on("close", (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        this.hideControlPanelToTray();
      }
    });

    // The panel lives for days in the tray, and the system can switch light and
    // dark meanwhile.
    const syncTitleBarOverlay = () =>
      this.controlPanelWindow?.setTitleBarOverlay(controlPanelTitleBarOverlay());
    if (process.platform !== "darwin") nativeTheme.on("updated", syncTitleBarOverlay);

    this.controlPanelWindow.on("closed", () => {
      nativeTheme.off("updated", syncTitleBarOverlay);
      this._clearControlPanelVisibilityTimer();
      this.controlPanelWindow = null;
      this._onboardingActive = true;
      this._hideNormalAppSurfaces();
      this._onboardingRestoreBounds = null;
      this._onboardingWindowMode = null;
      this._onboardingWindowState = null;
      dockManager.setControlPanelVisible(false);
    });

    MenuManager.setupControlPanelMenu(this.controlPanelWindow, () => this.openSettings());

    this.controlPanelWindow.webContents.on("did-finish-load", () => {
      // Every fresh document starts unresolved. AppRouter releases the gate
      // only after it commits the normal app, so OAuth/onboarding reloads cannot
      // expose the dictation pill, hotkeys, or popup surfaces in between.
      this.setOnboardingActive(true);
      this.controlPanelWindow.setTitle(i18nMain.t("window.controlPanelTitle"));
    });

    this.controlPanelWindow.webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame) {
          return;
        }
        if (process.env.NODE_ENV !== "development") {
          this.showLoadFailureDialog("Control panel", errorCode, errorDescription, validatedURL);
        }
        // Show it regardless: a failed load can't reach the renderer path that
        // normally does, and a hidden window leaves the failure invisible.
        this._showControlPanel();
      }
    );

    this.controlPanelWindow.webContents.on("render-process-gone", (_event, details) => {
      if (details.reason === "crashed" || details.reason === "killed" || details.reason === "oom") {
        debugLogger.error(
          "Control panel renderer process gone",
          { reason: details.reason, exitCode: details.exitCode },
          "window"
        );
        setTimeout(() => this.loadControlPanel(), 1000);
      }
    });

    this.controlPanelWindow.on("show", () => {
      if (this.controlPanelWindow.webContents.isCrashed()) {
        debugLogger.error("Control panel crashed, reloading on show", undefined, "window");
        this.loadControlPanel();
      }
    });

    await this.loadControlPanel();
  }

  async loadControlPanel() {
    await this.loadWindowContent(this.controlPanelWindow, true);
  }

  _sendAgentDictationPreview(channel, payload) {
    if (!this._assistantPanelOpen || this._dictationInputKind !== DICTATION_INPUT_KIND.DICTATION) {
      return;
    }
    const pillWindow = this.agentDictationPillWindow;
    if (!pillWindow || pillWindow.isDestroyed() || !this._agentDictationPillReady) return;
    pillWindow.webContents.send(channel, payload);
  }

  async showTranscriptionPreview(text) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("preview-text", text);
    this._sendAgentDictationPreview("preview-text", text);
    // Partials arrive several times a second; re-showing a visible window
    // restacks it (and re-fires "show") on every chunk (#1262).
    if (!this.mainWindow.isVisible()) {
      this.mainWindow.showInactive();
      this.enforceMainWindowOnTop();
    }
  }

  holdTranscriptionPreview(options = {}) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const payload = {
      showCleanup: !!options.showCleanup,
    };
    this.mainWindow.webContents.send("preview-hold", payload);
    this._sendAgentDictationPreview("preview-hold", payload);
  }

  completeTranscriptionPreview(text) {
    if (this._onboardingActive) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const payload = { text };
    this.mainWindow.webContents.send("preview-result", payload);
    this._sendAgentDictationPreview("preview-result", payload);
    this.enforceMainWindowOnTop();
  }

  hideTranscriptionPreview() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send("preview-hide");
    const pillWindow = this.agentDictationPillWindow;
    if (pillWindow && !pillWindow.isDestroyed() && this._agentDictationPillReady) {
      pillWindow.webContents.send("preview-hide");
    }
  }

  // The display the user is working on is the one showing the app being dictated
  // into, which on a multi-monitor desk is often not the one the mouse rests on.
  // Falls back to the cursor when the target has no readable window (non-macOS,
  // no target captured yet, or an app with no ordinary window).
  async _resolveActiveDisplay(targetPidPromise) {
    let pid = this.textEditMonitor?.lastTargetPid;
    if (targetPidPromise) {
      try {
        pid = await targetPidPromise;
      } catch {
        pid = null;
      }
    }
    const bounds = pid ? await this.textEditMonitor.getTargetWindowBounds(pid) : null;
    return plasmaWorkAreas.resolve(
      bounds
        ? screen.getDisplayMatching(bounds)
        : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    );
  }

  _repositionToActiveDisplay(targetPidPromise) {
    // A panel edit that leaves the root work area unchanged raises no display
    // event, so look again on every show; a change re-anchors the pill.
    void plasmaWorkAreas.refresh();
    return this._mainWindowPlacementCoordinator.request(
      () => this._resolveActiveDisplay(targetPidPromise),
      (activeDisplay, isCurrent) =>
        this._enqueueMainWindowMutation(() =>
          this._performActiveDisplayReposition(activeDisplay, isCurrent)
        )
    );
  }

  _performActiveDisplayReposition(activeDisplay, isCurrent) {
    if (!isCurrent() || !this.mainWindow || this.mainWindow.isDestroyed()) {
      return { applied: false, reason: "superseded" };
    }

    const currentBounds = this.mainWindow.getBounds();
    const currentDisplay = this._getMainWindowDisplayFor(currentBounds);

    if (currentDisplay.id === activeDisplay.id) {
      // Nearest-display math can't tell "on this display" from "just past its
      // edge", so a rearranged monitor can leave the panel stranded in dead
      // space, looking like the overlay vanished. Pull it back before showing it.
      const clamped = WindowPositionUtil.clampToWorkArea(currentBounds, currentDisplay);
      if (clamped.x !== currentBounds.x || clamped.y !== currentBounds.y) {
        const clampedBounds = { ...currentBounds, ...clamped };
        this._clearRendererResizeMask();
        this.mainWindow.setBounds(clampedBounds);
        this._lastResizeBounds = { ...clampedBounds };
        this._baseBoundsBeforeResize = null;
        return { applied: true, bounds: clampedBounds };
      }
      return { applied: false, reason: "same-display" };
    }

    const newPos = this._mainWindowStartBounds(activeDisplay, currentBounds);
    debugLogger.debug(
      "[WindowManager] Moving dictation panel to the active display",
      { from: currentBounds, to: newPos, displayId: activeDisplay.id },
      "window"
    );
    return this._moveMainWindowTo(newPos);
  }

  _moveMainWindowTo(newPos) {
    this._clearRendererResizeMask();
    this.mainWindow.setBounds(newPos);
    // An intentional native move. Keep resize restoration from treating the
    // old display's bounds as the pill's base state.
    this._lastResizeBounds = { ...newPos };
    this._baseBoundsBeforeResize = null;
    this._activeHorizontalDirection = null;
    this._notifyMainWindowHorizontalDirection();
    return { applied: true, bounds: newPos };
  }

  // Corrected work areas can arrive after the pill was placed: plasmashell
  // answers after startup, or a panel changed. The pill moves to its
  // display's anchor.
  _reanchorMainWindow() {
    return this._enqueueMainWindowMutation(() => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
      const currentBounds = this.mainWindow.getBounds();
      const display = this._getMainWindowDisplayFor(currentBounds);
      const newPos = this._mainWindowStartBounds(display, currentBounds);
      if (newPos.x === currentBounds.x && newPos.y === currentBounds.y) return;
      debugLogger.debug(
        "[WindowManager] Re-anchoring dictation panel to the corrected work area",
        { from: currentBounds, to: newPos },
        "window"
      );
      this._moveMainWindowTo(newPos);
    });
  }

  showDictationPanel(options = {}) {
    if (this._onboardingActive) return;
    const { focus = false, reposition = false, targetPidPromise } = options;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (this._assistantPanelOpen) {
      // The open panel owns geometry (no reposition), but it must never be
      // left invisible: surface the window if something hid it.
      if (!this.mainWindow.isVisible()) this.mainWindow.showInactive();
      if (focus) this.mainWindow.focus();
      return;
    }
    if (reposition) {
      void this._repositionToActiveDisplay(targetPidPromise);
    }
    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore();
    }
    if (!this.mainWindow.isVisible()) {
      if (typeof this.mainWindow.showInactive === "function") {
        this.mainWindow.showInactive();
      } else {
        this.mainWindow.show();
      }
    }
    if (focus) {
      this.mainWindow.focus();
    }
  }

  setOnboardingActive(active) {
    const nextActive = active === true;
    if (!nextActive) this.permissionGuide?.close();
    if (nextActive === this._onboardingActive) {
      if (nextActive) this._hideNormalAppSurfaces();
      return true;
    }

    if (nextActive) {
      this._onboardingActive = true;
      this.sendCancelDictation();
      this._hideNormalAppSurfaces();
      return true;
    }

    this.sendCancelDictation();
    this.hideDictationPanel();
    this._onboardingActive = false;
    return true;
  }

  _hideNormalAppSurfaces() {
    this.hideDictationPanel();
    this.hideTranscriptionPreview();
    this.hideAgentDictationPill();
  }

  _clearControlPanelVisibilityTimer() {
    clearTimeout(this._controlPanelVisibilityTimer);
    this._controlPanelVisibilityTimer = null;
  }

  _showControlPanel({ onlyBeforeFirstShow = false } = {}) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    // onlyBeforeFirstShow reveals a new panel only while its visibility timer is pending;
    // after that, a hidden or minimized panel stays as the user left it.
    if (onlyBeforeFirstShow && this._controlPanelVisibilityTimer === null) return;
    // Cancel the backstop either way: once the window has been shown on purpose,
    // a later timer firing could pull it back out of the tray.
    this._clearControlPanelVisibilityTimer();
    if (win.isVisible()) return;
    this.showControlPanel();
  }

  // Every path that opens the control panel comes through here. The Dock is
  // reported first: on an active app dock.show() activates the Dock and then
  // re-activates the app, which macOS does not honour, so a window surfaced
  // before it is left behind the previously frontmost app. show() runs even
  // for a visible window, since on macOS it activates the app while another
  // app is active and focus() does not. `activate: false` skips that for an
  // open panel, for openers that send the user to another app: the panel
  // updates behind it.
  showControlPanel({ activate = true } = {}) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    this._clearControlPanelVisibilityTimer();
    dockManager.setControlPanelVisible(true);
    if (win.isMinimized()) win.restore();
    if (activate || !win.isVisible()) win.show();
    win.focus();
  }

  // The control panel shows the microphone screen while the mic can't be used.
  // A new panel shows itself once its renderer picks that screen and its size,
  // so only a panel that was shown before and hidden to the tray is shown here.
  showMicrophoneRequired() {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return this.createControlPanelWindow();
    if (this._controlPanelVisibilityTimer === null) this.showControlPanel();
  }

  // Compact onboarding starts at smaller bounds, but both modes expose the
  // complete window-control contract so a frameless window never traps the
  // user in setup.
  _applyOnboardingWindowChrome(win, mode) {
    const expanded = mode === "expanded";
    win.setResizable(true);
    win.setMinimizable(true);
    win.setMaximizable(true);
    win.setClosable(true);
    win.setFullScreenable(false);
    // Floor at the mode's canonical size so no step renders below the bounds
    // it was designed for — clamped to the work area, or a 1366x768-class
    // display could never fit (and setContentBounds would fight the minimum).
    const floor = expanded ? ONBOARDING_WINDOW_SIZES.EXPANDED : ONBOARDING_WINDOW_SIZES.COMPACT;
    const { workArea } = screen.getDisplayMatching(win.getBounds());
    win.setMinimumSize(
      Math.min(floor.width, workArea.width),
      Math.min(floor.height, workArea.height)
    );
    if (process.platform === "darwin" && typeof win.setWindowButtonVisibility === "function") {
      win.setWindowButtonVisibility(true);
    }
  }

  setOnboardingWindowMode(mode) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return false;
    if (!new Set(["compact", "expanded", "restore"]).has(mode)) return false;
    if (mode !== "restore" && (win.isFullScreen() || win.isMaximized())) {
      // Entering onboarding from a maximized/fullscreen control panel must not
      // refuse: each mode is applied at its canonical centered bounds, which
      // only take effect from a normal window state. Both modes stay
      // maximizable, so the user can simply maximize again afterwards.
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isMaximized()) win.unmaximize();
    }

    const current = win.getContentBounds();
    const { workArea } = screen.getDisplayMatching(win.getBounds());

    if (mode === "restore") {
      // A maximized/fullscreen window the user made keeps its bounds, but the
      // chrome state below must still be restored and the tracking cleared —
      // refusing outright left setFullScreenable(false) and onboarding's
      // minimum-size floor on the control panel for the rest of its life.
      if (!win.isFullScreen() && !win.isMaximized() && this._onboardingRestoreBounds) {
        win.setContentBounds(clampedBounds(this._onboardingRestoreBounds, workArea), true);
      }
      const state = this._onboardingWindowState;
      if (state) {
        win.setResizable(state.resizable);
        win.setMinimizable(state.minimizable);
        win.setMaximizable(state.maximizable);
        win.setClosable(state.closable);
        win.setFullScreenable(state.fullscreenable);
        if (state.minimumSize) win.setMinimumSize(...state.minimumSize);
      }
      if (process.platform === "darwin" && typeof win.setWindowButtonVisibility === "function") {
        win.setWindowButtonVisibility(true);
      }
      this._onboardingRestoreBounds = null;
      this._onboardingWindowMode = null;
      this._onboardingWindowState = null;
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    if (!this._onboardingRestoreBounds) {
      this._onboardingRestoreBounds = current;
      this._onboardingWindowState = {
        resizable: win.isResizable(),
        minimizable: win.isMinimizable(),
        maximizable: win.isMaximizable(),
        closable: win.isClosable(),
        fullscreenable: win.isFullScreenable(),
        minimumSize: win.getMinimumSize(),
      };
    }

    this._applyOnboardingWindowChrome(win, mode);

    if (this._onboardingWindowMode === mode) {
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    const target =
      mode === "compact" ? ONBOARDING_WINDOW_SIZES.COMPACT : ONBOARDING_WINDOW_SIZES.EXPANDED;
    const next = centeredBounds(current, target, workArea);
    if (
      current.x === next.x &&
      current.y === next.y &&
      current.width === next.width &&
      current.height === next.height
    ) {
      this._onboardingWindowMode = mode;
      this._showControlPanel({ onlyBeforeFirstShow: true });
      return true;
    }

    win.setContentBounds(next, true);
    this._onboardingWindowMode = mode;
    this._showControlPanel({ onlyBeforeFirstShow: true });
    return true;
  }

  hideControlPanelToTray() {
    if (!this.controlPanelWindow || this.controlPanelWindow.isDestroyed()) {
      return;
    }

    // An explicit hide is authoritative: the visibility backstop exists to
    // rescue a window that never got shown, and letting it fire now would
    // pull the panel (and the Dock icon) back out of the tray.
    this._clearControlPanelVisibilityTimer();
    // The guide cannot watch the panel's hide event (occlusion fires it too),
    // so the one real hide path tells it.
    this.permissionGuide?.close(false, true);
    // The page stays loaded, but its pairing code must not go on.
    this.controlPanelWindow.webContents.send("control-panel-hidden");
    this.controlPanelWindow.hide();
    dockManager.setControlPanelVisible(false);
  }

  hideDictationPanel() {
    // An open panel, or a command still thinking toward one, must not lose
    // its window (a PTT tap during thinking used to hide it — the panel then
    // opened invisibly and nothing could show it again).
    if (this._assistantPanelOpen || this._assistantPanelBusy) return;
    this._mainWindowPlacementCoordinator.cancelPending();
    if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.hide();
  }

  positionAgentDictationPill() {
    const pillWindow = this.agentDictationPillWindow;
    if (
      !pillWindow ||
      pillWindow.isDestroyed() ||
      !this.mainWindow ||
      this.mainWindow.isDestroyed()
    ) {
      return;
    }

    const mainBounds = this.mainWindow.getBounds();
    const display = plasmaWorkAreas.resolve(screen.getDisplayMatching(mainBounds));
    const mainSide = resolveHorizontalWindowDirection(
      mainBounds,
      display,
      this._panelStartPosition
    );
    const oppositeEdge = mainSide === "right" ? "bottom-left" : "bottom-right";
    const horizontalDirection = oppositeEdge === "bottom-left" ? "left" : "right";
    const directionChanged = horizontalDirection !== this._agentDictationPillHorizontalDirection;
    this._agentDictationPillHorizontalDirection = horizontalDirection;
    pillWindow.setBounds(
      WindowPositionUtil.getMainWindowPosition(display, this._agentDictationPillSize, oppositeEdge)
    );
    if (directionChanged) this._sendAgentDictationPillState();
  }

  resizeAgentDictationPillToContent(surfaceHeight = null) {
    const pillWindow = this.agentDictationPillWindow;
    if (
      !pillWindow ||
      pillWindow.isDestroyed() ||
      !this.mainWindow ||
      this.mainWindow.isDestroyed()
    ) {
      return { success: false, message: "Window not available" };
    }

    const mainBounds = this.mainWindow.getBounds();
    const display = plasmaWorkAreas.resolve(screen.getDisplayMatching(mainBounds));
    const nextSize =
      surfaceHeight === null
        ? AGENT_DICTATION_PILL_SIZE
        : fitAssistantContentWindowToWorkArea(surfaceHeight, display.workArea || display.bounds);
    const currentBounds = pillWindow.getBounds();
    const changed =
      currentBounds.width !== nextSize.width || currentBounds.height !== nextSize.height;
    this._agentDictationPillSize = nextSize;
    this.positionAgentDictationPill();
    return { success: true, bounds: pillWindow.getBounds(), changed };
  }

  showAgentDictationPill() {
    if (this._onboardingActive) return;
    if (!this._assistantPanelOpen || !this.mainWindow || this.mainWindow.isDestroyed()) return;

    let pillWindow = this.agentDictationPillWindow;
    if (!pillWindow || pillWindow.isDestroyed()) {
      pillWindow = new BrowserWindow({
        ...NOTIFICATION_WINDOW_CONFIG,
        ...AGENT_DICTATION_PILL_SIZE,
      });
      this.agentDictationPillWindow = pillWindow;
      this._agentDictationPillReady = false;
      this._agentDictationPillSize = AGENT_DICTATION_PILL_SIZE;
      // Registered lazily with the first companion window (screen.on in the
      // constructor would fire before `screen` is usable in some test/boot orders)
      // and kept for the app's lifetime; positionAgentDictationPill no-ops safely
      // when no pill exists.
      if (!this._agentDictationPillScreenListener) {
        this._agentDictationPillScreenListener = () => this.positionAgentDictationPill();
        screen.on("display-metrics-changed", this._agentDictationPillScreenListener);
        screen.on("display-added", this._agentDictationPillScreenListener);
        screen.on("display-removed", this._agentDictationPillScreenListener);
      }
      // The companion exists only while the content-protected Agent panel is
      // open; keep it out of screen shares along with the panel it accompanies.
      pillWindow.setContentProtection(true);
      this._applyAgentDictationPillClickThrough(pillWindow, true);

      pillWindow.on("closed", () => {
        if (this.agentDictationPillWindow !== pillWindow) return;
        this.agentDictationPillWindow = null;
        this._agentDictationPillReady = false;
        this._agentDictationPillSize = AGENT_DICTATION_PILL_SIZE;
      });
      pillWindow.webContents.on("did-finish-load", () => {
        if (this.agentDictationPillWindow !== pillWindow) return;
        this._agentDictationPillReady = true;
        this._sendAgentDictationPillState();
        this.showAgentDictationPill();
      });
      pillWindow.webContents.on("render-process-gone", (_event, details) => {
        if (this.agentDictationPillWindow !== pillWindow) return;
        // "clean-exit" is benign teardown already handled by the `closed`
        // listener below; tear down on every other reason (a blocklist, not
        // an allowlist) so an abnormal reason we don't yet have a name for
        // still fails closed instead of leaving a dead renderer marked ready.
        if (details?.reason === "clean-exit") return;
        debugLogger.warn(
          "Agent dictation pill renderer gone; closing so the next press recreates it",
          { reason: details?.reason, exitCode: details?.exitCode },
          "window"
        );
        // Readiness must drop immediately: with a dead renderer the fail-closed
        // dictation gate would otherwise approve recordings nobody can see.
        this._agentDictationPillReady = false;
        if (!pillWindow.isDestroyed()) pillWindow.close();
      });

      const loadPromise =
        process.env.NODE_ENV === "development"
          ? DevServerManager.waitForDevServer().then(() =>
              pillWindow.loadURL(`${DevServerManager.DEV_SERVER_URL}?agent-dictation-pill=true`)
            )
          : (() => {
              const fileInfo = DevServerManager.getAppFilePath(false);
              if (!fileInfo) return Promise.reject(new Error("Failed to get app file path"));
              return pillWindow.loadFile(fileInfo.path, {
                query: { ...fileInfo.query, "agent-dictation-pill": "true" },
              });
            })();
      void loadPromise.catch((error) => {
        debugLogger.warn("Failed to load Agent dictation pill", { error: error.message }, "window");
        if (!pillWindow.isDestroyed()) pillWindow.close();
      });
      return;
    }

    if (!this._agentDictationPillReady) return;
    this.positionAgentDictationPill();
    WindowPositionUtil.setupAlwaysOnTop(pillWindow);
    if (!pillWindow.isVisible()) pillWindow.showInactive();
    pillWindow.moveTop?.();
  }

  hideAgentDictationPill() {
    const pillWindow = this.agentDictationPillWindow;
    if (!pillWindow || pillWindow.isDestroyed()) return;
    if (pillWindow.isVisible()) pillWindow.hide();
    if (this._agentDictationPillReady) pillWindow.webContents.send("preview-hide");
    // A hover-captured window never sees its mouseleave once hidden; reset so
    // the next show cannot start out swallowing clicks under stale capture.
    this._applyAgentDictationPillClickThrough(pillWindow, true);
    this._agentDictationPillSize = AGENT_DICTATION_PILL_SIZE;
    this.positionAgentDictationPill();
  }

  setAgentDictationPillInteractivity(interactive) {
    const pillWindow = this.agentDictationPillWindow;
    if (!pillWindow || pillWindow.isDestroyed()) return;
    this._applyAgentDictationPillClickThrough(pillWindow, !interactive);
  }

  // Like the dictation pill, the companion is
  // click-through on macOS so its transparent bounds never swallow clicks
  // meant for the app beneath; hovering re-captures via IPC. Windows
  // forwarding is unreliable for floating panels and Linux ignores `forward`
  // (one hover-out would strand the pill unreachable, #1456), so both keep
  // normal hit-testing.
  _applyAgentDictationPillClickThrough(pillWindow, clickThrough) {
    if (process.platform !== "darwin") return;
    if (clickThrough) pillWindow.setIgnoreMouseEvents(true, { forward: true });
    else pillWindow.setIgnoreMouseEvents(false);
  }

  isDictationPanelVisible() {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      return false;
    }

    if (this.mainWindow.isMinimized && this.mainWindow.isMinimized()) {
      return false;
    }

    return this.mainWindow.isVisible();
  }

  registerMainWindowEvents() {
    if (!this.mainWindow) {
      return;
    }

    const win = this.mainWindow;
    // backgroundThrottling:false keeps document.visibilityState visible even
    // after hide(). Native visibility owns the input-region updates.
    for (const event of ["show", "hide", "minimize", "restore"]) {
      win.on(event, () => {
        win.webContents.send(
          "main-window-visibility-changed",
          win.isVisible() && !win.isMinimized()
        );
      });
    }

    if (process.platform === "linux") {
      // A click never focuses the pill, so returning to an open assistant
      // panel from another app has to take focus again. isFocused() follows X
      // focus, so this misses a compositor that hands the keyboard to a native
      // Wayland app without moving X focus off the pill. A request still in
      // flight already covers the click, and repeats would queue behind it.
      win.webContents.on("input-event", (_event, input) => {
        if (
          input.type === "mouseDown" &&
          this._assistantPanelOpen &&
          !win.isFocused() &&
          !this._linuxFocusRequest
        ) {
          this._focusLinuxMainWindow();
        }
      });
    }

    this.mainWindow.once("ready-to-show", () => {
      this.enforceMainWindowOnTop();
    });

    this.mainWindow.on("show", () => {
      this.enforceMainWindowOnTop();
      if (this._assistantPanelOpen) this.showAgentDictationPill();
    });

    this.mainWindow.on("focus", () => {
      this.enforceMainWindowOnTop();
      if (this._assistantPanelOpen) this.showAgentDictationPill();
    });

    this.mainWindow.on("move", () => this.positionAgentDictationPill());

    this.mainWindow.on("closed", () => {
      this.dragManager.cleanup();
      const pillWindow = this.agentDictationPillWindow;
      if (pillWindow && !pillWindow.isDestroyed()) pillWindow.close();
      this.mainWindow = null;
    });
  }

  enforceMainWindowOnTop() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      WindowPositionUtil.setupAlwaysOnTop(this.mainWindow);
    }
  }

  sendToControlPanel(channel, data) {
    const win = this.controlPanelWindow;
    if (!win || win.isDestroyed()) return;
    // Not isLoading(): that is also true while a plugin's page loads, and then did-finish-load never comes.
    if (win.webContents.isLoadingMainFrame()) {
      win.webContents.once("did-finish-load", () => {
        if (!win.isDestroyed()) win.webContents.send(channel, data);
      });
    } else {
      win.webContents.send(channel, data);
    }
  }

  refreshLocalizedUi() {
    MenuManager.setupMainMenu(() => this.openSettings());

    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      MenuManager.setupControlPanelMenu(this.controlPanelWindow, () => this.openSettings());
      this.controlPanelWindow.setTitle(i18nMain.t("window.controlPanelTitle"));
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.setTitle(i18nMain.t("window.voiceRecorderTitle"));
    }
  }

  // A named section waits here like a note navigation: a control panel created
  // by this call registers its show-settings listener only after the event.
  async openSettings(section) {
    if (section) this._pendingSettingsSection = section;
    await this.createControlPanelWindow();
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.controlPanelWindow.webContents.send("show-settings");
    }
  }

  consumePendingSettingsSection() {
    const section = this._pendingSettingsSection;
    this._pendingSettingsSection = null;
    return section;
  }

  // Edit on the "Added to your dictionary" toast: the Dictionary page opens with
  // this word ready to edit. The word waits here like a settings section.
  async openDictionaryWord(word) {
    this._pendingDictionaryWord = word;
    await this.createControlPanelWindow();
    if (this.controlPanelWindow && !this.controlPanelWindow.isDestroyed()) {
      this.controlPanelWindow.webContents.send("show-dictionary-word");
    }
  }

  consumePendingDictionaryWord() {
    const word = this._pendingDictionaryWord;
    this._pendingDictionaryWord = null;
    return word;
  }

  showLoadFailureDialog(windowName, errorCode, errorDescription, validatedURL) {
    if (this.loadErrorShown) {
      return;
    }
    this.loadErrorShown = true;
    const detailLines = [
      i18nMain.t("dialog.loadFailure.detail.window", { windowName }),
      i18nMain.t("dialog.loadFailure.detail.error", { errorCode, errorDescription }),
      validatedURL ? i18nMain.t("dialog.loadFailure.detail.url", { url: validatedURL }) : null,
      i18nMain.t("dialog.loadFailure.detail.hint"),
    ].filter(Boolean);
    dialog.showMessageBox({
      type: "error",
      title: i18nMain.t("dialog.loadFailure.title"),
      message: i18nMain.t("dialog.loadFailure.message"),
      detail: detailLines.join("\n"),
    });
  }
}

module.exports = WindowManager;
