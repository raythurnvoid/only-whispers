const fs = require("node:fs");
const path = require("node:path");
const { NsisUpdater } = require("electron-updater");
const { verifyUpdate, verifyInstaller, verifyInstallerSync } = require("./windows-update.cjs");

const publicKey = fs.readFileSync(path.join(__dirname, "windows-update.pem"));

class WindowsUpdater extends NsisUpdater {
  disableWebInstaller = true;
  verified = null;

  verifyRelease(info) {
    const file = verifyUpdate("only-whispers", info, publicKey);
    if (info.tag !== `v${info.version}` || file.url !== `only-whispers-Setup-${info.version}.exe`) {
      throw new Error("Unexpected Only Whispers release");
    }
    return file;
  }

  onUpdateAvailable(info) {
    this.verifyRelease(info);
    super.onUpdateAvailable(info);
  }

  // NSIS reports success before it finishes the blockmap. Wait for both.
  dispatchUpdateDownloaded(event) {
    this.pendingEvent = event;
  }

  async doDownloadUpdate(options) {
    this.verified = null;
    const file = this.verifyRelease(options.updateInfoAndProvider.info);
    try {
      const result = await super.doDownloadUpdate(options);
      await verifyInstaller(result.updateFile, file);
      this.verified = { path: result.updateFile, file };
      super.dispatchUpdateDownloaded(this.pendingEvent);
      return result;
    } catch (error) {
      this.verified = null;
      await this.downloadedUpdateHelper?.clear();
      throw error;
    } finally {
      this.pendingEvent = null;
    }
  }

  // Both quitAndInstall and the normal quit handler call this synchronously.
  doInstall(options) {
    try {
      if (
        !this.verified ||
        this.installerPath !== this.verified.path ||
        this.downloadedUpdateHelper.packageFile != null
      ) {
        throw new Error("No verified Windows installer");
      }
      verifyInstallerSync(this.installerPath, this.verified.file);
    } catch (error) {
      this.verified = null;
      // Force Electron to check the disk cache again on the next attempt.
      this.downloadedUpdateHelper = null;
      this.quitAndInstallCalled = false;
      throw error;
    }
    return super.doInstall(options);
  }

  // NSIS can retry through elevate.exe after the first launch fails.
  async spawnLog(command, args) {
    if (command !== this.installerPath) verifyInstallerSync(args[0], this.verified.file);
    try {
      return await super.spawnLog(command, args);
    } catch (error) {
      // Do not open a missing installer through the shell if it reappears.
      if (error.code === "ENOENT") throw new Error("Windows installer disappeared");
      throw error;
    }
  }

  quitAndInstall(...args) {
    super.quitAndInstall(...args);
    return this.quitAndInstallCalled;
  }
}

module.exports = WindowsUpdater;
