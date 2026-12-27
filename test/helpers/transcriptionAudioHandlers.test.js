const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "only-whispers-audio-handlers-"));
const handlers = new Map();
const opened = [];
const copied = [];
const deletedRows = [];
const reviews = [];
const app = { getPath: () => root, getVersion: () => "0.0.0", isPackaged: false, on() {} };
let openError = "";

const electronShell = {
  openPath: async (filePath) => {
    opened.push(filePath);
    return openError;
  },
};

const originalLoad = Module._load;
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request !== "electron") return originalLoad.call(this, request, parent, isMain);
  return {
    app,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on() {}, removeHandler() {} },
    BrowserWindow: { getAllWindows: () => [] },
    shell: electronShell,
    net: {},
    systemPreferences: { getMediaAccessStatus: () => "granted" },
  };
};

// Managers that these handlers don't use.
function anything() {
  return new Proxy(function () {}, {
    get: (_, prop) => {
      if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
      return prop === "then" ? undefined : anything();
    },
    apply: () => anything(),
  });
}

const page = (webContents) => ({ sender: webContents, senderFrame: webContents.mainFrame });
const controlPanel = { mainFrame: {} };
const pill = { mainFrame: {} };

let storage;
let recording;
test.before(() => {
  const AudioStorageManager = require("../../src/helpers/audioStorage");
  const IPCHandlers = require("../../src/helpers/ipcHandlers");
  storage = new AudioStorageManager();
  recording = storage.saveAudio(7, Buffer.from("sound"), "2026-12-23 10:00:00").path;
  const self = {
    _desktopWrite: IPCHandlers.prototype._desktopWrite,
    _retries: new Map(),
    databaseManager: {
      library: {
        desktopWrite({ id, rev }, { removeAudio }) {
          assert.equal(rev, 4);
          removeAudio(id);
          deletedRows.push(id);
          return { transcription: null, revision: "5" };
        },
        desktopEntry(id, rev) {
          assert.equal(rev, 4);
        },
        desktopRevision: () => "5",
      },
      setTranscriptionReference(id, text) {
        reviews.push([id, text]);
        return { id, reference_text: text };
      },
      getTranscriptionById(id) {
        return { id, reference_text: reviews.at(-1)[1] };
      },
    },
    audioStorageManager: storage,
    windowManager: {
      controlPanelWindow: { webContents: controlPanel },
      mainWindow: { webContents: pill },
    },
    clipboardManager: {
      runClipboardOperation: (operation) => operation(),
      writeClipboard: async (text) => {
        copied.push(text);
        return { success: true };
      },
    },
  };
  IPCHandlers.prototype.setupHandlers.call(
    new Proxy(self, { get: (target, prop) => (prop in target ? target[prop] : anything()) })
  );
});

test.beforeEach(() => {
  opened.length = 0;
  copied.length = 0;
  openError = "";
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(root, { recursive: true, force: true });
});

const open = (event, id) => handlers.get("open-transcription-audio")(event, id);
const copyPath = (event, id) => handlers.get("copy-transcription-audio-path")(event, id);

test("only the development control panel can create, edit or remove a review", async (t) => {
  const env = process.env.NODE_ENV;
  t.after(() => {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
    app.isPackaged = false;
  });
  const values = ["Words", "New words", "", null];
  const save = (event, value) =>
    handlers.get("set-transcription-reference")(event, 7, value, 4, { isDev: true });
  const allowed = (event) => handlers.get("can-review-transcriptions")(event, true);
  const panel = page(controlPanel);
  for (const [packaged, mode, event] of [
    [true, "development", panel],
    [true, "production", panel],
    [false, "production", panel],
    [false, "development", page(pill)],
    [false, "development", { sender: controlPanel, senderFrame: {} }],
    [false, "development", { sender: controlPanel, senderFrame: null }],
  ]) {
    app.isPackaged = packaged;
    process.env.NODE_ENV = mode;
    for (const value of values) assert.equal((await save(event, value)).success, false);
    assert.equal(await allowed(event), false);
  }
  assert.deepEqual(reviews, []);
  assert.equal(await allowed(panel), true);
  for (const value of values) assert.equal((await save(panel, value)).success, true);
  assert.deepEqual(
    reviews,
    values.map((value) => [7, value])
  );
});

test("play opens the recording's file and copy path copies it", async () => {
  assert.deepEqual(await open(page(controlPanel), 7), { success: true });
  assert.deepEqual(opened, [recording]);
  assert.equal((await copyPath(page(controlPanel), 7)).success, true);
  assert.deepEqual(copied, [recording]);
  assert.ok(fs.existsSync(copied[0]));
});

test("only the control panel's top frame may open a recording or copy its path", async () => {
  const callers = {
    pill: page(pill),
    "a frame in the control panel": { sender: controlPanel, senderFrame: {} },
    "a closed frame": { sender: controlPanel, senderFrame: null },
  };
  for (const [name, event] of Object.entries(callers)) {
    assert.equal(await open(event, 7), null, `open: ${name}`);
    assert.equal(await copyPath(event, 7), null, `copy: ${name}`);
  }
  assert.deepEqual([opened, copied], [[], []]);
});

test("a missing file is not found", async (t) => {
  assert.deepEqual(await open(page(controlPanel), 8), { success: false });
  assert.deepEqual(await copyPath(page(controlPanel), 8), { success: false });
  // Deleted after the folder was read.
  t.mock.method(storage, "getAudioPath", () => path.join(storage.audioDir, "gone-7.webm"));
  assert.deepEqual(await open(page(controlPanel), 7), { success: false });
  assert.deepEqual(await copyPath(page(controlPanel), 7), { success: false });
  assert.deepEqual([opened, copied], [[], []]);
});

test("a file outside the recordings folder is refused", async (t) => {
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret-9.webm"), "x");
  // A link in the folder that leads out of it. A junction needs no rights on Windows.
  fs.symlinkSync(outside, path.join(storage.audioDir, "only-whispers-9.webm"), "junction");
  assert.deepEqual(await open(page(controlPanel), 9), { success: false }, "a link");
  assert.deepEqual(await copyPath(page(controlPanel), 9), { success: false }, "a link");

  t.mock.method(storage, "getAudioPath", () => path.join(outside, "secret-9.webm"));
  assert.deepEqual(await open(page(controlPanel), 9), { success: false }, "a path");
  assert.deepEqual(await copyPath(page(controlPanel), 9), { success: false }, "a path");
  assert.deepEqual([opened, copied], [[], []]);
});

// Electron answers openPath on Windows and macOS, but never on Linux.
function setPlatform(t, value) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value });
  t.after(() => Object.defineProperty(process, "platform", platform));
}

test("play on Linux does not wait for the answer that never comes", async (t) => {
  setPlatform(t, "linux");
  t.mock.method(electronShell, "openPath", () => new Promise(() => {}));
  const answer = await Promise.race([
    open(page(controlPanel), 7),
    new Promise((resolve) => setTimeout(resolve, 500, "no answer")),
  ]);
  assert.deepEqual(answer, { success: true });
});

test("a file that no app opens is reported as a failed open", async (t) => {
  setPlatform(t, "win32");
  openError = "No application is associated";
  assert.deepEqual(await open(page(controlPanel), 7), { success: false, openFailed: true });
});

test("an item stays in the history while its recording can't be deleted", async (t) => {
  const remove = () => handlers.get("db-delete-transcription")({}, 7, 4);
  // What Windows answers while an audio app holds the file.
  const unlink = t.mock.method(fs, "unlinkSync", () => {
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  assert.equal((await remove()).success, false);
  assert.deepEqual(deletedRows, []);
  unlink.mock.restore();
  assert.equal((await remove()).success, true);
  assert.deepEqual(deletedRows, [7]);
  assert.ok(!fs.existsSync(recording));
});
