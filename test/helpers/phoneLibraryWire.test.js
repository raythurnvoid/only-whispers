const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setImmediate: nextTurn } = require("node:timers/promises");
const PhoneDictation = require("../../src/helpers/phoneDictation");
const {
  validRequest,
  parseMessage,
  replyFor,
  MAX_FRAME,
} = require("../../src/helpers/phoneLibraryWire");
const { createLibrary, charge } = require("../../src/helpers/phoneLibraryWireStream");

const hello = { v: 1, n: 1, op: "hello" };
const peer = { peer: "test", pairing: "first", generation: "initial" };
const operation = "a".repeat(32);
const target = { operation, row: "row", rev: "1" };
const header = { v: 1, audio: "pcm_s16le", rate: 16000, channels: 1, language: "auto" };

function frame(object) {
  const body = Buffer.from(JSON.stringify(object));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

test("the hello bytes and the legacy probe have a big-endian size", () => {
  assert.equal(
    frame(hello).toString("hex"),
    "0000001a7b2276223a312c226e223a312c226f70223a2268656c6c6f227d"
  );
  assert.equal(
    frame({ v: 1, op: "libraryInfo" }).toString("hex"),
    "0000001a7b2276223a312c226f70223a226c696272617279496e666f227d"
  );
});

test("reject repeated keys, malformed UTF-8, unpaired surrogates and deep nesting", () => {
  const slash = String.fromCharCode(92);
  for (const body of [
    '{"op":1,"op":2}',
    '{"base":{"d":"0","' + slash + 'u0064":"1"}}',
    '{"word":"' + slash + 'ud800"}',
    '{"x":[[[[]]]]}',
    '{"n":1.000000000000000001}',
    Buffer.from([34, 255, 34]),
  ])
    assert.throws(() => parseMessage(Buffer.from(body)));
  const text = 'A "line" with } and : and emoji 🌜';
  assert.equal(parseMessage(Buffer.from(JSON.stringify({ text }))).text, text);
});

test("every operation checks its own fields and no other fields", () => {
  assert.ok(!validRequest({ ...hello, ...target, op: "history.review", value: null }));
  assert.ok(!validRequest({ ...hello, op: "history.get", row: "row", field: "reviewSeed" }));
  assert.ok(
    !validRequest({
      ...hello, op: "text.begin", action: "history.review", field: "value", base: target,
      byteLength: "400000",
    })
  );
  const samples = {
    hello: { session: "control" },
    "history.list": { anchor: "last", discarded: true },
    "history.get": { row: "row", field: "review", part: "part", rev: "1" },
    "history.fromTake": { id: operation },
    changes: { h: "0", d: "2", row: "row", rev: "1", discarded: false },
    "words.list": { cursor: "next" },
    "words.get": { wordHandle: "word", d: "1", part: "p" },
    "audio.open": { row: "row", rev: "1", discarded: false },
    "audio.read": { offset: "4294967296", count: "65536" },
    "history.create": { operation, text: "example" },
    "history.edit": { ...target, text: "a", section: "section" },
    "history.delete": { ...target, discarded: true },
    "history.retry": { ...target, recover: true, discarded: true },
    "words.add": { operation, d: "2", words: ["Test", "合成"] },
    "words.rename": { operation, d: "2", wordHandle: "word", word: "new" },
    "words.remove": { operation, d: "2", wordHandle: "word" },
    "import.begin": { operation, formatHint: "mp4", byteLength: "9876543210" },
    "import.part": { operation, offset: "0", length: "2" },
    "import.finish": { operation, total: "123" },
    "text.begin": { action: "history.edit", field: "text", base: target, byteLength: "400000" },
    "text.part": { transfer: "text", offset: "0", length: "2" },
    "text.finish": { transfer: "text", total: "300001" },
    "operation.status": { action: "words.remove", operation },
    "operation.cancel": { action: "history.retry", operation, discarded: true },
  };
  for (const [op, fields] of Object.entries(samples)) {
    const request = { ...hello, op, ...fields };
    const bytes = op.endsWith(".part") ? Buffer.alloc(2) : undefined;
    assert.ok(validRequest(request, bytes), op);
    assert.ok(!validRequest({ ...request, peer: "other" }, bytes), op);
    assert.ok(!validRequest(request, Buffer.alloc(1)), op);
  }
  for (const fields of [
    { v: 2 },
    { n: 0 },
    { n: 2 ** 53 },
    { n: "1" },
    { op: "toString" },
    { op: "history.list", discarded: 1 },
    { op: "words.list", cursor: "a", anchor: "b" },
    { op: "history.edit", ...target, rev: "01", text: "text" },
    { op: "history.delete", ...target, operation: operation.toUpperCase() },
    { op: "history.fromTake", id: "1234" },
    { op: "history.get", field: "title", row: "r" },
    { op: "words.get", part: "p", wordHandle: "w" },
    { op: "words.add", ...samples["words.add"], words: ["bad\nlabel"] },
    { op: "text.begin", ...samples["text.begin"], base: { ...target, op: "history.delete" } },
    { op: "text.begin", ...samples["text.begin"], field: "raw" },
    { op: "import.begin", operation, formatHint: "file://local" },
    { op: "audio.read", offset: "9223372036854775808", count: "1" },
    { op: "audio.read", offset: "0", count: "65537" },
    { op: "operation.status", operation, action: "changes" },
    { op: "history.create", operation, text: "🎵".repeat(MAX_FRAME / 4) },
  ])
    assert.equal(validRequest({ ...hello, ...fields }), false, fields.op);
});

test("the bridge drops untrusted errors, oversized replies and wrong binary lengths", () => {
  const request = { ...hello, op: "audio.read", count: "2" };
  assert.deepEqual(replyFor(hello, { error: "private" }), {
    v: 1,
    n: 1,
    ok: false,
    error: "failed",
  });
  assert.deepEqual(replyFor(hello, { error: "busy", retryAfterMs: 200, text: "private" }), {
    v: 1,
    n: 1,
    ok: false,
    error: "busy",
    retryAfterMs: 200,
  });
  assert.equal(replyFor(hello, { text: "a".repeat(MAX_FRAME) }).error, "too_large");
  assert.equal(replyFor(request, { length: "2", bytes: Buffer.alloc(1) }).ok, false);
  assert.equal(replyFor(request, { length: "3", bytes: Buffer.alloc(3) }).ok, false);
  assert.equal(replyFor(request, { length: "2", bytes: Buffer.alloc(2) }).ok, true);
});

test("failed attempts count across requests with separate limits for reads, writes and control", () => {
  const budget = {};
  const all = {};
  const spend = (op, now = 0) => charge(budget, all, { op }, now);
  for (let i = 0; i < 12; i++) assert.ok(!spend("history.list"));
  assert.equal(spend("history.list"), 167);
  assert.ok(!spend("history.list", 167));
  assert.ok(!spend("history.retry"));
  assert.ok(!spend("history.retry"));
  assert.equal(spend("history.retry"), 60_000);
  assert.equal(spend("words.add"), 5000);
  assert.ok(!spend("operation.status"));
  assert.ok(!spend("operation.cancel"));
  assert.ok(!spend("changes"));
  for (let i = 0; i < 3; i++) assert.ok(!spend("history.delete", 60_000));
  assert.equal(spend("history.delete", 65_000), 55_000);
  const global = {};
  for (let i = 0; i < 24; i++) assert.ok(!charge({}, global, hello, 0));
  assert.ok(charge({}, global, hello, 0) > 0);
  const write = { op: "text.begin", action: "history.edit" };
  for (let i = 0; i < 30; i++) assert.ok(!charge({}, global, write, 0));
  assert.equal(charge({}, global, write, 0), 60_000);
});

// Only in-memory streams. No socket or installed app is used.
function socket() {
  const done = Promise.withResolvers();
  let reason = null;
  return {
    close: (_code, bytes) => {
      reason = bytes.toString();
      done.resolve();
    },
    closed: () => done.promise,
    closeReason: () => reason,
  };
}

function stream(input) {
  const sent = [];
  let offset = 0;
  const recv = {
    readExact: async (count) => {
      if (offset + count > input.length) throw new Error("end");
      offset += count;
      return input.subarray(offset - count, offset);
    },
    read: async (count) =>
      offset < input.length
        ? recv.readExact(Math.min(count, input.length - offset, 3))
        : Buffer.alloc(0),
  };
  const send = {
    writeAll: async (data) => {
      sent.push(data);
    },
    finish: async () => {},
    stopped: async () => null,
  };
  return { send, recv, sent, offset: () => offset };
}

function answer(bytes) {
  return JSON.parse(bytes.subarray(4, 4 + bytes.readUInt32BE()).toString());
}

test("a revoked stream sends no private result that was still in flight", async () => {
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const wire = createLibrary(
    () => {
      started.resolve();
      return pending.promise;
    },
    () => {}
  );
  const io = stream(frame(hello));
  const work = wire.serve(wire.admit(socket(), peer), io);
  await started.promise;
  wire.revoke(new Map([[peer.peer, { ...peer, generation: "later" }]]));
  pending.resolve({ session: "private" });
  await work;
  assert.equal(io.sent.length, 0, "no private frame after revocation");
});

test("admission counts before hello and frees capacity on timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wire = createLibrary(
    () => assert.fail(),
    () => {}
  );
  const first = wire.admit(socket(), peer);
  assert.ok(wire.admit(socket(), peer));
  assert.equal(wire.admit(socket(), peer), null);
  for (let i = 0; i < 6; i++) assert.ok(wire.admit(socket(), { peer: String(i) }));
  assert.equal(wire.admit(socket(), { peer: "new" }), null);
  const work = wire.serve(first, { recv: { readExact: () => new Promise(() => {}) } });
  t.mock.timers.tick(5000);
  await assert.rejects(work, /late/);
  assert.ok(wire.admit(socket(), peer));
  wire.revoke(new Map());
});

async function openStream(wire, requests) {
  const item = wire.admit(socket(), peer);
  const input = Buffer.concat(requests.map(frame));
  const io = stream(input);
  const ready = Promise.withResolvers();
  const read = io.recv.readExact;
  io.recv.readExact = (n) => {
    if (io.offset() < input.length) return read(n);
    ready.resolve();
    return item.socket.closed().then(() => {
      throw new Error("closed");
    });
  };
  const ended = assert.rejects(wire.serve(item, io), /closed/);
  await ready.promise;
  return { ...item, io, ended };
}

test("a second stream needs the control session and closes with it", async () => {
  const wire = createLibrary(
    () => ({ session: "control" }),
    () => {}
  );
  const primary = await openStream(wire, [hello]);
  const bad = stream(frame({ ...hello, session: "wrong" }));
  await wire.serve(wire.admit(socket(), peer), bad);
  assert.equal(answer(bad.sent[0]).error, "denied");
  const media = await openStream(wire, [{ ...hello, session: "control" }]);
  assert.equal(answer(media.io.sent[0]).ok, true);
  wire.close(primary.context.connection);
  assert.ok(media.socket.closeReason() !== null);
  await Promise.all([primary.ended, media.ended]);
});

test("import starts and polls on control and finishes on the second connection", async () => {
  const calls = [];
  const wire = createLibrary(
    (_context, request) => {
      calls.push(request.op);
      return { session: "control" };
    },
    () => {}
  );
  const finish = { ...hello, op: "import.finish", n: 2, operation, total: "0" };
  const first = stream(Buffer.concat([frame(hello), frame(finish)]));
  await wire.serve(wire.admit(socket(), peer), first);
  assert.equal(answer(first.sent[1]).error, "invalid");
  const control = await openStream(wire, [hello]);
  for (const request of [
    { op: "import.begin", formatHint: "unknown" },
    { op: "operation.status", action: "import.begin" },
  ]) {
    const second = stream(
      Buffer.concat([
        frame({ ...hello, session: "control" }),
        frame({ ...hello, ...request, n: 2, operation }),
      ])
    );
    await wire.serve(wire.admit(socket(), peer), second);
    assert.equal(answer(second.sent[1]).error, "invalid");
  }
  wire.close(control.context.connection);
  await control.ended;
  assert.deepEqual(calls, ["hello", "hello", "hello", "hello"]);
});

test("the receiver reads zero file bytes until this import has approval", async () => {
  for (const approved of [false, true]) {
    const received = [];
    const wire = createLibrary(
      (_context, q, bytes) => {
        if (q.op === "hello") return { session: "control" };
        if (q.op === "import.begin") return { state: "awaitingApproval" };
        if (q.op === "operation.status") return { state: approved ? "ready" : "awaitingApproval" };
        if (bytes) received.push(bytes.toString());
        return {};
      },
      () => {}
    );
    const control = await openStream(wire, [
      hello,
      { ...hello, op: "import.begin", n: 2, operation, formatHint: "unknown" },
      { ...hello, op: "operation.status", n: 3, operation, action: "import.begin" },
    ]);
    const part = { ...hello, op: "import.part", n: 2, operation, offset: "0", length: "5" };
    const commands = Buffer.concat([frame({ ...hello, session: "control" }), frame(part)]);
    const upload = stream(Buffer.concat([commands, Buffer.from("audio")]));
    await wire.serve(wire.admit(socket(), peer), upload).catch((error) => {
      assert.equal(error.message, "end");
    });
    wire.close(control.context.connection);
    await control.ended;
    assert.equal(upload.offset() - commands.length, approved ? 5 : 0, "bytes read before approval");
    assert.deepEqual(received, approved ? ["audio"] : []);
  }
});

test("a revoked player cannot send the rest of a partially written audio block", async () => {
  const wire = createLibrary(
    (_context, q) => {
      if (q.op === "hello") return { session: "control" };
      if (q.op === "audio.open") return { byteLength: "5", format: "wav" };
      return { length: "5", bytes: Buffer.from("audio") };
    },
    () => {}
  );
  const control = await openStream(wire, [hello]);
  const media = wire.admit(socket(), peer);
  const playback = stream(
    Buffer.concat([
      frame({ ...hello, session: "control" }),
      frame({ ...hello, n: 2, op: "audio.open", row: "row", rev: "1" }),
      frame({ ...hello, n: 3, op: "audio.read", offset: "0", count: "5" }),
    ])
  );
  let written = 0;
  playback.send.write = async (data) => {
    if (!written) {
      const length = data.readUInt32BE() + 4;
      assert.equal(answer(data).length, "5");
      assert.equal(data.subarray(length).toString(), "audio");
      wire.close(control.context.connection);
      written++;
      return length + 1;
    }
    written += data.length;
    return data.length;
  };
  await wire.serve(media, playback);
  await control.ended;
  assert.equal(written, 1, "no extra byte after revoke");
});

test("a stalled incoming text block releases the stream on timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = Promise.withResolvers();
  const wire = createLibrary(
    (_context, q) => (q.op === "hello" ? { session: "control" } : { transfer: "token" }),
    () => {}
  );
  const item = wire.admit(socket(), peer);
  const input = stream(
    Buffer.concat([
      frame(hello),
      frame({
        ...hello,
        n: 2,
        op: "text.begin",
        action: "history.create",
        field: "text",
        base: { operation },
        byteLength: "9",
      }),
      frame({ ...hello, n: 3, op: "text.part", transfer: "token", offset: "0", length: "9" }),
    ])
  );
  input.recv.read = () => {
    waiting.resolve();
    return new Promise(() => {});
  };
  const work = wire.serve(item, input);
  await waiting.promise;
  t.mock.timers.tick(10000);
  await assert.rejects(work, /late/);
  assert.ok(item.socket.closeReason() !== null);
});

test("an unsupported version, replay or oversized frame never reaches the handler", async () => {
  const calls = [];
  const wire = createLibrary(
    (_context, q) => {
      calls.push(q.op);
      return { session: "control" };
    },
    () => {}
  );
  const version = stream(frame({ ...hello, v: 2 }));
  await wire.serve(wire.admit(socket(), peer), version);
  assert.deepEqual(answer(version.sent[0]).versions, [1]);
  const huge = stream(Buffer.from([0, 4, 0, 1]));
  await assert.rejects(wire.serve(wire.admit(socket(), peer), huge), /invalid/);
  assert.equal(huge.offset(), 4);
  const twice = stream(Buffer.concat([frame(hello), frame({ ...hello, op: "changes" })]));
  await wire.serve(wire.admit(socket(), peer), twice);
  assert.deepEqual(calls, ["hello"]);
});

test("binary blocks require a transfer and are complete before the next request", async () => {
  const received = [];
  const wire = createLibrary(
    (_context, request, bytes) => {
      if (bytes) received.push(bytes.toString());
      if (request.op === "hello") return { session: "control" };
      if (request.op === "text.begin") return { transfer: "token" };
      return {};
    },
    () => {}
  );
  const begin = {
    ...hello,
    n: 2,
    op: "text.begin",
    field: "text",
    action: "history.create",
    base: { operation },
    byteLength: "7",
  };
  const part = { ...hello, n: 3, op: "text.part", transfer: "token", offset: "0", length: "7" };
  const finish = { ...hello, n: 4, op: "text.finish", transfer: "token", total: "7" };
  const denied = stream(Buffer.concat([frame(hello), frame(part), Buffer.from("example")]));
  await wire.serve(wire.admit(socket(), peer), denied);
  assert.equal(answer(denied.sent[1]).error, "denied");
  assert.equal(denied.offset(), frame(hello).length + frame(part).length);
  const ok = stream(
    Buffer.concat([frame(hello), frame(begin), frame(part), Buffer.from("example"), frame(finish)])
  );
  await assert.rejects(wire.serve(wire.admit(socket(), peer), ok), /end/);
  assert.deepEqual(received, ["example"]);
  assert.equal(answer(ok.sent[3]).n, 4);
});

// Exercise the real protocol routing with synthetic iroh and UDP objects.
async function receiver(t, options = {}) {
  const pending = [];
  let next;
  const endpoint = {
    id: () => "computer",
    acceptNext: () =>
      new Promise((resolve) => {
        if (pending.length) resolve(pending.shift());
        else next = resolve;
      }),
    close: async () => next(null),
  };
  const protocols = [];
  const binds = [];
  const builder = {
    secretKey() {},
    bindAddr: (addr) => binds.push(addr),
    alpns: (names) => protocols.push(...names.map(String)),
    bind: async () => endpoint,
  };
  const iroh = require.resolve("@number0/iroh");
  const original = require.cache[iroh];
  require.cache[iroh] = { exports: { Endpoint: { builder: () => builder }, presetMinimal() {} } };
  const network = () => ({
    local: [{ address: "127.0.0.1", family: "IPv4", cidr: "127.0.0.1/8", internal: true }],
  });
  t.mock.method(require("node:os"), "networkInterfaces", network);
  t.mock.method(require("node:dgram"), "createSocket", () => {
    const stub = new EventEmitter();
    stub.bind = (_port, _host, ready) => ready?.();
    stub.send = () => stub.emit("message", Buffer.alloc(1));
    stub.close = () => {};
    return stub;
  });
  const file = require.resolve("../../src/helpers/phoneReceiver");
  delete require.cache[file];
  const { startReceiver, LIBRARY_ALPN, ALPN } = require(file);
  const starts = [];
  const ends = [];
  const laptop = await startReceiver({
    phones: [peer],
    log() {},
    library: () => ({ session: "control", version: 1 }),
    libraryClose() {},
    startDictation: (context) => {
      starts.push(context);
      return {
        write() {},
        finish: async () =>
          context.origin === "app"
            ? { text: "example", language: "en", id: context.id, stored: true }
            : { text: "example", language: "en" },
        end: (cancelled) => ends.push(cancelled),
      };
    },
    ...options,
  });
  t.after(async () => {
    await laptop.close();
    delete require.cache[file];
    if (original) require.cache[iroh] = original;
    else delete require.cache[iroh];
  });
  const connect = (
    data,
    protocol = ALPN,
    identity = peer.peer,
    from = "127.0.0.1",
    to = "127.0.0.1"
  ) => {
    const connection = socket();
    const io = stream(data);
    const sent = Promise.withResolvers();
    let accepted = false;
    const wait = () =>
      connection.closed().then(() => {
        throw new Error("closed");
      });
    connection.remoteId = () => identity;
    connection.alpn = () => protocol;
    connection.paths = () => [];
    connection.acceptUni = wait;
    connection.acceptBi = async () => {
      if (accepted) return wait();
      accepted = true;
      return io;
    };
    const read = io.recv.readExact;
    io.recv.readExact = (n) => (n === 1 && protocol === LIBRARY_ALPN ? wait() : read(n));
    const write = io.send.writeAll;
    io.send.writeAll = async (bytes) => {
      await write(bytes);
      sent.resolve(bytes);
      if (protocol !== LIBRARY_ALPN) connection.close(0n, Buffer.alloc(0));
    };
    const incoming = {
      remoteAddr: async () => ({ kind: "ip", addr: `${from}:123` }),
      localAddr: async () => ({ kind: "ip", addr: to }),
      ignore: () => connection.close(0n, Buffer.from("ignored")),
      remoteAddrValidated: async () => true,
      accept: async () => ({ connect: async () => connection }),
    };
    if (next) {
      next(incoming);
      next = null;
    } else pending.push(incoming);
    return { connection, io, reply: sent.promise, accepted: () => accepted };
  };
  return { connect, binds, protocols, LIBRARY_ALPN, starts, ends, laptop };
}

const own = "100.72.1.1";
const from = "100.72.1.2";
const adapter = { family: "IPv4", address: own, mac: "00:00:00:00:00:00" };
const vpn = {
  platform: "win32",
  networkInterfaces: () => ({ ...require("node:os").networkInterfaces(), Tailscale: [adapter] }),
};

test("paired local replies teach the second route without changing the saved identity", async (t) => {
  const { connect, LIBRARY_ALPN, starts, laptop } = await receiver(t, vpn);
  const local = connect(frame(hello), LIBRARY_ALPN);
  assert.equal(answer(await local.reply).tailscale, own + ":42158");
  const check = frame({ v: 1, op: "routeInfo" });
  const status = JSON.parse(await connect(check).reply);
  assert.equal(status.route, "local");
  assert.equal(status.tailscale, own + ":42158");
  assert.equal(
    JSON.parse(await connect(check, undefined, peer.peer, from, own).reply).route,
    "tailscale"
  );
  assert.equal(starts.length, 0);
  assert.equal(JSON.parse(await connect(frame(header)).reply).tailscale, own + ":42158");
  laptop.setPhones([]);
  await local.connection.closed();
});

test("a Tailscale-only receiver accepts paired traffic but no discovery, pairing or other address", async (t) => {
  const { connect, binds, protocols, LIBRARY_ALPN, starts, laptop } = await receiver(t, {
    ...vpn,
    tailscaleOnly: own,
  });
  assert.deepEqual(binds, [own + ":42158"]);
  assert.deepEqual(protocols, ["only-whispers/dictation/1", "only-whispers/library/1"]);
  for (const [source, dest, protocol, phone] of [
    [from, "127.0.0.1"],
    ["127.0.0.1", own],
    [from, null],
    [from, from],
    [own, own],
    [from, own, LIBRARY_ALPN, "unknown"],
    [from, own, Buffer.from("only-whispers/pair/1")],
    [from, own, Buffer.from("only-whispers/pair-near/1")],
  ]) {
    const attempt = connect(frame(hello), protocol, phone, source, dest);
    await attempt.connection.closed();
    assert.equal(attempt.accepted(), false);
  }
  const active = connect(frame(hello), LIBRARY_ALPN, peer.peer, from, own);
  assert.equal(answer(await active.reply).session, "control");
  const take = connect(frame(header), undefined, peer.peer, from, own);
  assert.equal(JSON.parse(await take.reply).text, "example");
  assert.equal(starts.length, 1);
  laptop.setPhones([{ ...peer, generation: "changed" }]);
  await active.connection.closed();
});

test("a shared range or another VPN cannot replace the Tailscale interface", async () => {
  const {
    tailscaleAddress,
    phoneRoute,
    nearAddresses,
  } = require("../../src/helpers/phoneNetworks");
  for (const network of [
    {},
    { Other: [adapter] },
    { Tailscale: [{ ...adapter, mac: "ff" }] },
    { Tailscale: [{ ...adapter, address: "100.128.0.1" }] },
    { Tailscale: [adapter, adapter] },
  ]) {
    assert.equal(
      tailscaleAddress(() => network, "win32"),
      null
    );
  }
  assert.deepEqual(
    nearAddresses(() => ({ Tailscale: [adapter] })),
    []
  );
  assert.equal(
    phoneRoute(from, own, null, null, () => true),
    null
  );
  assert.equal(
    phoneRoute(from, "127.0.0.1", own, null, () => true),
    null
  );
  assert.equal(
    phoneRoute(from, own, own, from, () => true),
    null
  );
});

test("legacy pairing and dictation remain offered and unpaired library clients are refused before reading", async (t) => {
  const { connect, protocols, LIBRARY_ALPN, starts } = await receiver(t);
  assert.deepEqual(protocols, [
    "only-whispers/dictation/1",
    "only-whispers/pair/1",
    "only-whispers/pair-near/1",
    "only-whispers/library/1",
  ]);
  const stranger = connect(frame(hello), LIBRARY_ALPN, "stranger");
  await stranger.connection.closed();
  assert.equal(stranger.connection.closeReason(), "unknown device");
  assert.equal(stranger.accepted(), false);
  assert.equal(stranger.io.offset(), 0);
  const probe = { v: 1, op: "libraryInfo" };
  assert.deepEqual(JSON.parse(await connect(frame(probe)).reply), { library: [1] });
  for (const data of [
    frame({ ...probe, ...header }),
    Buffer.concat([frame(probe), Buffer.alloc(10)]),
    frame({ ...header, origin: "app", id: operation }),
  ])
    assert.equal(JSON.parse(await connect(data).reply).error, "failed");
  assert.equal(starts.length, 0, "the probe never starts speech");
  const old = connect(Buffer.concat([frame(header), Buffer.alloc(3200)]));
  assert.deepEqual(JSON.parse(await old.reply), { text: "example", language: "en" });
  assert.equal(starts[0].origin, "keyboard");
});

test("a successful hello allows a new app take and closes on a rights change", async (t) => {
  const { connect, LIBRARY_ALPN, starts, ends, laptop } = await receiver(t);
  const foreground = connect(frame(hello), LIBRARY_ALPN);
  assert.equal(answer(await foreground.reply).session, "control");
  const app = connect(frame({ ...header, origin: "app", id: operation }));
  const result = JSON.parse(await app.reply);
  assert.equal(result.stored, true);
  assert.equal(result.id, operation);
  assert.deepEqual(starts, [{ ...peer, origin: "app", id: operation }]);
  await nextTurn();
  assert.deepEqual(ends, [false]);
  laptop.setPhones([{ ...peer, generation: "replaced" }]);
  await foreground.connection.closed();
});

// Put a surrogate pair right across the first split. Escaping puts this over the JSON limit.
const longText = "x".repeat(40959) + "🌜漢\n".repeat(112000);
const appHeader = { ...header, origin: "app", id: operation, replyParts: 1 };

async function appTake(t, { text = longText, reason = "history_off", request = appHeader } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "longwire-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const save = t.mock.fn(() =>
    reason ? { stored: false, saveReason: reason } : { stored: true, rowId: 7 }
  );
  const finishSave = t.mock.fn();
  const phone = new PhoneDictation({
    userData,
    isDictating: () => false,
    waitForModel: async () => {},
    transcribe: async () => ({ text: "example" }),
    clean: async () => text,
    save,
    finishSave,
    library: () => ({ session: "control", version: 1 }),
    libraryClose() {},
    firewall: {},
  });
  phone.log = () => {};
  phone.state.enabled = true;
  phone.state.phones = [{ id: peer.peer, pairing: peer.pairing, generation: peer.generation }];
  const done = Promise.withResolvers();
  const { connect, LIBRARY_ALPN, laptop } = await receiver(t, {
    library: (identity, query) => phone.request(identity, query),
    libraryClose: (identity) => phone.endStream(identity.connection),
    startDictation: (identity) => phone.startDictation(identity),
    log: ({ event, audioBytes }) => {
      if (audioBytes !== undefined) done.resolve(event);
    },
  });
  const { connection: control, reply } = connect(frame(hello), LIBRARY_ALPN);
  t.after(() => control.close(0n, Buffer.alloc(0)));
  await reply;
  const { connection, io } = connect(Buffer.concat([frame(request), Buffer.alloc(3200)]));
  io.send.writeAll = async (data) => io.sent.push(data);
  io.send.write = async (data) => {
    io.sent.push(data);
    return data.length;
  };
  io.send.finish = t.mock.fn(async () => {});
  io.send.stopped = async () => {
    connection.close(0n, Buffer.alloc(0));
    return null;
  };
  return { ...io, connection, control, laptop, phone, save, finishSave, done: done.promise };
}

test("the app gets one complete long transcript without history or Home access", async (t) => {
  const take = await appTake(t);
  assert.equal(await take.done, "answered");
  assert.equal(take.sent[0][0], 0, "a long reply starts with a frame");
  assert.ok(take.sent.length > 1);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for (const [n, data] of take.sent.entries()) {
    assert.equal(data.readUInt32BE(), data.length - 4);
    assert.ok(data.length - 4 <= MAX_FRAME);
    const { text: part, ...rest } = JSON.parse(decoder.decode(data.subarray(4)));
    const last = n === take.sent.length - 1;
    assert.deepEqual(rest, {
      id: operation,
      n,
      last,
      ...(last && { stored: false, language: "en", saveReason: "history_off" }),
    });
    assert.ok(part.length > 0 && part.isWellFormed(), "no empty part or split surrogate pair");
    text += part;
  }
  assert.ok(text === longText, "no missing or repeated text");
  assert.equal(take.send.finish.mock.callCount(), 1);
  assert.equal(take.save.mock.callCount(), 1);
  assert.equal(take.finishSave.mock.callCount(), 0);
});

test("short, old app and keyboard replies stay unframed", async (t) => {
  for (const [request, text, error] of [
    [appHeader, "example", undefined],
    [{ ...appHeader, replyParts: undefined }, longText, "too_large"],
    [{ ...appHeader, replyParts: "1" }, longText, "too_large"],
    [{ ...header, replyParts: 1 }, longText, "failed"],
  ]) {
    const take = await appTake(t, { request, text, reason: null });
    await take.done;
    assert.equal(take.sent.length, 1);
    assert.equal(take.sent[0][0], 123);
    const expected = error ? { error } : { text, language: "en" };
    if (request.origin) Object.assign(expected, { id: operation, stored: true });
    assert.ok(take.sent[0].toString() === JSON.stringify(expected), "same unframed reply bytes");
    assert.equal(take.save.mock.callCount(), 1);
  }
});

const single = {
  text: "",
  language: "en",
  id: operation,
  stored: false,
  saveReason: "history_off",
};
single.text = "x".repeat(1_000_000 - Buffer.byteLength(JSON.stringify(single)));

test("a single reply can take six seconds to write and six more to acknowledge", async (t) => {
  const take = await appTake(t, { text: single.text });
  const started = Promise.withResolvers();
  const wait = () => new Promise((resolve) => setTimeout(resolve, 6000));
  take.send.writeAll = take.send.write = async (data) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    started.resolve();
    await wait();
    take.sent.push(data);
    return data.length;
  };
  const acknowledge = take.send.stopped;
  let received = false;
  take.send.stopped = async () => {
    await wait();
    received = take.connection.closeReason() === null;
    return acknowledge();
  };
  await started.promise;
  t.mock.timers.tick(6000);
  await nextTurn();
  t.mock.timers.tick(4000);
  await nextTurn();
  const open = take.connection.closeReason() === null;
  const pending = !received;
  t.mock.timers.tick(2000);
  await nextTurn();
  t.mock.timers.reset();
  assert.ok(open, "the take must still be open at ten seconds");
  assert.ok(pending && received, "the phone receives the reply at twelve seconds");
  assert.equal(await take.done, "answered");
  assert.equal(take.send.finish.mock.callCount(), 1);
  const data = Buffer.concat(take.sent);
  assert.equal(data.length, 1_000_000);
  assert.ok(data.toString() === JSON.stringify(single), "identical unframed bytes");
});

test("revocation during the final write suppresses FIN", async (t) => {
  const take = await appTake(t);
  const write = take.send.write;
  let final = false;
  take.send.write = async (data) => {
    if (answer(data).last) {
      final = true;
      take.laptop.setPhones([{ ...peer, generation: "new" }]);
    }
    return write(data);
  };
  await take.done;
  assert.ok(final);
  assert.equal(take.send.finish.mock.callCount(), 0, "no FIN after revocation");
});

test("a reply fetched before control loss cannot start a write afterwards", async (t) => {
  const take = await appTake(t);
  const start = take.phone.startDictation.bind(take.phone);
  const fetching = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  t.mock.method(take.phone, "startDictation", (context) => {
    const dictation = start(context);
    return {
      ...dictation,
      replyPart: async () => {
        const part = dictation.replyPart();
        fetching.resolve();
        await waiting.promise;
        return part;
      },
    };
  });
  await fetching.promise;
  take.control.close(0n, Buffer.alloc(0));
  await nextTurn();
  const closed = take.connection.closeReason() !== null;
  waiting.resolve();
  await take.done;
  assert.ok(closed, "control loss closes the take even while waiting for main");
  assert.equal(take.sent.length, 0);
  assert.equal(take.send.finish.mock.callCount(), 0);
});

for (const [kind, text] of [
  ["single", single.text],
  ["multipart", longText],
]) {
  test(`loss, Cancel, unpair and lost control stop a partial ${kind} reply without FIN`, async (t) => {
    for (const event of ["revoke", "disconnect", "cancel", "unpair", "control"]) {
      const take = await appTake(t, { reason: null, text });
      let writes = 0;
      take.send.write = async () => {
        writes++;
        if (event === "disconnect") take.connection.close(0n, Buffer.alloc(0));
        if (event === "cancel")
          take.connection.close(1n, Buffer.from("closed by peer: cancelled (code 1)"));
        if (event === "unpair") take.laptop.setPhones([]);
        if (event === "control") take.control.close(0n, Buffer.alloc(0));
        if (event === "revoke") take.laptop.setPhones([{ ...peer, generation: "next" }]);
        return 1;
      };
      assert.equal(await take.done, event === "cancel" ? "cancelled" : "kept", event);
      assert.equal(writes, 1, event);
      assert.equal(take.send.finish.mock.callCount(), 0, "no FIN after " + event);
      assert.equal(take.finishSave.mock.callCount(), 1);
      assert.equal(
        take.finishSave.mock.calls[0].arguments[1],
        event === "cancel" ? "cancel" : "publish"
      );
    }
  });

  test(`the progress timer restarts after each partial write of a ${kind} reply`, async (t) => {
    const take = await appTake(t, { text });
    let writes = 0;
    take.send.write = async (data) => {
      if (!writes) t.mock.timers.enable({ apis: ["setTimeout"] });
      const size = ++writes <= 2 ? 1 : data.length;
      if (size === 1) {
        await nextTurn();
        t.mock.timers.tick(9000);
      }
      take.sent.push(data.subarray(0, size));
      return size;
    };
    const event = await take.done;
    t.mock.timers.reset();
    assert.equal(event, "answered");
    assert.ok(writes > 2);
    assert.equal(take.send.finish.mock.callCount(), 1);
    if (kind === "single")
      assert.ok(Buffer.concat(take.sent).toString() === JSON.stringify(single));
  });

  for (const phase of ["write", "stopped"]) {
    test(`a ${kind} reply times out after ten seconds without progress in ${phase}`, async (t) => {
      const take = await appTake(t, { text });
      const waiting = Promise.withResolvers();
      take.send[phase] = () => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        waiting.resolve();
        return new Promise(() => {});
      };
      await waiting.promise;
      t.mock.timers.tick(9999);
      await nextTurn();
      const open = take.connection.closeReason() === null;
      t.mock.timers.tick(1);
      await nextTurn();
      const closed = take.connection.closeReason() !== null;
      t.mock.timers.reset();
      assert.ok(open && closed, "a real stall must close at ten seconds");
      assert.equal(await take.done, "kept");
      assert.equal(take.send.finish.mock.callCount(), phase === "write" ? 0 : 1);
    });
  }
}
