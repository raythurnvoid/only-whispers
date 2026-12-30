const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createSocket } = require("node:dgram");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const debugLogger = require("../../src/helpers/debugLogger");
const PhoneDictation = require("../../src/helpers/phoneDictation");
const { createPhoneFirewall } = require("../../src/helpers/phoneFirewall");

const SECOND = 32000;
const HEADER = { v: 1, audio: "pcm_s16le", rate: 16000, channels: 1, language: "auto" };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check) => {
  while (!check()) await wait(10);
};

// The phone gets it cut, and a Mac on GitHub has a very long one. Loaded late, since one test checks
// that the network part is not loaded.
const pcName = () => require("../../src/helpers/phoneReceiver").cleanName(os.hostname());

// Never the real ports: the installed app can use them. And phoneReceiver.test.js has 22300 and up.
const network = { ports: [22500, 22501, 22502, 22503], findPort: 22510 };

// Not real encryption, but the key cannot be read in the file. Like Electron, it gives an empty
// text for an empty one, without an error.
const safeStorage = {
  encryptString: (text) => Buffer.from(text).map((byte) => byte ^ 0x5a),
  decryptString: (bytes) => Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString(),
};

// Deleted at the end, since the log can still get a line after a test.
const folders = [];
process.on("exit", () => {
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true });
});

function newFolder() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "phone-dictation-"));
  folders.push(folder);
  return folder;
}

function create(t, options = {}) {
  const calls = { pieces: [], cleaned: [], rows: [], removed: [], states: [], dictating: false };
  Object.assign(calls, { near: [], notices: [] });
  const phone = new (options.PhoneDictation ?? PhoneDictation)({
    userData: options.userData ?? newFolder(),
    safeStorage,
    isDictating: () => calls.dictating,
    waitForModel: async () => {},
    transcribe: async (file) => {
      const wav = fs.readFileSync(file);
      calls.pieces.push({ file, pcm: wav.subarray(44) });
      return { text: `part ${calls.pieces.length}`, source: "parakeet", model: "test" };
    },
    clean: async (text) => {
      calls.cleaned.push(text);
      return `Clean ${text}.`;
    },
    // The ID of the new row: 1, 2, ...
    save: (row) => ({ rowId: calls.rows.push(row), stored: true }),
    finishSave: (id, outcome) => {
      if (outcome === "cancel") calls.removed.push(id);
    },
    onChange: (state) => calls.states.push(state),
    showNear: (state) => calls.near.push(state),
    showCutOff: () => calls.notices.push(phone.isCutOff),
    // A PC that lets phones in.
    firewall: { findProblem: async () => null, readNetworkEvent: async () => "" },
    network,
    ...options,
  });
  t.after(() => phone.shutdown());
  return { phone, calls };
}

// PhoneDictation with another file for its process. getFile() gives nothing for the normal one.
function withProcessFile(t, getFile) {
  const childProcess = require("node:child_process");
  const { fork } = childProcess;
  t.mock.method(childProcess, "fork", (file, ...args) => fork(getFile() ?? file, ...args));
  const files = ["phoneReceiverProcess", "phoneDictation"].map((name) =>
    require.resolve(`../../src/helpers/${name}`)
  );
  const loaded = files.map((file) => [file, require.cache[file]]);
  for (const file of files) delete require.cache[file];
  t.after(() => loaded.forEach(([file, module]) => (require.cache[file] = module)));
  return require(files[1]);
}

const isFree = (port) =>
  new Promise((resolve) => {
    const socket = createSocket("udp4");
    socket.once("error", () => resolve(false));
    socket.bind(port, "0.0.0.0", () => socket.close(() => resolve(true)));
  });

// Speech in which each sample is different, so a lost or doubled one shows.
function sound(seconds) {
  const pcm = Buffer.alloc(seconds * SECOND);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(((i * 7) % 20001) - 10000, i);
  return pcm;
}

function speak(dictation, pcm) {
  for (let i = 0; i < pcm.length; i += 65_536) dictation.write(pcm.subarray(i, i + 65_536));
}

test("off by default: no process, no network library, no open port, no file", async (t) => {
  const { phone } = create(t);
  await phone.start();
  assert.deepEqual(phone.getState(), { enabled: false, problem: null, phones: [] });
  assert.equal(phone.receiver, null);
  assert.equal(await phone.startPairing(), null);
  assert.deepEqual(fs.readdirSync(phone.userData), []);
  const loaded = Object.keys(require.cache);
  assert.ok(!loaded.some((file) => file.includes("@number0") || /phoneReceiver\.js$/.test(file)));
});

test("a phone that is removed during the start is cut off", async (t) => {
  const iroh = require("@number0/iroh");
  const builder = iroh.Endpoint.builder();
  iroh.presetMinimal(builder);
  const endpoint = await builder.bind();
  t.after(() => endpoint.close());
  const { phone } = create(t);
  const id = endpoint.id().toString();
  phone.write({
    // Without a key the list would be empty anyway.
    key: safeStorage.encryptString("1".repeat(64)).toString("base64"),
    phones: [{ id, name: "Pixel", addedAt: new Date().toISOString() }],
  });
  const start = phone.setEnabled(true);
  await wait(20);
  assert.equal(phone.receiver, null, "it still starts");
  phone.removePhone(id);
  await start;
  const { receiver } = phone;
  const address = new iroh.EndpointAddr(iroh.EndpointId.fromString(receiver.id), null, [
    `127.0.0.1:${receiver.port}`,
  ]);
  const connection = await endpoint.connect(address, Buffer.from("only-whispers/dictation/1"));
  assert.match(await connection.closed(), /unknown device/);
});

test("the ports are open only while it is on", async (t) => {
  const { phone } = create(t);
  assert.equal((await phone.setEnabled(true)).enabled, true);
  const { port } = phone.receiver;
  assert.equal(await isFree(port), false);
  await phone.setEnabled(false);
  assert.equal(await isFree(port), true);
});

// Windows with its firewall rules. addRule: what the user answers to the administrator question.
// type: the type of the network, 0 is Public and 1 Private. Each connect is a new event.
function fakeWindows() {
  const windows = { rules: [], asked: [], reads: 0, error: null, addRule: true };
  Object.assign(windows, { type: 0, event: "connect 1" });
  const run = async (file, args, { env }) => {
    if (file.endsWith("wevtutil.exe")) return { stdout: windows.event };
    if (file.endsWith("reg.exe")) {
      windows.reads++;
      if (windows.error) throw windows.error;
      return { stdout: windows.rules.join("\r\n") };
    }
    if (!env.PHONE_NETSH) return { stdout: `${windows.type}\r\n` };
    windows.asked.push(env.PHONE_NETSH_ARGS);
    if (!windows.addRule) throw Object.assign(new Error("No"), { code: 1 });
    windows.rules.push(windowsRule("Allow", "Only Whispers phone"));
    return { stdout: "" };
  };
  const wifi = { family: "IPv4", address: "192.0.2.5", mac: "a0:b1:c2:d3:e4:f5" };
  windows.firewall = createPhoneFirewall({
    run,
    program: APP,
    platform: "win32",
    networkInterfaces: () => ({ wifi: [wifi] }),
  });
  return windows;
}
const APP = "C:\\Apps\\Only Whispers\\only-whispers.exe";
const windowsRule = (action, name, type = "Private") =>
  `v2.33|Action=${action}|Active=TRUE|Dir=In|Protocol=17|Profile=${type}|App=${APP}|Name=${name}|`;

test("on Windows the ports open only after the click on Allow and a Yes", async (t) => {
  const windows = fakeWindows();
  const userData = newFolder();
  const { phone, calls } = create(t, { userData, firewall: windows.firewall });
  await phone.start();
  assert.equal(windows.reads, 0, "off: nothing is read");

  assert.equal((await phone.setEnabled(true)).problem, "firewall");
  await phone.setEnabled(false);
  await phone.setEnabled(true);
  await phone.start();
  assert.deepEqual(windows.asked, [], "no question without the click");
  assert.equal(phone.receiver, null);
  assert.ok(await isFree(network.ports[0]));

  windows.addRule = false;
  assert.equal((await phone.allowInFirewall()).problem, "firewall");
  assert.equal(phone.receiver, null);

  windows.addRule = true;
  assert.equal((await phone.allowInFirewall()).problem, null);
  assert.equal(windows.asked.length, 2);
  assert.match(windows.asked[1], /^advfirewall firewall add rule name="Only Whispers phone" /);
  assert.ok(windows.asked[1].includes(` program="${APP}" `));
  assert.ok(phone.receiver);
  assert.equal(calls.states.at(-1).problem, null);
  await phone.shutdown();

  // The next starts: with the rule, and after somebody deleted it.
  const { phone: next } = create(t, { userData, firewall: windows.firewall });
  await next.start();
  assert.ok(next.receiver);
  await next.shutdown();
  windows.rules = [];
  const { phone: last } = create(t, { userData, firewall: windows.firewall });
  await last.start();
  assert.equal(last.receiver, null);
  assert.equal(last.getState().problem, "firewall");
  assert.equal(windows.asked.length, 2);
});

test("a rule against the app keeps the ports closed until it is gone", async (t) => {
  const windows = fakeWindows();
  windows.rules = [
    windowsRule("Allow", "Only Whispers phone"),
    windowsRule("Block", "only-whispers.exe"),
  ];
  const { phone } = create(t, { firewall: windows.firewall });
  assert.equal((await phone.setEnabled(true)).problem, "blocked");
  assert.equal(phone.receiver, null);
  windows.rules.pop();
  // The button "Try again".
  assert.equal((await phone.setEnabled(true)).problem, null);
  assert.ok(phone.receiver);
});

test("a rule for one type of network opens the ports only there", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const windows = fakeWindows();
  windows.rules = [windowsRule("Allow", "only-whispers.exe", "Public")];
  const { phone, calls } = create(t, { firewall: windows.firewall });
  await phone.start();
  await phone.setEnabled(true);
  const { port } = phone.receiver;
  // One round of 10 s, and the 5 s that Windows gets for the type.
  const round = async () => {
    t.mock.timers.tick(10_000);
    await new Promise(setImmediate);
    t.mock.timers.tick(5000);
    await phone.change;
  };
  await round();
  const { reads } = windows;
  const first = phone.receiver;
  await round();
  assert.equal(windows.reads, reads, "the rules are read again only after a network event");

  // The same hotspot, but now Windows calls it Private.
  Object.assign(windows, { type: 1, event: "connect 2" });
  await round();
  assert.equal(calls.states.at(-1).problem, "firewall");
  assert.equal(phone.receiver, null);
  assert.ok(await isFree(port));

  Object.assign(windows, { type: 0, event: "connect 3" });
  await round();
  assert.equal(calls.states.at(-1).problem, null);
  assert.ok(phone.receiver);
  assert.notEqual(phone.receiver, first);

  // A check that fails does not cut a phone off.
  Object.assign(windows, { error: new Error("too slow"), event: "connect 4" });
  await round();
  assert.equal(phone.getState().problem, null);
  assert.ok(phone.receiver);
  assert.deepEqual(windows.asked, []);

  await phone.setEnabled(false);
  windows.event = "connect 5";
  const last = windows.reads;
  await round();
  assert.equal(windows.reads, last, "off: nothing is read");
});

// A paired phone and a rule for public networks. check(changes) is a network event with its check,
// again() is the check after it, when there is one.
async function createCutOff(t, options) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const windows = fakeWindows();
  windows.rules = [windowsRule("Allow", "only-whispers.exe", "Public")];
  const all = create(t, { firewall: windows.firewall, ...options });
  const { phone } = all;
  await phone.start();
  await phone.setEnabled(true);
  phone.addPhone("phone-1", "Pixel");
  const again = async () => {
    t.mock.timers.tick(5000);
    await phone.change;
  };
  let events = 1;
  const check = async (changes) => {
    Object.assign(windows, changes, { event: `connect ${++events}` });
    t.mock.timers.tick(10_000);
    await new Promise(setImmediate);
    await again();
  };
  await check({});
  return { ...all, windows, check, again };
}
const PUBLIC = { type: 0 };
const PRIVATE = { type: 1 };
// Also with WSL: Windows does not give its network a type.
const NO_NETWORK = { type: "" };

test("a paired phone that Windows keeps out gives one notice, until a phone can connect again", async (t) => {
  const { phone, calls, windows, check, again } = await createCutOff(t);
  assert.deepEqual(calls.notices, []);
  await check(PRIVATE);
  assert.equal(phone.getState().problem, "firewall");
  assert.deepEqual(calls.notices, [], "one check is not enough");
  await again();
  assert.deepEqual(calls.notices, [true]);

  // The user closes it. The same network after each sleep must not bring it back, also when
  // Windows calls it public for a moment, or when there is no network at first.
  for (let i = 0; i < 3; i++) {
    await check(NO_NETWORK);
    await again();
    await again();
    await check(PUBLIC);
    await check(PRIVATE);
    await again();
    await again();
  }
  assert.deepEqual(calls.notices, [true]);

  // A phone can connect again, and later not any more. A rule against the app counts too.
  await check(PUBLIC);
  await again();
  assert.deepEqual(calls.notices, [true, false]);
  windows.rules.push(windowsRule("Block", "only-whispers.exe"));
  await check(PUBLIC);
  await again();
  assert.equal(phone.getState().problem, "blocked");
  assert.deepEqual(calls.notices, [true, false, true]);
  phone.removePhone("phone-1");
  assert.deepEqual(calls.notices, [true, false, true, false], "nobody needs it any more");
  await check(PUBLIC);
  await again();
  assert.equal(calls.notices.length, 4);
});

test("no notice for a short moment, without a network, without a phone or after a failed check", async (t) => {
  const { phone, calls, windows, check, again } = await createCutOff(t);
  // Windows needs some seconds to know the type.
  await check(PRIVATE);
  windows.type = 0;
  await again();
  await again();
  assert.equal(phone.getState().problem, null);

  // Open ports stay open without a network, and closed ones stay closed.
  await check(NO_NETWORK);
  await again();
  assert.equal(phone.getState().problem, null);
  assert.ok(phone.receiver);
  windows.rules = [];
  await check(NO_NETWORK);
  await again();
  await again();
  assert.equal(phone.getState().problem, "firewall");

  // Two wrong checks, but not in a row.
  await check(PUBLIC);
  windows.error = new Error("too slow");
  await again();
  windows.error = null;
  await again();
  assert.deepEqual(calls.notices, []);
  await again();
  assert.deepEqual(calls.notices, [true]);

  await phone.setEnabled(false);
  assert.deepEqual(calls.notices, [true, false], "turned off: it goes away at once");
  phone.removePhone("phone-1");
  await phone.setEnabled(true);
  await again();
  await again();
  assert.equal(phone.getState().problem, "firewall");
  assert.deepEqual(calls.notices, [true, false], "the first Turn on has no phone");
});

test("a firewall check that fails is not a missing rule, and runs again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warn = t.mock.method(debugLogger, "warn", () => {});
  const windows = fakeWindows();
  windows.rules = [windowsRule("Allow", "Only Whispers phone")];
  windows.error = Object.assign(new Error("too slow"), { killed: true, stderr: "" });
  const { phone } = create(t, { firewall: windows.firewall });
  assert.equal((await phone.setEnabled(true)).problem, "failed");
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(5000);
    await phone.change;
  }
  assert.equal(windows.reads, 4);
  assert.equal(phone.receiver, null);
  assert.equal(warn.mock.callCount(), 1, "one line in Logs");
  windows.error = null;
  t.mock.timers.tick(5000);
  await phone.change;
  assert.equal(phone.getState().problem, null);
  assert.ok(phone.receiver);
  assert.deepEqual(windows.asked, []);
});

test("a quick off and on ends with one receiver", async (t) => {
  const { phone } = create(t);
  await Promise.all([phone.setEnabled(true), phone.setEnabled(false), phone.setEnabled(true)]);
  assert.equal(phone.getState().enabled, true);
  assert.ok(phone.receiver);
});

test("the phone part starts again after a crash, but not after a turn off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { phone } = create(t);
  await phone.setEnabled(true);
  const first = phone.receiver;
  first.child.kill("SIGKILL");
  await first.ended;
  assert.equal(phone.receiver, null);
  t.mock.timers.tick(5000);
  await phone.change;
  assert.ok(phone.receiver);
  assert.notEqual(phone.receiver, first);

  phone.receiver.child.kill("SIGKILL");
  await phone.receiver?.ended;
  await phone.setEnabled(false);
  t.mock.timers.tick(5000);
  await phone.change;
  assert.equal(phone.receiver, null);
});

test("the phone part starts again when iroh has lost its port", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Its first question to iroh gets an answer, and the later ones are lost.
  const file = path.join(newFolder(), "phoneReceiver.js");
  const real = require.resolve("../../src/helpers/phoneReceiver");
  fs.writeFileSync(
    file,
    `const dgram = require("node:dgram");
    const { createSocket } = dgram;
    let answers = 0;
    dgram.createSocket = (...args) => {
      const socket = createSocket(...args).on("message", () => answers++);
      const { send } = socket;
      socket.send = (...content) => answers || send.apply(socket, content);
      return socket;
    };
    require("node:module")._load(${JSON.stringify(real)}, null, true);`
  );
  const files = [file];
  const { phone } = create(t, {
    PhoneDictation: withProcessFile(t, () => files.shift()),
    network: { ...network, portCheck: { everyMs: 20, answerMs: 200 } },
  });
  await phone.setEnabled(true);
  const first = phone.receiver;
  await first.ended;
  t.mock.timers.tick(5000);
  await phone.change;
  assert.ok(phone.receiver);
  assert.notEqual(phone.receiver, first);
});

test("a start that fails is tried again by itself, with one line in Logs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warn = t.mock.method(debugLogger, "warn", () => {});
  // Another program has all the ports.
  const others = network.ports.map((port) => createSocket("udp4").bind(port, "0.0.0.0"));
  await Promise.all(others.map((socket) => once(socket, "listening")));
  let starts = 0;
  const findProblem = async () => (starts++, null);
  const { phone } = create(t, { firewall: { findProblem, readNetworkEvent: async () => "" } });
  const log = t.mock.method(phone, "log");
  assert.equal((await phone.setEnabled(true)).problem, "ports");
  // Off and on starts from the beginning.
  await phone.setEnabled(false);
  assert.equal((await phone.setEnabled(true)).problem, "ports");
  for (const ms of [5000, 60_000, 300_000, 300_000]) {
    const before = starts;
    t.mock.timers.tick(ms - 1);
    await phone.change;
    assert.equal(starts, before, `not before ${ms} ms`);
    t.mock.timers.tick(1);
    await phone.change;
    assert.equal(starts, before + 1, `after ${ms} ms`);
    assert.equal(phone.getState().problem, "ports");
  }
  const failed = () => log.mock.calls.filter((call) => call.arguments[0].event === "failed").length;
  assert.deepEqual([warn.mock.callCount(), failed()], [2, 2]);

  await Promise.all(others.map((socket) => (socket.close(), once(socket, "close"))));
  t.mock.timers.tick(300_000);
  await phone.change;
  assert.equal(phone.getState().problem, null);
  assert.ok(phone.receiver);

  // Off ends the tries.
  phone.receiver.child.kill("SIGKILL");
  await phone.receiver?.ended;
  await phone.setEnabled(false);
  const before = starts;
  t.mock.timers.tick(300_000);
  await phone.change;
  assert.equal(starts, before);
});

test("a start that never ends is stopped after 60 s and tried again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // It never answers.
  let file = path.join(newFolder(), "phoneReceiver.js");
  fs.writeFileSync(file, "setInterval(() => {}, 1000);");
  let starts = 0;
  const getFile = () => (starts++, file);
  const { phone } = create(t, { PhoneDictation: withProcessFile(t, getFile) });
  const change = phone.setEnabled(true);
  while (!starts) await new Promise(setImmediate);
  t.mock.timers.tick(60_000);
  assert.equal((await change).problem, "failed");
  file = null;
  t.mock.timers.tick(5000);
  await phone.change;
  assert.equal(phone.getState().problem, null);
  assert.ok(phone.receiver);
});

test("without the network library the app goes on, and Settings shows a problem", async (t) => {
  // A copy in a folder without node_modules.
  const copy = path.join(newFolder(), "phoneReceiver.js");
  fs.copyFileSync(path.join(__dirname, "../../src/helpers/phoneReceiver.js"), copy);

  const { phone } = create(t, { PhoneDictation: withProcessFile(t, () => copy) });
  assert.deepEqual(await phone.setEnabled(true), { enabled: true, problem: "failed", phones: [] });
  assert.equal(await phone.startPairing(), null);
  assert.equal((await phone.setEnabled(false)).problem, null);
});

test("a phone pairs, dictates, stays paired after a restart, and is cut off by Remove", async (t) => {
  const iroh = require("@number0/iroh");
  const userData = newFolder();
  const { phone, calls } = create(t, { userData });
  await phone.setEnabled(true);
  const laptopId = phone.receiver.id;

  const key = iroh.SecretKey.generate();
  // Like the phone app, a new endpoint for each connection: an old one also tries all addresses that
  // the laptop had, and when the packet from a VPN comes first, the laptop ignores all of them.
  const connect = async (receiver, alpn) => {
    const builder = iroh.Endpoint.builder();
    iroh.presetMinimal(builder);
    builder.secretKey(key.toBytes());
    const endpoint = await builder.bind();
    t.after(() => endpoint.close());
    return endpoint.connect(
      new iroh.EndpointAddr(iroh.EndpointId.fromString(receiver.id), null, [
        `127.0.0.1:${receiver.port}`,
      ]),
      Buffer.from(alpn)
    );
  };
  const ask = async (connection, content, pcm = Buffer.alloc(0)) => {
    const { send, recv } = await connection.openBi();
    const body = Buffer.from(JSON.stringify(content));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    await send.writeAll(Buffer.concat([size, body, pcm]));
    await send.finish();
    return JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString());
  };

  // The page gets a picture and the end time, never the code itself.
  const { link, until } = await phone.receiver.pairingLink();
  assert.ok(until > Date.now());
  const code = link.split(".").at(-1);
  const pairing = await connect(phone.receiver, "only-whispers/pair/1");
  const ip = require("../../src/helpers/phoneNetworks").tailscaleAddress();
  const route = ip ? { tailscale: `${ip}:${phone.receiver.port}` } : {};
  assert.deepEqual(await ask(pairing, { code, name: "Pixel" }), { name: pcName(), ...route });
  pairing.close(0n, Buffer.alloc(0));
  const [saved] = phone.getState().phones;
  assert.equal(saved.name, "Pixel");
  assert.equal(saved.id, key.public().toString());
  assert.ok(Date.now() - Date.parse(saved.addedAt) < 10_000);
  assert.deepEqual(calls.states.at(-1).phones, [saved]);

  const connection = await connect(phone.receiver, "only-whispers/dictation/1");
  assert.deepEqual(await ask(connection, HEADER, sound(1)), {
    text: "Clean part 1.",
    language: "en",
    ...route,
  });
  connection.close(1n, Buffer.from("cancelled"));
  await waitFor(() => calls.removed.length === 1);

  // No field on the phone has the focus, so the phone says that the text is also on Home. It has the
  // answer and closes the connection as always.
  const noField = await connect(phone.receiver, "only-whispers/dictation/1");
  assert.equal((await ask(noField, HEADER, sound(1))).text, "Clean part 2.");
  noField.close(0n, Buffer.alloc(0));
  const log = path.join(userData, "logs", "phone-dictation.jsonl");
  await waitFor(() => fs.readFileSync(log, "utf8").includes(`"event":"answered"`));
  assert.equal(calls.rows.at(-1).text, "Clean part 2.");
  assert.equal(calls.removed.length, 1);
  await phone.shutdown();

  const { phone: again } = create(t, { userData });
  await again.start();
  assert.equal(again.receiver.id, laptopId);
  assert.deepEqual(again.getState().phones, [saved]);
  const open = await connect(again.receiver, "only-whispers/dictation/1");
  assert.equal((await ask(open, HEADER, sound(1))).language, "en");
  assert.deepEqual(again.removePhone(saved.id).phones, []);
  assert.match(await open.closed(), /unknown device/);
  assert.deepEqual(JSON.parse(fs.readFileSync(again.file, "utf8")).phones, []);
});

test("a phone pairs nearby through the whole app, and a late Cancel brings the old entry back", async (t) => {
  const iroh = require("@number0/iroh");
  const { digitsOf, NEAR_ALPN } = require("../../src/helpers/phoneReceiver");
  const key = iroh.SecretKey.generate();
  const { phone, calls } = create(t);
  await phone.setEnabled(true);
  const pairNearby = async (name, end) => {
    // Like the phone app, a new endpoint for each connection.
    const builder = iroh.Endpoint.builder();
    iroh.presetMinimal(builder);
    builder.secretKey(key.toBytes());
    const endpoint = await builder.bind();
    t.after(() => endpoint.close());
    await phone.startPairing();
    const { id, port } = phone.receiver;
    const address = new iroh.EndpointAddr(iroh.EndpointId.fromString(id), null, [
      `127.0.0.1:${port}`,
    ]);
    const connection = await endpoint.connect(address, NEAR_ALPN);
    const { send, recv } = await connection.openBi();
    const write = (message) => {
      const body = Buffer.from(JSON.stringify(message));
      return send.writeAll(Buffer.concat([Buffer.from([0, 0, 0, body.length]), body]));
    };
    const read = async () => {
      const size = Buffer.from(await recv.readExact(4)).readUInt32BE();
      return JSON.parse(Buffer.from(await recv.readExact(size)).toString());
    };
    const random = "a".repeat(32);
    await write({ commit: createHash("sha256").update(random).digest("hex") });
    const answer = await read();
    await write({ random });
    const digits = digitsOf(endpoint.id().toString(), id, random, answer.random);
    await waitFor(() => calls.near.at(-1)?.digits);
    assert.equal(calls.near.at(-1).digits, digits);
    phone.answerDigits(digits, true);
    await write({ name });
    assert.equal((await read()).name, pcName());
    assert.equal(phone.getState().phones.at(-1).name, name);
    connection.close(...end);
    await waitFor(() => !calls.near.at(-1)?.digits);
  };
  await pairNearby("Pixel 8", [0n, Buffer.from("paired")]);
  const { phones } = phone.getState();
  await pairNearby("Cancelled", [1n, Buffer.from("cancelled")]);
  assert.deepEqual(calls.near.at(-1), { result: "failed" });
  const [restored] = phone.getState().phones;
  assert.notEqual(restored.generation, phones[0].generation);
  assert.deepEqual(restored, { ...phones[0], generation: restored.generation });
  assert.equal(
    JSON.parse(fs.readFileSync(phone.file, "utf8")).phones[0].generation,
    restored.generation
  );
  assert.deepEqual(calls.states.at(-1).phones, [restored]);
});

test("Turn off takes the digits off the page", async (t) => {
  const { phone, calls } = create(t);
  phone.receiver = { close: async () => {}, setPhones() {} };
  await phone.setEnabled(false);
  assert.deepEqual(calls.near, [null]);
});

test("a late Cancel changes only the entry of its own pairing, also with a full disk", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
  t.mock.method(debugLogger, "warn", () => {});
  const { phone } = create(t);
  const names = () => phone.getState().phones.map((item) => item.name);
  const inFile = () =>
    JSON.parse(fs.readFileSync(phone.file, "utf8")).phones.map((item) => item.name);
  const first = phone.addPhone("phone-1", "First");
  t.mock.timers.tick(1000);
  const second = phone.addPhone("phone-1", "Second", true);
  phone.takeBackPhone(first);
  assert.deepEqual(names(), ["Second"], "it was paired again");

  const disk = t.mock.method(fs, "writeFileSync", () => {
    throw Object.assign(new Error("full"), { code: "ENOSPC" });
  });
  assert.throws(() => phone.takeBackPhone(second), /full/);
  assert.deepEqual(names(), ["First"]);
  t.mock.timers.tick(60_000);
  disk.mock.restore();
  assert.deepEqual(inFile(), ["Second"]);
  t.mock.timers.tick(60_000);
  assert.deepEqual(inFile(), ["First"], "saved when there is room again");

  phone.removePhone("phone-1");
  phone.takeBackPhone(first);
  assert.deepEqual(names(), [], "it was removed");
});

test("the pairing page gets a QR picture, and the file has no readable key", async (t) => {
  const { phone } = create(t);
  await phone.setEnabled(true);
  const { image, ...rest } = await phone.startPairing();
  assert.match(decodeURIComponent(image), /^data:image\/svg\+xml,<svg/);
  assert.deepEqual(Object.keys(rest), ["until"]);
  const key = phone.secretKey().toString("hex");
  assert.equal(key.length, 64);
  assert.ok(!fs.readFileSync(phone.file, "utf8").includes(key));
});

test("without a safe place for the key it does not start, and saves no key", async (t) => {
  const phone = create(t, {
    safeStorage: {
      encryptString: () => {
        throw new Error("no keyring");
      },
    },
  }).phone;
  assert.equal((await phone.setEnabled(true)).problem, "failed");
  assert.equal(JSON.parse(fs.readFileSync(phone.file, "utf8")).key, "");
  assert.equal(phone.startTimer, undefined, "a Mac would ask for the keychain again");
});

test("a key that cannot be read is replaced, and the phones must pair again", async (t) => {
  const { phone } = create(t);
  phone.write({ key: "", phones: [{ id: "a", name: "Pixel" }] });
  const key = phone.secretKey();
  assert.deepEqual(phone.getState().phones, []);
  assert.deepEqual(phone.secretKey(), key);
});

test("the text is written, cleaned up, saved and sent back", async (t) => {
  const { phone, calls } = create(t);
  const pcm = sound(3);
  const dictation = phone.startDictation();
  speak(dictation, pcm);
  assert.deepEqual(await dictation.finish(), { text: "Clean part 1.", language: "en" });
  assert.deepEqual(calls.cleaned, ["part 1"]);
  const [row] = calls.rows;
  assert.equal(row.text, "Clean part 1.");
  assert.equal(row.rawText, "part 1");
  assert.ok(row.wav.subarray(44).equals(pcm), "the whole sound is saved");
  // The temporary file is gone.
  assert.equal(fs.existsSync(calls.pieces[0].file), false);
});

test("long sound is written in pieces while the user speaks, and no sample is lost", async (t) => {
  const { phone, calls } = create(t);
  const pcm = sound(70);
  // One quiet moment near the end of the first window.
  pcm.fill(0, 26 * SECOND, 26.4 * SECOND);
  const dictation = phone.startDictation();
  speak(dictation, pcm);
  await waitFor(() => calls.pieces.length === 2);
  const cut = calls.pieces[0].pcm.length / SECOND;
  assert.ok(cut > 26 && cut < 26.4, `the cut is in the quiet part: ${cut}`);
  assert.equal((await dictation.finish()).text, "Clean part 1 part 2 part 3.");
  const pieces = calls.pieces.map((piece) => piece.pcm);
  assert.ok(pieces.every((piece) => piece.length <= 28 * SECOND));
  assert.ok(Buffer.concat(pieces).equals(pcm), "no sample is lost");
});

test("two phones at once give the speech model one piece at a time", async (t) => {
  let running = 0;
  const { phone } = create(t, {
    transcribe: async () => {
      assert.equal(++running, 1);
      await wait(50);
      running--;
      return { text: "words" };
    },
  });
  const answers = [1, 2, 3].map(() => {
    const dictation = phone.startDictation();
    speak(dictation, sound(30));
    return dictation.finish();
  });
  for (const { text } of await Promise.all(answers)) assert.equal(text, "Clean words words.");
});

test("the sound for the speech model does not stay on the disk", async (t) => {
  const userData = newFolder();
  const folder = path.join(userData, "phone-pieces");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "after-a-crash.wav"), "sound");
  const { phone, calls } = create(t, { userData, transcribe: () => new Promise(() => {}) });
  await phone.start();
  assert.equal(fs.existsSync(folder), false);
  finishOne(phone);
  await waitFor(() => fs.existsSync(folder) && fs.readdirSync(folder).length === 1);
  await phone.shutdown();
  assert.equal(calls.rows.length, 1);
  assert.equal(fs.existsSync(folder), false);
});

test("phone recordings delay the cleanup restart until five minutes after the last one", async (t) => {
  const { phone } = create(t);
  t.mock.timers.enable({ apis: ["Date"] });
  const quiet = 300000;
  assert.equal(phone.isDictationActive(quiet), false);
  const keyboard = phone.startDictation();
  assert.equal(phone.isDictationActive(quiet), true);
  const app = phone.startDictation({ origin: "app", id: "one" });
  keyboard.end(true);
  t.mock.timers.tick(quiet);
  assert.equal(phone.isDictationActive(quiet), true, "app is still recording");
  await app.finish();
  app.end(false);
  t.mock.timers.tick(quiet - 1);
  assert.equal(phone.isDictationActive(quiet), true);
  t.mock.timers.tick(1);
  assert.equal(phone.isDictationActive(quiet), false);
});

test("a normal dictation goes first", async (t) => {
  const { phone, calls } = create(t);
  calls.dictating = true;
  const dictation = phone.startDictation();
  speak(dictation, sound(1));
  const answer = dictation.finish();
  await wait(250);
  assert.equal(calls.pieces.length, 0);
  calls.dictating = false;
  assert.equal((await answer).text, "Clean part 1.");
});

test("a normal dictation stops the cleanup, and it starts again after it", async (t) => {
  const signals = [];
  const { phone, calls } = create(t, {
    clean: (text, signal) => {
      signals.push(signal);
      return signals.length === 1 ? new Promise(() => {}) : Promise.resolve("second");
    },
  });
  const dictation = phone.startDictation();
  speak(dictation, sound(1));
  const answer = dictation.finish();
  await waitFor(() => signals.length === 1);
  calls.dictating = true;
  await waitFor(() => signals[0].aborted);
  await wait(150);
  assert.equal(signals.length, 1);
  calls.dictating = false;
  assert.equal((await answer).text, "second");
});

test("without time or with an error, the phone gets the text without cleanup", async (t) => {
  const time = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => time.signal);
  for (const clean of [
    async () => {
      throw new Error("no model");
    },
    // The time ends while the cleanup runs, also on a slow PC.
    () => {
      setImmediate(() => time.abort());
      return new Promise(() => {});
    },
  ]) {
    const { phone, calls } = create(t, { clean });
    assert.deepEqual(await finishOne(phone).answer, { text: "part 1", language: "en" });
    assert.equal(calls.rows[0].text, "part 1");
  }
});

test("busy, failed and no speech", async (t) => {
  const busy = create(t, { answerMs: 200 });
  busy.calls.dictating = true;
  const dictation = busy.phone.startDictation();
  speak(dictation, sound(1));
  const [answer] = await Promise.all([dictation.finish(), wait(300)]);
  assert.deepEqual(answer, { error: "busy" });
  // Home keeps the sound for Retry.
  assert.equal(busy.calls.rows[0].text, "");
  assert.equal(busy.calls.rows[0].wav.length, 44 + SECOND);
  busy.calls.dictating = false;
  await wait(200);
  assert.equal(busy.calls.pieces.length, 0, "nothing is written after the answer");

  const failed = create(t, {
    transcribe: async () => {
      throw new Error("no model");
    },
  });
  const second = failed.phone.startDictation();
  speak(second, sound(1));
  assert.deepEqual(await second.finish(), { error: "failed" });
  assert.equal(failed.calls.rows[0].error.message, "no model");

  const silent = create(t, { transcribe: async () => ({ text: " " }) });
  for (const seconds of [0, 0.05, 1]) {
    const third = silent.phone.startDictation();
    speak(third, sound(seconds));
    assert.deepEqual(await third.finish(), { error: "no_speech" });
  }
  // Like a normal dictation: the model can miss words, so Home keeps the sound.
  assert.equal(silent.calls.rows.length, 1);
  assert.equal(silent.calls.rows[0].error.code, "NO_SPEECH_DETECTED");
  assert.equal(silent.calls.rows[0].wav.length, 44 + SECOND);
});

// A dictation after Stop, with its answer.
function finishOne(phone, seconds = 1) {
  const dictation = phone.startDictation();
  speak(dictation, sound(seconds));
  const answer = dictation.finish();
  answer.catch(() => {});
  return { dictation, answer };
}

test("before Stop, a lost connection stops the work and saves nothing", async (t) => {
  const { phone, calls } = create(t);
  calls.dictating = true;
  const dictation = phone.startDictation();
  speak(dictation, sound(30));
  dictation.end(false);
  calls.dictating = false;
  await wait(200);
  assert.equal(calls.pieces.length, 0);
  assert.equal(calls.rows.length, 0);
});

test("Cancel after Stop saves nothing, wherever the work is", async (t) => {
  const never = () => new Promise(() => {});
  const places = {
    "a normal dictation runs": { isDictating: () => true },
    "the model starts": { waitForModel: never },
    "the text is written": { transcribe: never },
    "the text is cleaned up": { clean: never },
  };
  for (const [place, options] of Object.entries(places)) {
    const { phone, calls } = create(t, options);
    const { dictation, answer } = finishOne(phone);
    await wait(50);
    dictation.end(true);
    await assert.rejects(answer, undefined, place);
    assert.equal(calls.rows.length, 0, place);
    assert.deepEqual(calls.removed, [], place);
  }
});

test("Cancel after the text is saved deletes only this row, also a failed one", async (t) => {
  const { phone, calls } = create(t);
  await finishOne(phone).answer;
  const second = finishOne(phone);
  await second.answer;
  second.dictation.end(true);
  assert.deepEqual(calls.removed, [2]);

  const failed = create(t, { transcribe: () => Promise.reject(new Error("no model")) });
  const third = finishOne(failed.phone);
  await third.answer;
  assert.equal(failed.calls.rows.length, 1);
  third.dictation.end(true);
  assert.deepEqual(failed.calls.removed, [1]);
});

test("after Stop, a lost connection keeps the text in the history", async (t) => {
  const { phone, calls } = create(t);
  const { dictation, answer } = finishOne(phone);
  dictation.end(false);
  assert.equal((await answer).text, "Clean part 1.");
  assert.equal(calls.rows[0].text, "Clean part 1.");
  assert.deepEqual(calls.removed, []);
});

test("the app closes after Stop: the sound or the text is in the history", async (t) => {
  const { phone, calls } = create(t, { isDictating: () => true });
  const { answer } = finishOne(phone);
  await phone.shutdown();
  assert.equal(calls.rows[0].text, "");
  assert.equal(calls.rows[0].wav.length, 44 + SECOND);
  assert.deepEqual(await answer, { error: "failed" });

  let isCleaning = false;
  const clean = () => {
    isCleaning = true;
    return new Promise(() => {});
  };
  const cleaning = create(t, { clean });
  finishOne(cleaning.phone);
  await waitFor(() => isCleaning);
  await cleaning.phone.shutdown();
  assert.equal(cleaning.calls.rows[0].text, "part 1");
});

test("a dictation waits for a model that still starts", async (t) => {
  let ready;
  const starting = new Promise((resolve) => (ready = resolve));
  const { phone, calls } = create(t, { waitForModel: () => starting });
  const { answer } = finishOne(phone);
  await wait(150);
  // Nothing is in the speech queue, so a normal dictation has its place.
  assert.equal(calls.pieces.length, 0);
  ready();
  assert.equal((await answer).text, "Clean part 1.");
});

test("the model starts already while the user speaks", async (t) => {
  const starts = [];
  const { phone } = create(t, { waitForModel: async (isStart) => void starts.push(isStart) });
  phone.startDictation().end(true);
  assert.deepEqual(starts, [true], "before any sound, as a new dictation");
  await finishOne(phone).answer;
  assert.deepEqual(starts, [true, true, undefined], "a piece is not a new dictation");
});

test("a model that cannot start, or is too slow, gives failed and keeps the sound", async (t) => {
  const starts = [() => Promise.reject(new Error("no card")), () => new Promise(() => {})];
  for (const waitForModel of starts) {
    const { phone, calls } = create(t, { waitForModel, answerMs: 200 });
    const [answer] = await Promise.all([finishOne(phone).answer, wait(300)]);
    assert.deepEqual(answer, { error: "failed" });
    assert.equal(calls.pieces.length, 0);
    assert.equal(calls.rows[0].wav.length, 44 + SECOND);
  }
});

test("Turn off after Stop keeps the text", async (t) => {
  const { phone, calls } = create(t);
  await phone.setEnabled(true);
  calls.dictating = true;
  const { answer } = finishOne(phone);
  await phone.setEnabled(false);
  calls.dictating = false;
  assert.equal((await answer).text, "Clean part 1.");
  assert.equal(calls.rows.length, 1);
});

test("a history that cannot be saved does not lose the text", async (t) => {
  const { phone } = create(t, {
    save: () => {
      throw new Error("disk full");
    },
  });
  const dictation = phone.startDictation();
  speak(dictation, sound(1));
  assert.equal((await dictation.finish()).text, "Clean part 1.");
});
