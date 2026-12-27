const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { gzipSync } = require("node:zlib");
const { BaseUpdater } = require("electron-updater");
const { updatePayload, verifyUpdate } = require("../../src/helpers/windows-update.cjs");
const { contents, examples, publicKey } = require("../fixtures/windows-update-fixtures.json");
const { info } = examples["only-whispers"];

test("each v1 fixture has the exact bytes and belongs to one app", () => {
  for (const [id, example] of Object.entries(examples)) {
    assert.equal(updatePayload(id, example.info).toString(), example.payload);
    assert.deepEqual(verifyUpdate(id, example.info, publicKey), example.info.files[0]);
    const other = id === "creeper" ? "only-whispers" : "creeper";
    assert.throws(() => verifyUpdate(other, example.info, publicKey));
  }
  const pin = fs.readFileSync(path.join(__dirname, "../../src/helpers/windows-update.pem"));
  assert.throws(() => verifyUpdate("only-whispers", info, pin));
});

// Real GitHub provider, cache and NSIS updater. Replace the network and process launch.
function setup(t, current = "1.0.0") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-update-"));
  const app = {
    version: current,
    isPackaged: true,
    userDataPath: dir,
    baseCachePath: dir,
    appUpdateConfigPath: path.join(dir, "app-update.yml"),
    whenReady() {},
    onQuit(handler) {
      this.exit = handler;
    },
    quit() {},
  };
  fs.writeFileSync(
    app.appUpdateConfigPath,
    JSON.stringify({
      ...require("../../electron-builder.json").publish,
      updaterCacheDirName: "only-whispers-updater",
    })
  );
  const shell = { openPath: t.mock.fn(async () => {}) };
  const load = Module._load;
  t.mock.method(Module, "_load", function (id, ...args) {
    if (id === "electron") return { autoUpdater: new EventEmitter(), shell };
    return load.call(this, id, ...args);
  });
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) =>
    String(file).endsWith("windows-update.pem") ? publicKey : read(file, ...args)
  );
  const WindowsUpdater = require("../../src/helpers/windowsUpdater");
  mock.mock.restore();
  const updater = new WindowsUpdater(null, app);
  updater._testOnlyOptions = { platform: "win32", isUseDifferentialDownload: true };
  updater.autoDownload = false;
  updater.disableDifferentialDownload = true;
  updater.logger = null;
  const launches = [];
  if (!process.env.SystemRoot) {
    process.env.SystemRoot = dir;
    t.after(() => delete process.env.SystemRoot);
  }
  const fallback = t.mock.method(BaseUpdater.prototype, "spawnLog", async () => {});
  const spawn = t.mock.method(childProcess, "execFileSync", (command, args, { env }) => {
    assert.equal(
      command,
      path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe")
    );
    assert.equal(env.OW_SHA512, info.sha512);
    launches.push({ file: env.OW_INSTALLER, args: env.OW_ARGS.split(" ") });
  });
  const feed = { info, tag: "v" + info.version, contents, downloads: 0 };
  const base = "/raythurnvoid/only-whispers/releases";
  updater.httpExecutor = {
    async request(options) {
      const { tag } = feed;
      assert.equal(options.protocol, "https:");
      assert.equal(options.hostname, "github.com");
      if (options.path === base + ".atom")
        return `<feed><entry><link href="/tag/${tag}"/></entry></feed>`;
      if (options.path === base + "/latest") return JSON.stringify({ tag_name: tag });
      assert.equal(options.path, `${base}/download/${tag}/latest.yml`);
      return JSON.stringify(feed.info);
    },
    async download(url, destination, options) {
      assert.equal(url.href, `https://github.com${base}/download/${feed.tag}/${info.path}`);
      assert.equal(options.sha512, info.sha512);
      feed.downloads++;
      fs.writeFileSync(destination, feed.contents);
    },
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    app,
    updater,
    feed,
    launches,
    spawn,
    fallback,
    shell,
    cache: path.join(dir, "only-whispers-updater"),
  };
}

test("invalid metadata never reaches update-available or download, then a valid check works", async (t) => {
  const { updater, feed } = setup(t);
  const offered = t.mock.fn();
  updater.on("update-available", offered);
  const [file] = info.files;
  for (const changes of [
    { updateSignature: undefined },
    { updateSignature: info.updateSignature + " " },
    { updateSignature: examples.creeper.info.updateSignature },
    { updateSignature: "A".repeat(88) },
    { version: "1.2.4" },
    { tag: "v1.2.4" },
    { path: "other.exe" },
    { sha512: "other" },
    { files: [file, file] },
    { packages: {} },
    { packageInfo: {} },
    { files: [{ ...file, size: 44 }] },
    { files: [{ ...file, url: "../a.exe" }] },
    { files: [{ ...file, packageInfo: {} }] },
  ]) {
    feed.info = { ...info, ...changes };
    await assert.rejects(
      updater.checkForUpdates(),
      /Invalid Windows update|Unexpected Only Whispers/
    );
    await assert.rejects(updater.downloadUpdate());
  }
  assert.equal(offered.mock.callCount(), 0);
  assert.equal(feed.downloads, 0);
  feed.info = info;
  assert.equal((await updater.checkForUpdates()).isUpdateAvailable, true);
  assert.equal(offered.mock.callCount(), 1);
});

test("a tag in latest.yml cannot replace the GitHub release tag", async (t) => {
  const { updater, feed } = setup(t);
  const offered = t.mock.fn();
  updater.on("update-available", offered);
  feed.info = { ...info, tag: feed.tag };
  feed.tag = "v1.2.4";
  await assert.rejects(updater.checkForUpdates(), /Unexpected Only Whispers release/);
  await assert.rejects(updater.downloadUpdate());
  assert.equal(offered.mock.callCount(), 0);
  assert.equal(feed.downloads, 0);
  feed.info = info;
  feed.tag = "v" + info.version;
  await updater.checkForUpdates();
  await updater.downloadUpdate();
  assert.equal(offered.mock.callCount(), 1);
  assert.equal(feed.downloads, 1);
});

test("a newer running app ignores an older signed release", async (t) => {
  const { updater } = setup(t, "1.2.4");
  assert.equal((await updater.checkForUpdates()).isUpdateAvailable, false);
});

test("partial and changed cached bytes never become ready, then download retries", async (t) => {
  const { updater, feed, launches, app, cache } = setup(t);
  const ready = t.mock.fn();
  updater.on("update-downloaded", ready);
  await updater.checkForUpdates();
  feed.contents = contents.slice(1);
  await assert.rejects(updater.downloadUpdate(), /Invalid Windows update/);
  assert.equal(ready.mock.callCount(), 0);
  app.exit(0);
  assert.equal(launches.length, 0);
  feed.contents = contents;
  const [file] = await updater.downloadUpdate();
  assert.equal(file, path.join(cache, "pending", info.path));
  await updater.downloadUpdate();
  assert.equal(feed.downloads, 2, "valid cached file reused");
  fs.writeFileSync(file, "X" + contents.slice(1));
  await assert.rejects(updater.downloadUpdate(), /Invalid Windows update/);
  await updater.downloadUpdate();
  assert.equal(feed.downloads, 3, "stale cache cleared");
  assert.equal(ready.mock.callCount(), 3);
});

test("a differential download is checked before a normal quit installs it", async (t) => {
  const { updater, feed, launches, app, cache } = setup(t);
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, "installer.exe"), contents);
  updater.disableDifferentialDownload = false;
  updater.httpExecutor.downloadToBuffer = async () =>
    gzipSync(
      JSON.stringify({
        version: "2",
        files: [{ name: "file", offset: 0, checksums: ["a"], sizes: [info.files[0].size] }],
      })
    );
  await updater.checkForUpdates();
  const [file] = await updater.downloadUpdate();
  assert.equal(feed.downloads, 0);
  app.exit(0);
  assert.deepEqual(launches, [{ file, args: ["--updated", "/S"] }]);
});

test("a late blockmap failure clears cached trust before restart or quit", async (t) => {
  const { updater, app, launches, cache, feed } = setup(t);
  await updater.checkForUpdates();
  const [file] = await updater.downloadUpdate();
  const ready = t.mock.fn();
  updater.on("update-downloaded", ready);
  // Electron copies this file after it calls dispatchUpdateDownloaded.
  fs.writeFileSync(path.join(cache, "pending", "current.blockmap"), "test");
  fs.mkdirSync(path.join(cache, "current.blockmap"));
  await assert.rejects(updater.downloadUpdate(), /copyfile/i);
  assert.equal(ready.mock.callCount(), 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(updater.quitAndInstall(true, true), false);
  app.exit(0);
  assert.equal(launches.length, 0);
  await updater.downloadUpdate();
  assert.equal(feed.downloads, 2);
  assert.equal(ready.mock.callCount(), 1);
});

for (const code of ["EACCES", "UNKNOWN", "ENOENT"]) {
  test(`a failed launch (${code}) never retries changed bytes`, async (t) => {
    const { updater, spawn, fallback, shell, app, launches } = setup(t);
    await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate();
    spawn.mock.mockImplementationOnce(() => {
      fs.writeFileSync(file, "X" + contents.slice(1));
      throw Object.assign(new Error("fake launch failed"), { code });
    });
    const error = t.mock.fn();
    updater.on("error", error);
    assert.equal(updater.quitAndInstall(true, true), false);
    assert.equal(error.mock.callCount(), 1);
    app.exit(0);
    assert.equal(spawn.mock.callCount(), 1, "no automatic retry");
    assert.equal(fallback.mock.callCount(), 0, "no elevation");
    assert.equal(shell.openPath.mock.callCount(), 0, "no shell fallback");
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    assert.equal(updater.quitAndInstall(true, true), true);
    assert.equal(launches.length, 1);
    await new Promise(setImmediate);
  });
}

for (const route of ["quit", "restart"]) {
  test(`${route} checks for a changed installer at launch and allows a valid retry`, async (t) => {
    const { updater, launches, app } = setup(t);
    await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate();
    fs.writeFileSync(file, "X" + contents.slice(1));
    if (route === "quit") app.exit(0);
    else assert.equal(updater.quitAndInstall(true, true), false);
    assert.equal(launches.length, 0);
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    assert.equal(updater.quitAndInstall(true, true), true);
    assert.deepEqual(launches, [{ file, args: ["--updated", "/S", "--force-run"] }]);
    await new Promise(setImmediate);
  });
}
