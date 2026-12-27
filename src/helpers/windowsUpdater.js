const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { NsisUpdater } = require("electron-updater");
const { verifyUpdate, verifyInstaller, verifyInstallerSync } = require("./windows-update.cjs");

const publicKey = fs.readFileSync(path.join(__dirname, "windows-update.pem"));

// Keep a read handle that denies writes and deletion through process creation.
// Windows PowerShell ships with Windows. Never retry an unlocked path via the shell.
const launchInstaller = `
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:OW_INSTALLER, 'Open', 'Read', 'Read')
try {
  $path = $env:OW_INSTALLER
  while ($path) {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link' }
    $path = [IO.Path]::GetDirectoryName($path)
  }
  $hash = [Security.Cryptography.SHA512]::Create().ComputeHash($file)
  if ([Convert]::ToBase64String($hash) -cne $env:OW_SHA512) { throw 'Installer changed' }
  $start = [Diagnostics.ProcessStartInfo]::new($env:OW_INSTALLER, $env:OW_ARGS)
  $start.UseShellExecute = $false
  [Diagnostics.Process]::Start($start) | Out-Null
} finally { $file.Dispose() }
`;

class WindowsUpdater extends NsisUpdater {
  disableWebInstaller = true;
  verified = null;

  // GitHubProvider 6.8.12 merges latest.yml over the GitHub tag. Keep the original
  // tag from the same request so the file cannot replace it.
  async getUpdateInfoAndProvider() {
    const executor = this.httpExecutor;
    const request = executor.request;
    let tag;
    executor.request = async (options, ...args) => {
      const latest = options.path === "/raythurnvoid/only-whispers/releases/latest";
      const body = await request.call(executor, options, ...args);
      if (latest && body) tag = JSON.parse(body).tag_name;
      return body;
    };
    try {
      const result = await super.getUpdateInfoAndProvider();
      if (!tag || result.info.tag !== tag) throw new Error("Unexpected Only Whispers release");
      return result;
    } finally {
      executor.request = request;
    }
  }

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
      const args = ["--updated"];
      if (options.isSilent) args.push("/S");
      if (options.isForceRunAfter) args.push("--force-run");
      const powershell = path.join(
        process.env.SystemRoot,
        "System32/WindowsPowerShell/v1.0/powershell.exe"
      );
      childProcess.execFileSync(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", launchInstaller],
        {
          windowsHide: true,
          stdio: "ignore",
          env: {
            ...process.env,
            OW_INSTALLER: this.verified.path,
            OW_SHA512: this.verified.file.sha512,
            OW_ARGS: args.join(" "),
          },
        }
      );
      return true;
    } catch (error) {
      this.verified = null;
      // Force Electron to check the disk cache again on the next attempt.
      this.downloadedUpdateHelper = null;
      this.quitAndInstallCalled = false;
      throw error;
    }
  }

  quitAndInstall(...args) {
    super.quitAndInstall(...args);
    return this.quitAndInstallCalled;
  }
}

module.exports = WindowsUpdater;
