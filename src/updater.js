const { app } = require("electron");
const { once } = require("node:events");
const autoUpdater =
  process.platform === "win32"
    ? new (require("./helpers/windowsUpdater"))()
    : require("electron-updater").autoUpdater;
const debugLogger = require("./helpers/debugLogger");
const { shutdownAll } = require("./helpers/sidecarRegistry");

// Updates come from this repo's GitHub releases: the "publish" block in
// electron-builder.json, which the build writes into app-update.yml.
// Only the NSIS installer, the macOS app and an AppImage can replace
// themselves. Other Linux packages are updated outside the app.
// macOS updates pass Squirrel.Mac's signature check because every build is
// signed with the same self-signed certificate (.github/workflows/release.yml).
const isUpdaterSupported =
  process.platform === "win32" ||
  process.platform === "darwin" ||
  (process.platform === "linux" && !!process.env.APPIMAGE);

const STARTUP_DELAY_MS = 3000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const INSTALL_CHECK_LIMIT_MS = 10000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class UpdateManager {
  constructor() {
    this.windowManager = null;
    this.downloadedVersion = null;
    this.progress = null;
    this.checking = null;
    this.installing = null;
    this.isStopping = false;
    this.isQuittingForUpdate = false;
    this.updateCheckInterval = null;
    this.handleBeforeQuitForUpdate = null;
  }

  setWindowManager(windowManager) {
    this.windowManager = windowManager;
  }

  // Downloads in the background and installs on quit; the control panel
  // offers a restart to apply it sooner.
  start() {
    if (!app.isPackaged || !isUpdaterSupported) return;

    // checkAndDownload starts each download itself, after it stops offering the
    // older one. So a check that finds the same release again does nothing.
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on("error", (error) => {
      debugLogger.warn("Update check failed", { error: error?.message }, "updater");
    });

    // Emitted on Electron's own autoUpdater before any window closes.
    this.handleBeforeQuitForUpdate = () => {
      this.isQuittingForUpdate = true;
      if (this.windowManager) {
        this.windowManager.isQuitting = true;
        this.windowManager.hotkeyManager?.unregisterAll();
      }
    };
    require("electron").autoUpdater.on("before-quit-for-update", this.handleBeforeQuitForUpdate);

    const check = () => this.checkForUpdates();
    setTimeout(check, STARTUP_DELAY_MS);
    this.updateCheckInterval = setInterval(check, CHECK_INTERVAL_MS);
  }

  getDownloadedVersion() {
    return this.downloadedVersion;
  }

  sendToControlPanel(channel, payload) {
    const win = this.windowManager?.controlPanelWindow;
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }

  reportProgress(progress) {
    this.progress = progress;
    this.sendToControlPanel("update-progress", progress);
    return progress;
  }

  async checkForUpdates() {
    const currentVersion = app.getVersion();
    if (!app.isPackaged) return { status: "dev", currentVersion };
    if (!isUpdaterSupported) return { status: "unsupported", currentVersion };

    // Keep checking after a download, so a newer release replaces it.
    if (!this.checking) {
      this.checking = this.checkAndDownload(currentVersion).finally(() => {
        this.checking = null;
        this.progress = null;
      });
    } else if (this.progress) {
      // Settings may have opened halfway through a background download.
      this.sendToControlPanel("update-progress", this.progress);
    }
    return this.checking;
  }

  async checkAndDownload(currentVersion) {
    // The Mac download promise ends when the ZIP is served to Squirrel.
    // Only its native update-downloaded event confirms it passed verification.
    const controller = new AbortController();
    const verified =
      process.platform === "darwin"
        ? once(require("electron").autoUpdater, "update-downloaded", {
            signal: controller.signal,
          }).then(
            () => true,
            () => false
          )
        : null;
    // Electron only reports progress if a listener exists when the download starts.
    const onProgress = ({ percent }) => {
      if (this.progress?.status !== "downloading") return;
      const whole = Math.floor(percent);
      // A partial download that fails starts again as a full one. Never go back.
      if (whole > (this.progress.percent ?? -1)) {
        this.reportProgress({ ...this.progress, percent: whole });
      }
    };
    autoUpdater.on("download-progress", onProgress);
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result) return { status: "error", currentVersion };
      if (!result.isUpdateAvailable) return { status: "current", currentVersion };
      const version = result.updateInfo.version;
      // A download would delete the installer that starts in a moment.
      if (version === this.downloadedVersion || this.isStopping) {
        return { status: "ready", currentVersion, updateVersion: this.downloadedVersion };
      }
      // A newer download deletes the older installer from electron-updater's
      // cache, so there is nothing to install until it ends. An install on
      // quit would run the missing file (on Linux it deletes the AppImage
      // first). macOS keeps the older update in Squirrel and needs this on.
      if (this.downloadedVersion && process.platform !== "darwin") {
        autoUpdater.autoInstallOnAppQuit = false;
      }
      this.downloadedVersion = null;
      this.reportProgress({ status: "downloading", currentVersion, updateVersion: version });
      await autoUpdater.downloadUpdate();
      if (verified) {
        this.reportProgress({ status: "preparing", currentVersion, updateVersion: version });
        if (!(await verified)) {
          return this.reportProgress({ status: "downloadError", currentVersion });
        }
      }

      this.downloadedVersion = version;
      autoUpdater.autoInstallOnAppQuit = true;
      debugLogger.info("Update downloaded", { version }, "updater");
      this.sendToControlPanel("update-downloaded", { version });
      return { status: "ready", currentVersion, updateVersion: version };
    } catch {
      if (this.progress) return this.reportProgress({ status: "downloadError", currentVersion });
      // Without internet, the downloaded update can still be installed.
      if (this.downloadedVersion) {
        return { status: "ready", currentVersion, updateVersion: this.downloadedVersion };
      }
      return { status: "error", currentVersion };
    } finally {
      autoUpdater.removeListener("download-progress", onProgress);
      // Remove both native listeners even on a failed check or an up-to-date install.
      controller.abort();
    }
  }

  installUpdate() {
    if (!this.installing) {
      this.installing = this.checkAndInstall().finally(() => {
        this.installing = null;
      });
    }
    return this.installing;
  }

  // Looks for a newer release first, so a click always ends with the newest one.
  async checkAndInstall() {
    // Without an answer in time, install the update that is already here.
    await Promise.race([this.checkForUpdates(), wait(INSTALL_CHECK_LIMIT_MS)]);
    for (;;) {
      // A newer release took its place: wait for that download.
      if (!this.downloadedVersion) await this.checking;
      if (!this.windowManager?.isDictationActive()) break;
      // Don't cut a dictation that runs now, or its paste, which comes right after.
      // A check can find a newer release in this time, so look again.
      while (this.windowManager.isDictationActive()) await wait(500);
      await wait(2000);
    }
    if (!this.downloadedVersion) return false;
    // The installer kills the app, and Kiita ends with it. So they end their work first, as on a
    // normal quit: the text for a phone, a Retry or an Upload can still run on the graphics card.
    this.isStopping = true;
    // The installer would cut a dictation that starts now.
    this.windowManager?.setOnboardingActive(true);
    await shutdownAll(true);
    this.isStopping = false;
    // Silent on Windows, so the NSIS installer shows no wizard; relaunch after.
    // macOS ignores both arguments: Squirrel.Mac swaps the app and relaunches it.
    if (autoUpdater.quitAndInstall(true, true) === false) {
      this.downloadedVersion = null;
      this.windowManager?.setOnboardingActive(false);
      return false;
    }
    return true;
  }

  cleanup() {
    clearInterval(this.updateCheckInterval);
    this.updateCheckInterval = null;
    if (this.handleBeforeQuitForUpdate) {
      require("electron").autoUpdater.removeListener(
        "before-quit-for-update",
        this.handleBeforeQuitForUpdate
      );
      this.handleBeforeQuitForUpdate = null;
    }
  }
}

module.exports = UpdateManager;
