const test = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { createSocket } = dgram;
const { randomBytes } = require("node:crypto");
const {
  Endpoint,
  EndpointAddr,
  EndpointId,
  EndpointTicket,
  SecretKey,
  presetMinimal,
} = require("@number0/iroh");
const { ALPN, PAIR_ALPN, cleanName, startReceiver } = require("../../src/helpers/phoneReceiver");
const firstPacket = require("./harness/quicPacket");

// Each test has its own ports: iroh frees a port only when JavaScript drops its objects.
// Below 32768: Linux gives the higher ones to any socket.
let port = 22300;
const HEADER = { v: 1, audio: "pcm_s16le", rate: 16000, channels: 1, language: "auto" };
const SECOND = 32000;

const idOf = (key) => key.public().toString();
const waitFor = async (check) => {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
};

// The laptop of a test, with one paired phone.
async function startLaptop(t, { start = startReceiver, ...options } = {}) {
  const phone = SecretKey.generate();
  const paired = new Map([[idOf(phone), "Pixel"]]);
  const findPort = port++;
  const log = [];
  const dictations = [];
  const laptop = await start({
    secretKey: randomBytes(32),
    name: "My laptop",
    phones: [idOf(phone)],
    addPhone: async (id, name) => {
      paired.set(id, name);
      laptop.setPhones([...paired.keys()]);
    },
    startDictation: () => {
      const dictation = { bytes: 0, state: "open" };
      dictations.push(dictation);
      return {
        write: (part) => (dictation.bytes += part.length),
        finish: async () => {
          dictation.state = "finished";
          return options.answer
            ? options.answer(dictation)
            : { text: "hello test", language: "en" };
        },
        end: (isCancelled) => (dictation.state = isCancelled ? "thrown away" : "kept"),
      };
    },
    log: (entry) => log.push(entry),
    ports: [port++],
    findPort,
    ...options,
  });
  // iroh waits long for a half-open connection. The app also gives it only 3 s.
  // The test can have closed it already.
  const close = () => laptop.close().catch(() => {});
  t.after(() => Promise.race([close(), new Promise((done) => setTimeout(done, 3000))]));
  return { laptop, phone, paired, log, dictations, findPort };
}

// from: the address of the phone. to: another port than the one of the laptop.
async function connect(t, laptop, key, alpn = ALPN, { from, to = laptop.port } = {}) {
  const builder = Endpoint.builder();
  presetMinimal(builder);
  builder.secretKey(key.toBytes());
  if (from) builder.bindAddr(`${from}:0`);
  const endpoint = await builder.bind();
  // It waits long for a laptop that does not answer.
  t.after(() => Promise.race([endpoint.close(), new Promise((done) => setTimeout(done, 1000))]));
  const address = [`127.0.0.1:${to}`];
  return endpoint.connect(new EndpointAddr(EndpointId.fromString(laptop.id), null, address), alpn);
}

function message(content) {
  const body = Buffer.from(typeof content === "string" ? content : JSON.stringify(content));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

const EMPTY = Buffer.alloc(0);
const DONE = [0n, EMPTY];
const CANCEL = [1n, Buffer.from("cancelled")];

// Sends a dictation and gives the answer, or fails with the reason of the closed connection.
// Like the phone, it reads the answer only after Stop, and then closes the connection.
async function dictate(connection, { header = HEADER, seconds = 1, end = DONE } = {}) {
  try {
    const { send, recv } = await connection.openBi();
    await send.writeAll(message(header));
    for (let i = 0; i < seconds; i++) await send.writeAll(Buffer.alloc(SECOND, 1));
    await send.finish();
    const answer = JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString("utf8"));
    if (end) connection.close(...end);
    return answer;
  } catch (error) {
    throw new Error(connection.closeReason() ?? error.message);
  }
}
// iroh takes about 39 s of sound that the laptop does not read.
const LONG = 60;

async function pair(t, laptop, content, key = SecretKey.generate()) {
  const connection = await connect(t, laptop, key, PAIR_ALPN);
  try {
    const { send, recv } = await connection.openBi();
    await send.writeAll(message(content));
    await send.finish();
    return JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString("utf8"));
  } catch (error) {
    throw new Error(connection.closeReason() ?? error.message);
  }
}
const newCode = (laptop) => laptop.pairingLink().link.split(".").at(-1);
const REFUSED = /code not valid/;

// Asks again until there is an answer. A slow PC can need long for it. isSilent: there is none.
function find(id, port, { from = "127.0.0.1", isSilent = false } = {}) {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const done = (answer) => {
      clearInterval(timer);
      socket.close();
      resolve(answer);
    };
    const ask = () => socket.send(`only-whispers/find/1 ${id}`, port, "127.0.0.1");
    const timer = setInterval(() => (isSilent ? done(null) : ask()), 500);
    socket.once("message", (answer) => done(answer.toString()));
    socket.bind(0, from, ask);
  });
}

async function takePort(t, port) {
  const socket = createSocket("udp4");
  await new Promise((resolve) => socket.bind(port, "0.0.0.0", resolve));
  t.after(() => socket.close());
}

test("a paired phone gets the text, one dictation for each connection", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  let took;
  for (const seconds of [1, 3]) {
    const connection = await connect(t, laptop, phone);
    const started = performance.now();
    assert.deepEqual(await dictate(connection, { seconds, end: null }), {
      text: "hello test",
      language: "en",
    });
    took = performance.now() - started;
    assert.equal(dictations.at(-1).bytes, seconds * SECOND);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await assert.rejects(dictate(connection), /one stream/);
    await waitFor(() => log.at(-1).event === "answered");
  }
  assert.equal(dictations.length, 2);
  assert.deepEqual(
    log.map((entry) => entry.event),
    ["ready", "connected", "answered", "connected", "answered"]
  );
  assert.match(log.at(-1).path, /^direct \d+ms$/);
  assert.equal(log.at(-1).audioBytes, 3 * SECOND);
  assert.ok(log.at(-1).ms < took + 500, "without the wait for the phone");
});

test("an unknown phone is refused before anything is read", async (t) => {
  const { laptop, dictations, log } = await startLaptop(t);
  const connection = await connect(t, laptop, SecretKey.generate());
  await assert.rejects(dictate(connection), /unknown device/);
  assert.equal(dictations.length, 0);
  assert.equal(log.at(-1).event, "refused");
});

test("a removed phone loses its open connection at once", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const connection = await connect(t, laptop, phone);
  const { send } = await connection.openBi();
  await send.writeAll(Buffer.concat([message(HEADER), Buffer.alloc(SECOND)]));
  await waitFor(() => dictations[0]?.bytes > 0);

  laptop.setPhones([]);
  assert.match(await connection.closed(), /unknown device/);
  await waitFor(() => dictations[0].state === "thrown away");
});

test("removing one phone keeps the other one connected", async (t) => {
  const { laptop, phone } = await startLaptop(t);
  const other = SecretKey.generate();
  laptop.setPhones([idOf(phone), idOf(other)]);
  const [connection, removed] = await Promise.all(
    [phone, other].map((key) => connect(t, laptop, key))
  );
  laptop.setPhones([idOf(phone)]);
  assert.match(await removed.closed(), /unknown device/);
  assert.equal((await dictate(connection)).text, "hello test");
});

test("a message that the laptop cannot use gets an answer", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const bad = [
    "x".repeat(5000),
    "no json",
    "null",
    "{}",
    { ...HEADER, v: 2 },
    { ...HEADER, audio: "mp3" },
    { ...HEADER, rate: 44100 },
    { ...HEADER, channels: 2 },
  ];
  for (const header of bad) {
    const connection = await connect(t, laptop, phone);
    assert.deepEqual(await dictate(connection, { header }), { error: "failed" });
  }
  const long = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(long, { header: "no json", seconds: LONG }), { error: "failed" });
  // The end comes in the middle of the header.
  const { send, recv } = await (await connect(t, laptop, phone)).openBi();
  await send.writeAll(message(HEADER).subarray(0, 20));
  await send.finish();
  assert.deepEqual(JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString()), {
    error: "failed",
  });
  assert.equal(dictations.length, 0);
});

test("very small parts of sound reach the app together", async (t) => {
  let parts = 0;
  let bytes = 0;
  const startDictation = () => ({
    write(part) {
      parts++;
      bytes += part.length;
    },
    finish: async () => ({ text: "hello test" }),
    end() {},
  });
  const { laptop, phone } = await startLaptop(t, { startDictation });
  const connection = await connect(t, laptop, phone);
  const { send, recv } = await connection.openBi();
  await send.writeAll(message(HEADER));
  for (let i = 0; i < 330; i++) {
    await send.writeAll(Buffer.alloc(10, 1));
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await send.finish();
  await recv.readToEnd(4096);
  connection.close(...DONE);
  assert.deepEqual([parts, bytes], [2, 3300]);
});

test("more than 10 minutes of sound is too long", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const longest = await connect(t, laptop, phone);
  assert.equal((await dictate(longest, { seconds: 600 })).text, "hello test");
  const longer = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(longer, { seconds: 600 + LONG }), { error: "too_long" });
  assert.equal(dictations[1].state, "thrown away");
  assert.ok(dictations[1].bytes <= 600 * SECOND, "the rest is not kept");
});

test("an error while the text is written gives an answer", async (t) => {
  const { laptop, phone } = await startLaptop(t, {
    answer: async () => {
      throw new Error("no model");
    },
  });
  const connection = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(connection), { error: "failed" });
});

test("the log has an own name for a dictation without words", async (t) => {
  let error;
  const { laptop, phone, log } = await startLaptop(t, { answer: async () => ({ error }) });
  for (error of ["no_speech", "failed", "busy"]) {
    assert.deepEqual(await dictate(await connect(t, laptop, phone)), { error });
    await waitFor(() => log.at(-1).event !== "connected");
  }
  assert.deepEqual(
    log.map((entry) => entry.event),
    ["ready", "connected", "no_speech", "connected", "failed", "connected", "failed"]
  );
});

test("before Stop, a Cancel and a lost connection throw the dictation away", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  const stops = [
    (connection, send) => send.reset(0n),
    (connection) => connection.close(1n, Buffer.from("cancelled")),
    (connection) => connection.close(0n, EMPTY),
  ];
  for (const [i, stop] of stops.entries()) {
    const connection = await connect(t, laptop, phone);
    const { send } = await connection.openBi();
    await send.writeAll(Buffer.concat([message(HEADER), Buffer.alloc(SECOND)]));
    await waitFor(() => dictations[i]?.bytes > 0);
    await stop(connection, send);
    await waitFor(() => dictations[i].state === "thrown away");
    assert.equal(log.at(-1).event, "cancelled");
  }
});

test("after Stop, only a Cancel throws the dictation away", async (t) => {
  let write;
  const { laptop, phone, dictations, log } = await startLaptop(t, {
    answer: () => new Promise((resolve) => (write = resolve)),
  });
  const ends = [
    [1n, "cancelled", "thrown away", "cancelled"],
    [0n, "", "kept", "kept"],
    [1n, "", "kept", "kept"],
    [2n, "cancelled", "kept", "kept"],
  ];
  for (const [i, [code, reason, state, event]] of ends.entries()) {
    const connection = await connect(t, laptop, phone);
    dictate(connection).catch(() => {});
    await waitFor(() => dictations[i]?.state === "finished");
    connection.close(code, Buffer.from(reason));
    await waitFor(() => dictations[i].state !== "finished");
    assert.equal(dictations[i].state, state);
    write({ text: "hello test", language: "en" });
    await waitFor(() => log.at(-1).event !== "connected");
    assert.equal(log.at(-1).event, event);
  }
});

test("a Cancel right after the answer still throws the dictation away, every time", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  for (let i = 0; i < 20; i++) {
    await dictate(await connect(t, laptop, phone), { end: CANCEL });
    await waitFor(() => log.at(-1).event !== "connected");
    assert.equal(log.at(-1).event, "cancelled");
    assert.equal(dictations[i].state, "thrown away");
  }
});

test("a phone that does not close after the answer is closed by the laptop", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  const connection = await connect(t, laptop, phone);
  await dictate(connection, { end: null });
  await connection.closed();
  await waitFor(() => log.at(-1).event === "answered" && dictations[0].state !== "finished");
  assert.equal(dictations[0].state, "kept");
});

test("when the app closes, the last answer still goes out", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { laptop, phone, dictations } = await startLaptop(t, { answer: () => promise });
  const answer = dictate(await connect(t, laptop, phone));
  await waitFor(() => dictations[0]?.state === "finished");
  resolve({ text: "hello test" });
  await laptop.close();
  assert.equal((await answer).text, "hello test");
});

// Strangers that connect for a pairing and then say nothing.
async function holdConnections(t, laptop, count, from) {
  const strangers = await Promise.allSettled(
    Array.from({ length: count }, () =>
      connect(t, laptop, SecretKey.generate(), PAIR_ALPN, { from })
    )
  );
  return strangers.filter((item) => item.status === "fulfilled").map((item) => item.value);
}

test("one device cannot hold many connections, and a paired phone gets in after it", async (t) => {
  const { laptop, phone } = await startLaptop(t);
  // A valid code, so each of them may send a message, but none comes.
  laptop.pairingLink();
  const held = await holdConnections(t, laptop, 10);
  assert.equal(held.length, 3);
  for (const connection of held) connection.close(0n, EMPTY);
  // The laptop sees each end a moment later. Without an end they lose their place only after 10 s.
  const closed = performance.now();
  let connection = null;
  while (!connection) connection = await connect(t, laptop, phone).catch(() => null);
  assert.ok(performance.now() - closed < 8000);
  assert.equal((await dictate(connection)).text, "hello test");
});

// macOS has only 127.0.0.1.
const oneAddress = { skip: process.platform === "darwin" };
test(
  "one strange device does not lock out the others, and many have a limit",
  oneAddress,
  async (t) => {
    const { laptop, phone } = await startLaptop(t);
    laptop.pairingLink();
    // A connection closes when nothing holds it any more.
    const held = await holdConnections(t, laptop, 5, "127.0.0.2");
    assert.equal(held.length, 3);
    assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");

    const more = [3, 4, 5, 6, 7, 8, 9].map((i) => holdConnections(t, laptop, 3, `127.0.0.${i}`));
    assert.equal((await Promise.all(more)).flat().length + held.length, 20);
  }
);

test("a device that stops in the middle of the connect gives its place back", async (t) => {
  const { laptop, phone } = await startLaptop(t);
  // From the second one on, the laptop first asks for a proof of the address (a Retry packet). Each
  // stranger gets only that.
  const isRetry = (packet) => (packet[0] & 0xf0) === 0xf0;
  for (let i = 0; i < 3; i++) {
    const [front, back] = [createSocket("udp4"), createSocket("udp4")];
    t.after(() => [front, back].forEach((socket) => socket.close()));
    await new Promise((resolve) => front.bind(0, "127.0.0.1", resolve));
    let stranger;
    front.on("message", (packet, from) => {
      stranger = from;
      back.send(packet, laptop.port, "127.0.0.1");
    });
    const accepted = new Promise((resolve) => {
      back.on("message", (answer) => {
        if (isRetry(answer)) front.send(answer, stranger.port, stranger.address);
        else resolve();
      });
    });
    connect(t, laptop, SecretKey.generate(), ALPN, { to: front.address().port }).catch(() => {});
    await accepted;
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(connect(t, laptop, phone));
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
});

test("a phone in two networks at once connects", async (t) => {
  const { laptop, phone } = await startLaptop(t);
  // iroh sends the first packets on both ways, so the laptop sees two senders. Here the other way is
  // the faster one from the second packet on.
  const front = createSocket("udp4");
  const ways = [createSocket("udp4"), createSocket("udp4")];
  t.after(() => [front, ...ways].forEach((socket) => socket.close()));
  await new Promise((resolve) => front.bind(0, "127.0.0.1", resolve));
  front.on("message", (packet, from) => {
    for (const way of ways) {
      way.send(packet, laptop.port, "127.0.0.1");
      way.removeAllListeners("message");
      way.on("message", (answer) => front.send(answer, from.port, from.address));
    }
    if (isFirst) ways.reverse();
    isFirst = false;
  });
  let isFirst = true;
  const connection = await connect(t, laptop, phone, ALPN, { to: front.address().port });
  assert.equal((await dictate(connection)).text, "hello test");
});

test("false senders do not take all places, and a lot of packets no time", async (t) => {
  const started = performance.now();
  let reads = 0;
  const networkInterfaces = () => {
    reads++;
    return { own: [{ family: "IPv4", address: "127.0.0.1", cidr: "127.0.0.1/8" }] };
  };
  const { laptop, phone, findPort } = await startLaptop(t, { networkInterfaces });
  // macOS has only 127.0.0.1. The phone has it too.
  for (let i = 1; i <= (process.platform === "darwin" ? 1 : 30); i++) {
    const socket = createSocket("udp4");
    t.after(() => socket.close());
    await new Promise((resolve) => socket.bind(0, `127.0.0.${i}`, resolve));
    for (let j = 0; j < 10; j++) {
      socket.send("x", findPort, "127.0.0.1");
      if (j < 5) socket.send(firstPacket(), laptop.port, "127.0.0.1");
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  const connection = await connect(t, laptop, phone);
  // Packet checks share the network list for one second.
  const seconds = (performance.now() - started) / 1000;
  assert.ok(reads <= 1 + seconds, `the networks were read ${reads} times in ${seconds} s`);
  // Windows checks the Tailscale address separately for the paired reply.
  const packetReads = reads;
  assert.equal((await dictate(connection)).text, "hello test");
  assert.equal(reads - packetReads, process.platform === "win32" ? 1 : 0);
});

test("a packet that is no search for this PC does not ask for its networks", async (t) => {
  let reads = 0;
  const networkInterfaces = () => {
    reads++;
    return { own: [{ family: "IPv4", address: "127.0.0.1", cidr: "127.0.0.1/8" }] };
  };
  const { laptop, findPort } = await startLaptop(t, { networkInterfaces });
  const socket = createSocket("udp4");
  t.after(() => socket.close());
  const other = idOf(SecretKey.generate());
  // Without a QR code nobody can search for a new PC.
  for (const text of ["x", `only-whispers/find/1 ${other}`, "only-whispers/find-new/1"]) {
    socket.send(text, findPort, "127.0.0.1");
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(reads, 0);
  assert.ok(await find(laptop.id, findPort));
  assert.ok(reads, "a real search does");
});

test("only devices in the networks of this PC get an answer", async (t) => {
  const lan = { family: "IPv4", address: "192.0.2.5", cidr: "192.0.2.5/24" };
  const own = { family: "IPv4", address: "127.0.0.1", cidr: "127.0.0.1/8" };
  let networks = { lan: [lan] };
  const { laptop, phone, findPort } = await startLaptop(t, { networkInterfaces: () => networks });
  const found = await find(laptop.id, findPort, { isSilent: true });
  assert.equal(found, null, "a search from another network");
  const silence = new Promise((resolve) => setTimeout(resolve, 700, "silence"));
  const far = connect(t, laptop, phone).then(
    () => "connected",
    () => "refused"
  );
  assert.equal(await Promise.race([far, silence]), "silence");
  // The user can change the network while the feature is on.
  networks = { lan: [lan], own: [own] };
  // The laptop reads them once a second.
  assert.ok(await find(laptop.id, findPort));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
});

test(
  "a phone can use each network of this PC, also after another one is gone, but no VPN",
  oneAddress,
  async (t) => {
    const { Wifi, Cable, NordLynx, TAP } = {
      Wifi: ["127.0.1.1", "a0:b1:c2:d3:e4:f5"],
      Cable: ["127.0.2.1", "02:11:22:33:44:55"],
      // Strangers are in a VPN. Its adapter has no MAC address, or one of the TAP driver.
      NordLynx: ["127.0.3.1", "00:00:00:00:00:00"],
      TAP: ["127.0.4.1", "00:FF:11:22:33:44"],
    };
    const list = (...adapters) =>
      adapters.map(([address, mac]) => [
        { family: "IPv4", address, cidr: `${address}/24`, mac, internal: false },
      ]);
    let networks = list(Wifi, Cable, NordLynx, TAP);
    const { laptop, phone, findPort } = await startLaptop(t, { networkInterfaces: () => networks });
    const addressesInCode = () => {
      const [ticket] = laptop.pairingLink().link.split("#")[1].split(".");
      return EndpointTicket.fromString(ticket).endpointAddr().directAddresses().sort();
    };
    assert.deepEqual(
      addressesInCode(),
      ["127.0.1.1", "127.0.2.1"].map((address) => `${address}:${laptop.port}`)
    );
    // The phone is .9 in each network. All of them are on this PC, so 127.0.0.1 is the laptop in each.
    const at = (n) => ({ from: `127.0.${n}.9` });
    const works = async (n) => {
      assert.ok(await find(laptop.id, findPort, at(n)), `search in ${n}`);
      const connection = await connect(t, laptop, phone, ALPN, at(n));
      assert.equal((await dictate(connection)).text, "hello test");
    };
    const isSilent = async (n) => {
      const found = await find(laptop.id, findPort, { ...at(n), isSilent: true });
      assert.equal(found, null, `search in ${n}`);
      const silence = new Promise((resolve) => setTimeout(resolve, 700, "silence"));
      const answer = connect(t, laptop, phone, ALPN, at(n)).then(
        () => "connected",
        () => "refused"
      );
      assert.equal(await Promise.race([answer, silence]), "silence", `connect in ${n}`);
    };
    await works(1);
    await works(2);
    await isSilent(3);
    await isSilent(4);

    // The cable is out. The same phone goes on in the Wi-Fi, and then the other way round.
    for (const [left, now, gone] of [
      [Wifi, 1, 2],
      [Cable, 2, 1],
    ]) {
      networks = list(left);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await works(now);
      await isSilent(gone);
      assert.deepEqual(addressesInCode(), [`${left[0]}:${laptop.port}`]);
    }
  }
);

test("a phone has at most two dictations at once", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { laptop, phone, dictations } = await startLaptop(t, { answer: () => promise });
  const start = async () => dictate(await connect(t, laptop, phone));
  const first = [start(), start()];
  await waitFor(() => dictations.filter((item) => item.state === "finished").length === 2);
  const third = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(third, { seconds: LONG }), { error: "busy" });
  assert.equal(dictations.length, 2);
  resolve({ text: "hello test" });
  await Promise.all(first);
  assert.equal((await start()).text, "hello test");
});

test("a paired phone cannot hold many connections or open a second stream", async (t) => {
  const { laptop, phone, log } = await startLaptop(t);
  const held = [];
  for (let i = 0; i < 10; i++) held.push(await connect(t, laptop, phone));
  // The laptop counts a connection a moment after the phone has it.
  await waitFor(() => log.filter(({ event }) => event === "connected").length === 10);
  const more = await connect(t, laptop, phone);
  await more.closed();
  assert.match(more.closeReason(), /too many/);
  for (const connection of held) connection.close(...DONE);

  for (const second of ["openUni", "openBi"]) {
    let reason;
    do {
      const connection = await connect(t, laptop, phone);
      for (const open of ["openBi", second]) {
        const stream = await connection[open]().catch(() => null);
        held.push(stream);
        await (stream?.send ?? stream)?.writeAll(message(HEADER)).catch(() => {});
      }
      await connection.closed();
      reason = connection.closeReason();
      // The laptop sees the end of the first ones a moment later.
    } while (/too many/.test(reason));
    assert.match(reason, /one stream/);
  }
});

test("strangers cannot fill the log", async (t) => {
  let clock = 0;
  const { laptop, log } = await startLaptop(t, { now: () => clock });
  const refused = () => log.filter((entry) => entry.event === "refused").length;
  const knock = async () => (await connect(t, laptop, SecretKey.generate())).closed();
  for (let i = 0; i < 3; i++) await knock();
  assert.equal(refused(), 1);
  clock += 60_000;
  await knock();
  assert.equal(refused(), 2);
});

test("a new phone pairs with the QR code and can then dictate", async (t) => {
  const { laptop, paired } = await startLaptop(t);
  const key = SecretKey.generate();
  const { link } = laptop.pairingLink();
  const [, ticket, code] = link.match(/^onlywhispers:\/\/pair#([a-z0-9]+)\.([0-9a-f]{32})$/);
  assert.equal(EndpointTicket.fromString(ticket).endpointAddr().id().toString(), laptop.id);
  assert.deepEqual(await pair(t, laptop, { code, name: "Pixel <b>8</b>\n" }, key), {
    name: "My laptop",
  });
  assert.equal(paired.get(idOf(key)), "Pixel <b>8</b>");
  assert.equal((await dictate(await connect(t, laptop, key))).text, "hello test");
});

test("a used, old, replaced or closed code is refused", async (t) => {
  let clock = 0;
  const { laptop, paired } = await startLaptop(t, { now: () => clock });
  const used = { code: newCode(laptop), name: "Pixel" };
  await pair(t, laptop, used);
  assert.equal(paired.size, 2);
  await assert.rejects(pair(t, laptop, used), REFUSED);

  const old = { code: newCode(laptop), name: "Pixel" };
  clock += 5 * 60_000;
  await assert.rejects(pair(t, laptop, old), REFUSED);

  const replaced = { code: newCode(laptop), name: "Pixel" };
  const last = { code: newCode(laptop), name: "Pixel" };
  await assert.rejects(pair(t, laptop, replaced), REFUSED);
  laptop.stopPairing();
  await assert.rejects(pair(t, laptop, last), REFUSED);
  assert.equal(paired.size, 2);
});

test("a wrong code saves no phone and does not use up the right one", async (t) => {
  const { laptop, paired } = await startLaptop(t);
  const code = newCode(laptop);
  for (const wrong of [{ code: "0".repeat(32) }, "{}", "null", "no json", "x".repeat(5000)]) {
    await assert.rejects(pair(t, laptop, wrong), REFUSED);
  }
  assert.equal(paired.size, 1);
  await pair(t, laptop, { code, name: "Pixel" });
  assert.equal(paired.size, 2);
});

test("of three phones with the same code, only one is paired", async (t) => {
  const { laptop, paired } = await startLaptop(t);
  const content = { code: newCode(laptop), name: "Pixel" };
  const results = await Promise.allSettled([1, 2, 3].map(() => pair(t, laptop, content)));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(paired.size, 2);
});

test("a phone that cannot be saved does not wait", async (t) => {
  const { laptop } = await startLaptop(t, {
    addPhone: async () => {
      throw new Error("disk full");
    },
  });
  await assert.rejects(pair(t, laptop, { code: newCode(laptop), name: "Pixel" }), /failed/);
});

test("a name from another device is cut and cleaned", () => {
  assert.equal(cleanName("a\u0000\u202eb".padEnd(100, "c")).length, 60);
  assert.equal(cleanName("a\u0000\u202eb"), "ab");
  assert.equal(cleanName(undefined), "No name");
});

test("only a search for its own ID gets an answer, with the real port", async (t) => {
  const [busy, free] = [port++, port++];
  await takePort(t, busy);
  const { laptop, findPort } = await startLaptop(t, { ports: [busy, free] });
  assert.equal(await find(laptop.id, findPort), `only-whispers/here/1 ${laptop.id} ${free}`);
  assert.equal(await find(idOf(SecretKey.generate()), findPort, { isSilent: true }), null);
});

test("a search that nobody can answer does not stop the app", async (t) => {
  let socket;
  t.mock.method(dgram, "createSocket", (...args) => {
    const made = createSocket(...args);
    socket ??= made;
    return made;
  });
  const file = require.resolve("../../src/helpers/phoneReceiver");
  const loaded = require.cache[file];
  delete require.cache[file];
  t.after(() => (require.cache[file] = loaded));
  const { startReceiver: start } = require(file);
  const { laptop, findPort } = await startLaptop(t, { start });
  const search = Buffer.from(`only-whispers/find/1 ${laptop.id}`);
  socket.emit("message", search, { address: "127.0.0.1", port: 0 });
  assert.equal(await find(laptop.id, findPort), `only-whispers/here/1 ${laptop.id} ${laptop.port}`);
});

test("when iroh lost its port, it asks for a new process, but not while somebody uses it", async (t) => {
  // A port that is lost gives no answer, so here the question goes nowhere.
  let isLost = false;
  let isFull = false;
  let questions = 0;
  t.mock.method(dgram, "createSocket", (...args) => {
    const socket = createSocket(...args);
    const { send } = socket;
    socket.send = (...content) => {
      questions++;
      if (isFull) setImmediate(() => socket.emit("error", new Error("no free port")));
      else if (!isLost) send.apply(socket, content);
    };
    return socket;
  });
  const file = require.resolve("../../src/helpers/phoneReceiver");
  const loaded = require.cache[file];
  delete require.cache[file];
  t.after(() => (require.cache[file] = loaded));
  const { startReceiver: start } = require(file);
  let isDeaf = false;
  const portCheck = { everyMs: 10, answerMs: 200 };
  let isSaving = false;
  const { promise: saved, resolve: save } = Promise.withResolvers();
  const addPhone = () => ((isSaving = true), saved);
  const options = { start, portCheck, addPhone, onDeaf: () => (isDeaf = true) };
  // Three questions are one check.
  const waitForChecks = async () => {
    const before = questions;
    await waitFor(() => isDeaf || questions > before + 6);
  };

  // It never answers: the check itself does not work, for example because of another program.
  isLost = true;
  const never = await startLaptop(t, options);
  await waitForChecks();
  assert.equal(isDeaf, false);
  await never.laptop.close();

  isLost = false;
  const { laptop, phone, log } = await startLaptop(t, options);
  await waitForChecks();
  assert.equal(isDeaf, false);
  isFull = true;
  await waitForChecks();
  assert.equal(isDeaf, false, "the PC has no free port for the question");
  isFull = false;
  const connection = await connect(t, laptop, phone);
  await waitFor(() => log.at(-1)?.event === "connected");
  isLost = true;
  await waitForChecks();
  assert.equal(isDeaf, false, "a phone is connected");

  const code = newCode(laptop);
  connection.close(...DONE);
  await connection.closed();
  await waitForChecks();
  assert.equal(isDeaf, false, "a QR code is on the screen");

  const pairing = await connect(t, laptop, SecretKey.generate(), PAIR_ALPN);
  const { send, recv } = await pairing.openBi();
  await send.writeAll(message({ code, name: "Pixel" }));
  await send.finish();
  await waitFor(() => isSaving);
  await waitForChecks();
  assert.equal(isDeaf, false, "a phone pairs");
  save();
  await recv.readToEnd(4096);
  pairing.close(...DONE);
  await waitFor(() => isDeaf);
  assert.equal(log.at(-1).event, "deaf");
});

test("it works without the search port, and says when all other ports are busy", async (t) => {
  const busy = port++;
  await takePort(t, busy);
  const { laptop, phone, log } = await startLaptop(t, { findPort: busy });
  assert.ok(log.some((entry) => entry.event === "search_port_busy"));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
  await assert.rejects(startLaptop(t, { ports: [busy, laptop.port] }), { code: "PORTS_BUSY" });
});

test("the log has no text, name, key, ID or address, also not of the relay", async (t) => {
  // Nothing answers there.
  const relay = "https://127.0.0.1:9";
  const { laptop, phone, log } = await startLaptop(t, { relay });
  await dictate(await connect(t, laptop, phone));
  await pair(t, laptop, { code: newCode(laptop), name: "Pixel" });
  await assert.rejects(dictate(await connect(t, laptop, SecretKey.generate())));
  await assert.rejects(pair(t, laptop, { code: "wrong" }), REFUSED);
  await waitFor(() => log.some((entry) => entry.event === "answered"));
  const text = JSON.stringify(log);
  for (const event of ["answered", "paired", "refused", "pairing_refused"]) {
    assert.match(text, new RegExp(`"${event}"`));
  }
  assert.doesNotMatch(text, /hello|Pixel|My laptop|127\.0\.0\.1|https|[0-9a-f]{16}/);
});
