const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter, once } = require("node:events");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const modulePath = require.resolve("../../src/helpers/appAudioMuter");
const originalLoad = Module._load;
const originalPlatform = process.platform;

function setPlatform(platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}
test.afterEach(() => {
  setPlatform(originalPlatform);
  Module._load = originalLoad;
});

// A long-lived helper: records each stdin write until the test ends it.
function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr.setEncoding = () => {};
  child.written = [];
  child.stdin = new EventEmitter();
  child.stdin.write = (text) => child.written.push(text);
  return child;
}

// Loads a fresh muter singleton for `platform` with spawn and the logger stubbed.
function loadMuter(platform) {
  delete require.cache[modulePath];
  setPlatform(platform);
  const calls = [];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (parent?.filename !== modulePath) return originalLoad.call(this, request, parent, isMain);
    if (request === "./debugLogger") return { debug() {}, warn() {} };
    if (request === "child_process") {
      return {
        spawn: (cmd, args, options) => {
          const child = createFakeChild();
          calls.push({ cmd, args, options, child });
          return child;
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return { muter: require(modulePath), calls };
}

function decodeScript(call) {
  return Buffer.from(call.args[call.args.indexOf("-EncodedCommand") + 1], "base64").toString(
    "utf16le"
  );
}

test("win32: unmute before any mute starts nothing", () => {
  const { muter, calls } = loadMuter("win32");

  assert.equal(muter.unmute(), false);
  assert.equal(calls.length, 0);
});

test("win32: one helper takes every command in order and skips our own process", () => {
  const { muter, calls } = loadMuter("win32");

  assert.equal(muter.mute(), true);
  assert.equal(muter.unmute(), true);
  assert.equal(muter.mute(), true);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "powershell.exe");
  assert.equal(calls[0].options.windowsHide, true);
  assert.deepEqual(calls[0].child.written, ["mute\n", "unmute\n", "mute\n"]);
  const ownName = path.parse(process.execPath).name;
  assert.ok(decodeScript(calls[0]).includes(`[AppMuter]::Mute('${ownName}')`));
});

test("win32: a helper that exited is replaced on the next mute", () => {
  const { muter, calls } = loadMuter("win32");

  muter.mute();
  calls[0].child.emit("exit", 1);
  assert.equal(muter.unmute(), false);
  muter.mute();

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].child.written, ["mute\n"]);
});

test("win32: looks for a new Creeper recording until the unmute", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { muter, calls } = loadMuter("win32");

  muter.mute();
  t.mock.timers.tick(500);
  muter.unmute();
  t.mock.timers.tick(500);

  assert.deepEqual(calls[0].child.written, ["mute\n", "check\n", "check\n", "unmute\n"]);
});

test("win32: the look for Creeper doesn't start a new helper", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { muter, calls } = loadMuter("win32");

  muter.mute();
  calls[0].child.emit("exit", 1);
  t.mock.timers.tick(500);
  muter.unmute();

  assert.equal(calls.length, 1);
});

// The real helper. A copy of cmd.exe plays Creeper's helper, with the same name and first argument.
// "check" comes before "mute", so a broken look fails before it mutes the apps of this PC. Only a
// "mute" that doesn't look at all would mute them, until the test ends.
test(
  "Windows: nothing is muted while Creeper records",
  { skip: originalPlatform !== "win32" },
  async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "a capture-host folder-"));
    const exe = path.join(folder, "creeper-native.exe");
    fs.copyFileSync(process.env.ComSpec, exe);
    const { calls } = loadMuter("win32");
    require(modulePath).mute();
    const helper = spawn(calls[0].cmd, calls[0].args, { windowsHide: true });
    const replies = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const ask = async (command) => {
      helper.stdin.write(command + "\n");
      return (await replies.next()).value;
    };
    const programs = [];
    const startCreeper = async (...args) => {
      const child = spawn(exe, args, { windowsHide: true });
      programs.push(child);
      await once(child, "spawn");
      return child;
    };
    const end = async (child) => {
      if (child.exitCode !== null) return;
      child.stdin.end();
      await once(child, "exit");
    };
    t.after(async () => {
      for (const child of [helper, ...programs]) await end(child);
      fs.rmSync(folder, { recursive: true, force: true });
    });

    for (const word of [
      "phone-bluetooth",
      "watch-audio-users",
      "speech-worker",
      "storage-reader",
      "audio-worker",
    ]) {
      await startCreeper(word, "capture-host");
    }
    assert.equal(await ask("check"), "checked");
    const recorder = await startCreeper("capture-host", "--parent-pid", "1");
    assert.equal(await ask("check"), "Creeper records, unmuted 0");
    assert.equal(await ask("mute"), "not muted, Creeper records");
    await end(recorder);
    assert.equal(await ask("check"), "checked");
    // Too long for the helper, so it can't read it.
    await startCreeper("speech-worker", "x".repeat(5000));
    assert.equal(await ask("check"), "Creeper records, unmuted 0");
  }
);

test("other platforms never start the helper", () => {
  const { muter, calls } = loadMuter("darwin");

  assert.equal(muter.mute(), false);
  assert.equal(muter.unmute(), false);
  assert.equal(calls.length, 0);
});
