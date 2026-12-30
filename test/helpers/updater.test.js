const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gzipSync } = require("node:zlib");

const updaterModulePath = require.resolve("../../src/updater.js");
const sidecarsModulePath = require.resolve("../../src/helpers/sidecarRegistry.js");
const originalLoad = Module._load;
const originalPlatform = process.platform;

function makeAutoUpdater() {
  const autoUpdater = Object.assign(new EventEmitter(), {
    checks: 0,
    downloads: 0,
    installs: [],
    checkForUpdates() {
      autoUpdater.checks += 1;
      return Promise.resolve({ isUpdateAvailable: false });
    },
    downloadUpdate() {
      autoUpdater.downloads += 1;
      return Promise.resolve();
    },
    quitAndInstall(...args) {
      autoUpdater.installs.push(args);
    },
  });
  return autoUpdater;
}

// updater.js requires electron lazily too, so the mocks stay until the test ends.
function createUpdateManager(t, { isPackaged = true, platform = "win32" } = {}) {
  const autoUpdater = makeAutoUpdater();
  const dictation = { active: false, blocked: false };
  const nativeUpdater = new EventEmitter();
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  delete require.cache[updaterModulePath];
  delete require.cache[sidecarsModulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron-updater") return { autoUpdater };
    if (request === "./helpers/windowsUpdater")
      return function () {
        return autoUpdater;
      };
    if (request === "electron") {
      return {
        app: { isPackaged, getVersion: () => "0.1.0" },
        autoUpdater: nativeUpdater,
      };
    }
    if (request.endsWith("/debugLogger")) return { info() {}, warn() {}, error() {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    delete require.cache[updaterModulePath];
    delete require.cache[sidecarsModulePath];
  });
  const UpdateManager = require(updaterModulePath);
  const sent = [];
  const manager = new UpdateManager();
  manager.setWindowManager({
    isDictationActive: () => dictation.active,
    setOnboardingActive: (active) => (dictation.blocked = active),
    controlPanelWindow: {
      isDestroyed: () => false,
      webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
    },
  });
  return { manager, autoUpdater, nativeUpdater, sent, dictation };
}

const available = (version) => async () => ({ isUpdateAvailable: true, updateInfo: { version } });
const tick = () => new Promise(setImmediate);

test("a dev run never checks for updates", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { manager, autoUpdater } = createUpdateManager(t, { isPackaged: false });
  manager.start();
  t.mock.timers.tick(5 * 60 * 60 * 1000);
  assert.deepEqual(await manager.checkForUpdates(), { status: "dev", currentVersion: "0.1.0" });
  assert.equal(autoUpdater.checks, 0);
  manager.cleanup();
});

test("an install without updater support never checks", async (t) => {
  const { manager, autoUpdater } = createUpdateManager(t, { platform: "freebsd" });
  manager.start();
  assert.deepEqual(await manager.checkForUpdates(), {
    status: "unsupported",
    currentVersion: "0.1.0",
  });
  assert.equal(autoUpdater.checks, 0);
  manager.cleanup();
});

test("an installed app checks at launch and every 4 hours", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { manager, autoUpdater } = createUpdateManager(t);
  manager.start();
  t.mock.timers.tick(3000);
  assert.equal(autoUpdater.checks, 1);
  await new Promise(setImmediate);
  t.mock.timers.tick(4 * 60 * 60 * 1000);
  assert.equal(autoUpdater.checks, 2);
  assert.equal(autoUpdater.autoDownload, false, "the app starts each download itself");
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  manager.cleanup();
});

test("Settings joins a background download and keeps the ready update for restart", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { manager, autoUpdater, sent } = createUpdateManager(t);
  const download = Promise.withResolvers();
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  t.mock.method(autoUpdater, "downloadUpdate", () => download.promise);
  manager.start();
  t.mock.timers.tick(3000);
  await new Promise(setImmediate);

  const downloading = { status: "downloading", currentVersion: "0.1.0", updateVersion: "0.2.0" };
  assert.deepEqual(sent, [{ channel: "update-progress", payload: downloading }]);
  autoUpdater.emit("download-progress", { percent: 42.8 });
  const progress = { channel: "update-progress", payload: { ...downloading, percent: 42 } };
  assert.deepEqual(sent.at(-1), progress);
  sent.length = 0;
  const fromSettings = manager.checkForUpdates();
  assert.deepEqual(sent, [progress], "opening Settings replays the current percentage");
  assert.equal(check.mock.callCount(), 1);
  download.resolve();
  const ready = { status: "ready", currentVersion: "0.1.0", updateVersion: "0.2.0" };
  assert.deepEqual(await fromSettings, ready);
  assert.equal(autoUpdater.listenerCount("download-progress"), 0);
  assert.deepEqual(await manager.checkForUpdates(), ready);
  assert.equal(check.mock.callCount(), 2, "a later check still asks for a newer release");
  manager.cleanup();
});

test("a later check downloads a newer release and installs only the newest", async (t) => {
  const { manager, autoUpdater, sent } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  assert.equal(manager.getDownloadedVersion(), "0.2.0");

  sent.length = 0;
  const ready = (updateVersion) => ({ status: "ready", currentVersion: "0.1.0", updateVersion });
  assert.deepEqual(await manager.checkForUpdates(), ready("0.2.0"));
  assert.equal(check.mock.callCount(), 2, "a later check asks again");
  assert.deepEqual(sent, [], "the same release shows no new download");
  assert.equal(autoUpdater.downloads, 1, "the same release is not downloaded again");

  const download = Promise.withResolvers();
  check.mock.mockImplementation(available("0.3.0"));
  t.mock.method(autoUpdater, "downloadUpdate", () => {
    assert.equal(manager.getDownloadedVersion(), null, "the older one is not offered any more");
    return download.promise;
  });
  autoUpdater.autoInstallOnAppQuit = true;
  const newer = manager.checkForUpdates();
  await tick();
  assert.equal(autoUpdater.autoInstallOnAppQuit, false, "no install on quit during the download");
  download.resolve();
  assert.deepEqual(await newer, ready("0.3.0"));
  assert.deepEqual(sent.at(-1), { channel: "update-downloaded", payload: { version: "0.3.0" } });
  assert.equal(autoUpdater.autoInstallOnAppQuit, true, "the newest installs on quit");
  assert.equal(await manager.installUpdate(), true);
});

test("Install finds a release that came out after the last check and installs that one", async (t) => {
  const { manager, autoUpdater } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  check.mock.mockImplementation(available("0.3.0"));
  const download = Promise.withResolvers();
  t.mock.method(autoUpdater, "downloadUpdate", () => download.promise);

  const click = manager.installUpdate();
  assert.equal(manager.installUpdate(), click, "a second click shares the first one");
  await tick();
  assert.deepEqual(autoUpdater.installs, [], "wait for the newer release");
  download.resolve();
  assert.equal(await click, true);
  assert.equal(manager.getDownloadedVersion(), "0.3.0");
  assert.deepEqual(autoUpdater.installs, [[true, true]]);
});

test("Install during a newer download waits for it instead of doing nothing", async (t) => {
  const { manager, autoUpdater } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  check.mock.mockImplementation(available("0.3.0"));
  const download = Promise.withResolvers();
  t.mock.method(autoUpdater, "downloadUpdate", () => download.promise);
  manager.checkForUpdates();
  await tick();

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const click = manager.installUpdate();
  click.then(() => (settled = true));
  t.mock.timers.tick(60000);
  await tick();
  assert.equal(settled, false, "the limit is for the check, not for the download");
  download.resolve();
  assert.equal(await click, true);
  assert.equal(check.mock.callCount(), 2, "the click joins the running download");
  assert.equal(manager.getDownloadedVersion(), "0.3.0");
});

test("Install uses the downloaded update when the check fails", async (t) => {
  const { manager, autoUpdater } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  check.mock.mockImplementation(async () => {
    throw new Error("offline");
  });
  assert.deepEqual(
    await manager.checkForUpdates(),
    { status: "ready", currentVersion: "0.1.0", updateVersion: "0.2.0" },
    "Settings still offers the restart"
  );
  assert.equal(await manager.installUpdate(), true);
  assert.equal(manager.getDownloadedVersion(), "0.2.0");
  assert.equal(autoUpdater.installs.length, 1);
});

test("Install uses the downloaded update when the check gives no answer", async (t) => {
  const { manager, autoUpdater } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  check.mock.mockImplementation(() => new Promise(() => {}));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const click = manager.installUpdate();
  t.mock.timers.tick(9999);
  await tick();
  assert.equal(autoUpdater.installs.length, 0);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(autoUpdater.installs.length, 1, "do not wait for the check any longer");
  assert.equal(await click, true);
});

test("Install reports a newer download that fails, and the next click tries again", async (t) => {
  const { manager, autoUpdater } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  check.mock.mockImplementation(available("0.3.0"));
  const download = t.mock.method(autoUpdater, "downloadUpdate", async () => {
    throw new Error("connection lost");
  });
  assert.equal(await manager.installUpdate(), false);
  assert.deepEqual(autoUpdater.installs, []);
  download.mock.mockImplementation(async () => {});
  assert.equal(await manager.installUpdate(), true);
  assert.equal(manager.getDownloadedVersion(), "0.3.0");
});

test("a rejected Windows install unblocks dictation and the next check downloads again", async (t) => {
  const { manager, autoUpdater, dictation } = createUpdateManager(t);
  t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  t.mock.method(autoUpdater, "quitAndInstall", () => false);
  assert.equal(await manager.installUpdate(), false);
  assert.equal(dictation.blocked, false);
  assert.equal(manager.getDownloadedVersion(), null);
  await manager.checkForUpdates();
  assert.equal(autoUpdater.downloads, 2);
});

test("Install waits for a dictation and its paste to end", async (t) => {
  const { manager, autoUpdater, dictation } = createUpdateManager(t);
  t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dictation.active = true;
  const click = manager.installUpdate();
  await tick();
  t.mock.timers.tick(500);
  await tick();
  dictation.active = false;
  t.mock.timers.tick(500);
  await tick();
  assert.deepEqual(autoUpdater.installs, [], "the paste comes right after the dictation");
  t.mock.timers.tick(2000);
  assert.equal(await click, true);
  assert.equal(autoUpdater.installs.length, 1);
});

test("Install waits for a newer release that a check finds during the dictation", async (t) => {
  const { manager, autoUpdater, dictation } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  dictation.active = true;
  let settled = false;
  const click = manager.installUpdate();
  click.then(() => (settled = true));
  await tick();
  check.mock.mockImplementation(available("0.3.0"));
  const download = Promise.withResolvers();
  t.mock.method(autoUpdater, "downloadUpdate", () => download.promise);
  manager.checkForUpdates();
  await tick();
  dictation.active = false;
  t.mock.timers.tick(500);
  await tick();
  t.mock.timers.tick(2000);
  await tick();
  assert.equal(settled, false, "the newer download still runs");
  download.resolve();
  assert.equal(await click, true);
  assert.equal(manager.getDownloadedVersion(), "0.3.0");
});

test("Install lets the speech and cleanup programs end first, at most 8 seconds", async (t) => {
  const { manager, autoUpdater, dictation } = createUpdateManager(t);
  const { register } = require(sidecarsModulePath);
  const check = t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  await manager.checkForUpdates();
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let ended = false;
  register("speech", async (forUpdate) => {
    assert.equal(forUpdate, true, "the shared model stays loaded for the new version");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    ended = true;
  });
  register("hangs", () => new Promise(() => {}));
  const click = manager.installUpdate();
  await tick();
  t.mock.timers.tick(1500);
  await tick();
  assert.equal(ended, true, "the programs are asked to end");
  assert.deepEqual(autoUpdater.installs, [], "the installer waits for them");
  assert.equal(dictation.blocked, true, "no new dictation starts in this time");

  // The check of every 4 hours comes now.
  check.mock.mockImplementation(available("0.3.0"));
  await manager.checkForUpdates();
  assert.equal(autoUpdater.downloads, 1, "a newer download would delete this installer");
  t.mock.timers.tick(6499);
  await tick();
  assert.deepEqual(autoUpdater.installs, []);
  t.mock.timers.tick(1);
  assert.equal(await click, true);
  assert.equal(autoUpdater.installs.length, 1, "a program that hangs does not hold the update");
});

test("the bar never goes back when a partial download starts again as a full one", async (t) => {
  const { manager, autoUpdater, sent } = createUpdateManager(t);
  t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  t.mock.method(autoUpdater, "downloadUpdate", async () => {
    for (const percent of [0, 60, 0, 30, 61, 100])
      autoUpdater.emit("download-progress", { percent });
  });
  await manager.checkForUpdates();
  const bar = sent.map(({ payload }) => payload.percent).filter((percent) => percent !== undefined);
  assert.deepEqual(bar, [0, 60, 61, 100]);
});

// electron-updater before 6.8.12 used the block map of the downloaded update with the
// installer of the running version. The partial download then always failed at 100%
// and the whole installer was downloaded after it.
test("a newer release is compared with the installed version, not the waiting update", async (t) => {
  const { NsisUpdater } = require("electron-updater");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-updater-"));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const blockMap = (size) =>
    gzipSync(
      JSON.stringify({ version: "2", files: [{ offset: 0, checksums: ["a"], sizes: [size] }] })
    );
  fs.writeFileSync(path.join(cacheDir, "installer.exe"), Buffer.alloc(1000)); // 0.1.0 runs
  fs.writeFileSync(path.join(cacheDir, "current.blockmap"), blockMap(1200)); // 0.2.0 waits

  const updater = new NsisUpdater(null, { version: "0.1.0" });
  updater.logger = null;
  updater.downloadedUpdateHelper = { cacheDir, cacheDirForPendingUpdate: path.join(cacheDir, "p") };
  const url = (version) => new URL(`https://example.com/Setup-${version}.exe.blockmap`);
  const requested = [];
  updater.httpExecutor = {
    downloadToBuffer: async ({ href }) => {
      requested.push(href);
      return blockMap(1000);
    },
  };
  const provider = { getBlockMapFiles: () => [url("0.1.0"), url("0.3.0")] };
  await updater.differentialDownloadInstaller(
    { url: url("0.3.0"), info: { size: 1000 } },
    { updateInfoAndProvider: { info: { version: "0.3.0" }, provider } },
    path.join(cacheDir, "new.exe"),
    provider,
    "installer.exe"
  );
  assert.deepEqual(requested, [url("0.3.0").href, url("0.1.0").href]);
});

test("macOS offers restart only after Squirrel verifies the downloaded update", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { manager, autoUpdater, nativeUpdater, sent } = createUpdateManager(t, {
    platform: "darwin",
  });
  const info = { version: "0.2.0" };
  t.mock.method(autoUpdater, "checkForUpdates", available(info.version));
  manager.start();
  const failed = manager.checkForUpdates();
  autoUpdater.emit("update-downloaded", info);
  await new Promise(setImmediate);
  assert.equal(manager.getDownloadedVersion(), null);
  assert.deepEqual(sent.at(-1), {
    channel: "update-progress",
    payload: { status: "preparing", currentVersion: "0.1.0", updateVersion: info.version },
  });
  assert.ok(!sent.some(({ channel }) => channel === "update-downloaded"));
  nativeUpdater.emit("error", new Error("verification failed"));
  assert.deepEqual(await failed, { status: "downloadError", currentVersion: "0.1.0" });

  const retry = manager.checkForUpdates();
  autoUpdater.emit("update-downloaded", info);
  nativeUpdater.emit("update-downloaded");
  assert.deepEqual(await retry, {
    status: "ready",
    currentVersion: "0.1.0",
    updateVersion: info.version,
  });
  assert.deepEqual(sent.at(-1), { channel: "update-downloaded", payload: info });

  // Squirrel already has this release. A later check or a click must not send it again.
  const { downloads } = autoUpdater;
  assert.equal(await manager.installUpdate(), true);
  assert.equal(autoUpdater.downloads, downloads);

  // Squirrel keeps the older update during a newer download, and needs install on quit.
  t.mock.method(autoUpdater, "checkForUpdates", available("0.3.0"));
  const newer = manager.checkForUpdates();
  await tick();
  assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  assert.equal(manager.getDownloadedVersion(), null);
  nativeUpdater.emit("update-downloaded");
  assert.equal((await newer).updateVersion, "0.3.0");
  manager.cleanup();
});

test("Settings can retry a failed check and a failed download", async (t) => {
  const { manager, autoUpdater, sent } = createUpdateManager(t);
  const check = t.mock.method(autoUpdater, "checkForUpdates", async () => {
    throw new Error("offline");
  });
  const error = { status: "error", currentVersion: "0.1.0" };
  assert.deepEqual(await manager.checkForUpdates(), error);
  check.mock.mockImplementation(available("0.2.0"));
  t.mock.method(autoUpdater, "downloadUpdate", async () => {
    throw new Error("download failed");
  });
  const downloadError = { status: "downloadError", currentVersion: "0.1.0" };
  assert.deepEqual(await manager.checkForUpdates(), downloadError);
  assert.deepEqual(sent.at(-1), { channel: "update-progress", payload: downloadError });
  assert.equal(autoUpdater.listenerCount("download-progress"), 0);
  check.mock.mockImplementation(async () => ({ isUpdateAvailable: false }));
  assert.deepEqual(await manager.checkForUpdates(), { status: "current", currentVersion: "0.1.0" });
  assert.equal(check.mock.callCount(), 3);
});

test("a downloaded update tells the control panel and can install now", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { manager, autoUpdater, sent } = createUpdateManager(t);
  t.mock.method(autoUpdater, "checkForUpdates", available("0.2.0"));
  manager.start();
  assert.equal(manager.getDownloadedVersion(), null, "nothing to install yet");

  await manager.checkForUpdates();

  assert.deepEqual(sent.at(-1), { channel: "update-downloaded", payload: { version: "0.2.0" } });
  assert.equal(manager.getDownloadedVersion(), "0.2.0");
  assert.equal(await manager.installUpdate(), true);
  assert.deepEqual(autoUpdater.installs, [[true, true]]);
  manager.cleanup();
});
