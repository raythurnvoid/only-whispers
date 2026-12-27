const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const PhoneDictation = require("../../src/helpers/phoneDictation");
const debugLogger = require("../../src/helpers/debugLogger");

const off = { home: "off", dictionary: "off", sound: false, discarded: false, delete: false };
const full = { home: "edit", dictionary: "edit", sound: true, discarded: true, delete: true };
const hello = { v: 1, n: 1, op: "hello" };
const take = { origin: "app", id: "a".repeat(32) };

function setup(t, overrides = {}, Phone = PhoneDictation) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "phone-access-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const options = {
    userData,
    isDictating: () => false,
    waitForModel: async () => {},
    transcribe: async () => ({ text: "example" }),
    clean: async (text) => text,
    save: t.mock.fn(() => ({ stored: true, rowId: 7 })),
    finishSave: t.mock.fn(),
    onChange: t.mock.fn(),
    library: t.mock.fn(() => ({ session: "example" })),
    libraryClose: t.mock.fn(),
    firewall: {},
    ...overrides,
  };
  const phone = new Phone(options);
  phone.log = () => {};
  phone.state.enabled = true;
  phone.addPhone("phone", "Test");
  const current = () => phone.getState().phones[0];
  const identity = () => ({ ...phone.identities()[0], connection: "stream" });
  t.after(() => phone.shutdown());
  return { phone, options, current, identity };
}

test("away from home only a paired and allowed VPN receiver can start", async (t) => {
  const starts = [];
  const close = t.mock.fn();
  t.mock.method(os, "hostname", () => "Studio");
  t.mock.method(
    require("../../src/helpers/phoneReceiverProcess"),
    "startReceiverProcess",
    async (options) => {
      starts.push(options.tailscaleOnly);
      return { close, setPhones() {} };
    }
  );
  const file = require.resolve("../../src/helpers/phoneDictation");
  const original = require.cache[file];
  delete require.cache[file];
  const Phone = require(file);
  require.cache[file] = original;
  const ip = "100.72.1.1";
  let allowed = false;
  let problem = "firewall";
  const firewall = {
    findProblem: async () => problem,
    isInNetwork: async () => false,
    tailscaleAddress: () => ip,
    allowsTailscale: async (target) => target === ip && allowed,
  };
  const { phone } = setup(t, { firewall, showNear() {}, showCutOff() {} }, Phone);
  phone.secretKey = () => Buffer.alloc(32);
  await phone.apply();
  assert.deepEqual(starts, []);
  allowed = true;
  await phone.apply();
  assert.deepEqual(starts, [ip]);
  assert.equal(await phone.startPairing(), null);
  assert.equal(phone.getState().tailscaleOnly, true);
  assert.deepEqual(phone.getAccess(phone.identities()[0]), full);
  problem = "blocked";
  await phone.apply();
  assert.equal(close.mock.callCount(), 1);
  assert.deepEqual(starts, [ip]);
  problem = null;
  await phone.apply();
  assert.deepEqual(starts, [ip, null]);
  problem = "firewall";
  phone.state.phones = [];
  await phone.apply();
  assert.equal(close.mock.callCount(), 2);
  assert.deepEqual(starts, [ip, null]);
});

test("new and existing confirmed phones get all supported actions without a new pairing", (t) => {
  const { phone, options, identity } = setup(t);
  const original = phone.state.phones[0];
  assert.deepEqual(phone.getAccess(identity()), full, "new pair");
  for (const fields of [
    { pairing: undefined, generation: undefined },
    { grants: off },
    { grants: { ...off, home: "view", dictionary: "edit" } },
    { grants: full },
  ]) {
    phone.write({ phones: [{ ...original, ...fields }] });
    const restart = new PhoneDictation(options);
    const [saved] = restart.identities();
    assert.equal(saved.peer, original.id);
    assert.deepEqual(restart.getAccess(saved), full, "existing pair");
    assert.equal(restart.getAccess({ ...saved, generation: "stale" }), null);
    assert.ok(!("grants" in restart.getState().phones[0]));
  }
});

test("a pending replacement gets no access and cannot restore a removed phone", (t) => {
  const { phone, current, identity } = setup(t);
  const previous = identity();
  const replacement = phone.addPhone("phone", "Nearby", true);
  assert.equal(phone.getAccess(previous), null);
  assert.equal(current().pending, true);
  assert.equal(phone.getAccess({ ...previous, pairing: replacement.pairing }), null);
  assert.equal(phone.identities().length, 0);
  phone.takeBackPhone(replacement);
  assert.deepEqual(phone.getAccess(identity()), full);
  assert.equal(phone.getAccess(previous), null);
  const again = phone.addPhone("phone", "Again", true);
  phone.confirmPhone(again);
  assert.deepEqual(phone.getAccess(identity()), full);
  assert.equal(phone.identities().length, 1);
  assert.equal(phone.removePhone("phone", previous.generation), null);
  assert.equal(phone.identities().length, 1, "an old confirmation cannot remove a new pair");
  const last = phone.addPhone("phone", "Last", true);
  phone.removePhone("phone");
  phone.takeBackPhone(last);
  assert.equal(phone.getState().phones.length, 0);
});

test("a failed removal stays blocked and warns about restart", (t) => {
  const { phone, identity } = setup(t);
  const before = identity();
  t.mock.method(debugLogger, "warn", () => {});
  t.mock.method(fs, "renameSync", () => {
    throw new Error("full");
  });
  assert.throws(() => phone.removePhone("phone"), /full/);
  assert.equal(phone.getState().accessWarning, true);
  assert.equal(phone.getAccess(before), null);
});

test("revoked work cannot return a private frame even after pairing again", async (t) => {
  const pending = Promise.withResolvers();
  const { phone, identity, options } = setup(t, { library: () => pending.promise });
  const answer = phone.request(identity(), hello);
  phone.removePhone("phone");
  phone.addPhone("phone", "Studio");
  assert.equal(options.libraryClose.mock.callCount(), 1);
  assert.equal(options.libraryClose.mock.calls[0].arguments[0].signal.aborted, true);
  pending.resolve({ session: "expired", private: true });
  assert.deepEqual(await answer, { error: "denied" });
});

test("main rechecks the exact pairing, frame and live stream before dispatch", async (t) => {
  const { phone, identity, options } = setup(t);
  assert.equal((await phone.request({ ...identity(), peer: "stranger" }, hello)).error, "denied");
  assert.equal((await phone.request(identity(), { ...hello, path: "x" })).error, "invalid");
  assert.equal(options.library.mock.callCount(), 0);
  assert.equal((await phone.request(identity(), hello)).ok, true);
  phone.closeLibrary();
  assert.equal(options.libraryClose.mock.callCount(), 1);
  assert.equal((await phone.request(identity(), { v: 1, op: "changes", n: 2 })).error, "denied");
});

function finish(phone, context = take) {
  const dictation = phone.startDictation(context);
  dictation.write(Buffer.alloc(3200));
  return { dictation, reply: dictation.finish() };
}

test("an app take stays pending through the late Cancel window", async (t) => {
  const { phone, options } = setup(t);
  const { dictation, reply } = finish(phone);
  assert.deepEqual(await reply, { text: "example", language: "en", stored: true, id: take.id });
  assert.equal(options.finishSave.mock.callCount(), 0, "no publication before close");
  assert.equal(phone.startDictation(take), null);
  dictation.end(true);
  dictation.end(false);
  assert.equal(options.finishSave.mock.callCount(), 1);
  assert.deepEqual(options.finishSave.mock.calls[0].arguments, [7, "cancel", take]);
});

test("loss, Cancel and child exit join a pending save in either order", async (t) => {
  for (const [reason, outcome] of [
    [false, "publish"],
    [true, "cancel"],
    ["unknown", "unknown"],
  ]) {
    for (const early of [false, true]) {
      const saved = Promise.withResolvers();
      const saving = Promise.withResolvers();
      const { phone, options } = setup(t, {
        save: () => {
          saving.resolve();
          return saved.promise;
        },
      });
      const { dictation, reply } = finish(phone);
      await saving.promise;
      if (early) dictation.end(reason);
      assert.equal(options.finishSave.mock.callCount(), 0);
      saved.resolve({ stored: true, rowId: 42 });
      await reply;
      if (!early) dictation.end(reason);
      assert.equal(options.finishSave.mock.callCount(), 1);
      assert.deepEqual(options.finishSave.mock.calls[0].arguments, [42, outcome, take]);
    }
  }
});

async function receiverProcess(t, startDictation) {
  const child = new EventEmitter();
  child.connected = true;
  child.send = ({ name, id }) => {
    if (name === "start") child.emit("message", { answer: id, value: {} });
  };
  t.mock.method(require("node:child_process"), "fork", () => child);
  const file = require.resolve("../../src/helpers/phoneReceiverProcess");
  const original = require.cache[file];
  delete require.cache[file];
  t.after(() => (require.cache[file] = original));
  const receiver = await require(file).startReceiverProcess({
    startDictation,
    onCrash() {},
  });
  return { child, receiver };
}

test("a receiver exit during a take leaves its outcome unknown", async (t) => {
  const ended = [];
  const { child, receiver } = await receiverProcess(t, () => ({
    end: (reason) => ended.push(reason),
  }));
  child.emit("message", { name: "startDictation", args: [1, take] });
  child.emit("exit");
  await receiver.ended;
  assert.deepEqual(ended, ["unknown"]);
});

test("the child can pull one result part at a time only for the open take", async (t) => {
  let n = 0;
  const { child, receiver } = await receiverProcess(t, () => ({
    replyPart: () => ({ n: n++ }),
    end() {},
  }));
  const pull = async () => {
    const next = Promise.withResolvers();
    child.send = next.resolve;
    child.emit("message", { id: 2, name: "replyPart", args: [1] });
    return next.promise;
  };
  child.emit("message", { name: "startDictation", args: [1, take] });
  assert.deepEqual(await pull(), { answer: 2, value: { n: 0 } });
  assert.equal(n, 1);
  child.emit("message", { name: "end", args: [1, true] });
  assert.deepEqual(await pull(), { answer: 2, isError: true });
  assert.equal(n, 1);
  child.emit("exit");
  await receiver.ended;
});

test("the keyboard reply stays unchanged and connection tests save nothing", async (t) => {
  const { phone, options } = setup(t);
  const keyboard = finish(phone, { origin: "keyboard" });
  assert.deepEqual(await keyboard.reply, { text: "example", language: "en" });
  keyboard.dictation.end(false);
  const probe = finish(phone, { origin: "keyboard", test: true });
  await probe.reply;
  probe.dictation.end(false);
  assert.equal(options.save.mock.callCount(), 1);
  assert.equal(options.finishSave.mock.callCount(), 1);
});

test("app replies preserve text and report a safe save failure or saved silence", async (t) => {
  for (const reason of ["not_ready", "history_off", "private"]) {
    const { phone } = setup(t, { save: () => ({ stored: false, saveReason: reason }) });
    const { reply } = finish(phone);
    assert.deepEqual(await reply, {
      text: "example",
      language: "en",
      stored: false,
      id: take.id,
      saveReason: reason === "private" ? "failed" : reason,
    });
  }
  const { phone } = setup(t, { transcribe: async () => ({ text: "" }) });
  assert.deepEqual(await finish(phone).reply, { error: "no_speech", stored: true, id: take.id });
});

test("a reply over one million bytes has a save state and no partial text", async (t) => {
  const { phone } = setup(t, { clean: async () => "🌜".repeat(250000) });
  const { reply } = finish(phone);
  const result = await reply;
  assert.ok(!Object.hasOwn(result, "text"));
  assert.deepEqual(result, { error: "too_large", id: take.id, stored: true });
});

test("the first byte over the limit uses parts and keeps the original save state", async (t) => {
  for (const reason of ["history_off", "not_ready", "failed", null]) {
    const meta = { stored: !reason, ...(reason && { saveReason: reason }) };
    const shape = { text: "", language: "en", id: take.id, ...meta };
    const size = Buffer.byteLength(JSON.stringify(shape));
    let text = "X".repeat(1_000_000 - size);
    const { phone, identity } = setup(t, {
      clean: async () => text,
      save: () => ({ ...meta, rowId: 7 }),
    });
    const origin = identity();
    await phone.request(origin, hello);
    const context = { ...origin, ...take, replyParts: 1, control: origin.connection };
    const exact = finish(phone, context);
    const normal = await exact.reply;
    assert.ok(normal.text === text, "one million bytes still fit");
    assert.equal(Buffer.byteLength(JSON.stringify(normal)), 1_000_000);
    exact.dictation.end(false);
    text += "X";
    const over = finish(phone, context);
    const marker = await over.reply;
    assert.ok(marker.parts === true && !Object.hasOwn(marker, "text"), "no long text across IPC");
    let offset = 0;
    for (let n = 0; offset < text.length; n++) {
      const { text: piece, ...fields } = over.dictation.replyPart();
      assert.ok(piece && text.startsWith(piece, offset));
      offset += piece.length;
      const last = offset === text.length;
      assert.deepEqual(fields, { id: take.id, n, last, ...(last && { ...meta, language: "en" }) });
    }
    assert.throws(() => over.dictation.replyPart(), /closed/);
    over.dictation.end(false);
  }
});

test("main stops long replies after revocation or loss of the original control stream", async (t) => {
  for (const reason of ["revoke", "control", "cancel"]) {
    const { phone, identity } = setup(t, {
      clean: async () => String.fromCharCode(1).repeat(190000),
    });
    const origin = identity();
    await phone.request(origin, hello);
    const { dictation, reply } = finish(phone, {
      ...origin,
      ...take,
      replyParts: 1,
      control: origin.connection,
    });
    assert.ok((await reply).parts);
    const first = dictation.replyPart();
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 256 * 1024);
    if (reason === "revoke") phone.addPhone("phone", "Studio");
    if (reason === "control") phone.endStream(origin.connection);
    if (reason === "cancel") dictation.end(true);
    if (reason !== "cancel") await phone.request(identity(), hello);
    assert.throws(() => dictation.replyPart(), /closed/, reason);
    dictation.end(false);
  }
});
