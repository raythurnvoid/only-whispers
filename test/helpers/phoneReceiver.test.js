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

// Each test has its own ports: iroh frees a port only when JavaScript drops its objects.
let port = 42300;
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
  t.after(() => Promise.race([laptop.close(), new Promise((done) => setTimeout(done, 3000))]));
  return { laptop, phone, paired, log, dictations, findPort };
}

// from: the address of the phone. to: another port than the one of the laptop.
async function connect(t, laptop, key, alpn = ALPN, { from, to = laptop.port } = {}) {
  const builder = Endpoint.builder();
  presetMinimal(builder);
  builder.secretKey(key.toBytes());
  if (from) builder.bindAddr(`${from}:0`);
  const endpoint = await builder.bind();
  t.after(() => endpoint.close());
  const address = [`127.0.0.1:${to}`];
  return endpoint.connect(new EndpointAddr(EndpointId.fromString(laptop.id), null, address), alpn);
}

function message(content) {
  const body = Buffer.from(typeof content === "string" ? content : JSON.stringify(content));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(body.length);
  return Buffer.concat([size, body]);
}

// Sends a dictation and gives the answer, or fails with the reason of the closed connection.
async function dictate(connection, header = HEADER, seconds = 1) {
  try {
    const { send, recv } = await connection.openBi();
    const sending = (async () => {
      await send.writeAll(message(header));
      for (let i = 0; i < seconds; i++) await send.writeAll(Buffer.alloc(SECOND, 1));
      await send.finish();
    })();
    // The laptop can answer before it has all the sound.
    sending.catch(() => {});
    return JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString("utf8"));
  } catch (error) {
    throw new Error(connection.closeReason() ?? error.message);
  }
}

const EMPTY = Buffer.alloc(0);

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

function find(id, port) {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    const done = (answer) => {
      clearTimeout(timer);
      socket.close();
      resolve(answer);
    };
    const timer = setTimeout(done, 500, null);
    socket.on("message", (answer) => done(answer.toString()));
    socket.send(`only-whispers/find/1 ${id}`, port, "127.0.0.1");
  });
}

async function takePort(t, port) {
  const socket = createSocket("udp4");
  await new Promise((resolve) => socket.bind(port, "0.0.0.0", resolve));
  t.after(() => socket.close());
}

test("a paired phone gets the text, one dictation for each connection", async (t) => {
  const { laptop, phone, dictations, log } = await startLaptop(t);
  let connection;
  for (const seconds of [1, 3]) {
    connection = await connect(t, laptop, phone);
    assert.deepEqual(await dictate(connection, HEADER, seconds), {
      text: "hello test",
      language: "en",
    });
    assert.equal(dictations.at(-1).bytes, seconds * SECOND);
  }
  dictate(connection).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(dictations.length, 2);
  assert.deepEqual(
    log.map((entry) => entry.event),
    ["ready", "connected", "answered", "connected", "answered"]
  );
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
  await waitFor(() => dictations[0]?.bytes === SECOND);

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
    assert.deepEqual(await dictate(await connect(t, laptop, phone), header), { error: "failed" });
  }
  // The end comes in the middle of the header.
  const { send, recv } = await (await connect(t, laptop, phone)).openBi();
  await send.writeAll(message(HEADER).subarray(0, 20));
  await send.finish();
  assert.deepEqual(JSON.parse(Buffer.from(await recv.readToEnd(4096)).toString()), {
    error: "failed",
  });
  assert.equal(dictations.length, 0);
});

test("more than 10 minutes of sound is too long", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const longest = await connect(t, laptop, phone);
  assert.equal((await dictate(longest, HEADER, 600)).text, "hello test");
  const longer = await connect(t, laptop, phone);
  assert.deepEqual(await dictate(longer, HEADER, 601), { error: "too_long" });
  assert.equal(dictations[1].state, "thrown away");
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
    await waitFor(() => dictations[i]?.bytes === SECOND);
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

test("a Cancel right after the answer still throws the dictation away", async (t) => {
  const { laptop, phone, dictations } = await startLaptop(t);
  const connection = await connect(t, laptop, phone);
  await dictate(connection);
  connection.close(1n, Buffer.from("cancelled"));
  await waitFor(() => dictations[0].state === "thrown away");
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
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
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
  // It lets the first packet of each stranger through, and no answer comes back.
  const back = createSocket("udp4");
  t.after(() => back.close());
  for (let i = 0; i < 3; i++) {
    const front = createSocket("udp4");
    await new Promise((resolve) => front.bind(0, "127.0.0.1", resolve));
    t.after(() => front.close());
    const first = new Promise((resolve) =>
      front.once("message", (packet) => back.send(packet, laptop.port, "127.0.0.1", resolve))
    );
    connect(t, laptop, SecretKey.generate(), ALPN, { to: front.address().port }).catch(() => {});
    await first;
  }
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(connect(t, laptop, phone));
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
});

test("only devices in the networks of this PC get an answer", async (t) => {
  const lan = { family: "IPv4", address: "192.0.2.5", cidr: "192.0.2.5/24" };
  const own = { family: "IPv4", address: "127.0.0.1", cidr: "127.0.0.1/8" };
  let networks = { lan: [lan] };
  const { laptop, phone } = await startLaptop(t, { networkInterfaces: () => networks });
  assert.equal(laptop.hasAddress(), false, "the QR code has no other address");
  const silence = new Promise((resolve) => setTimeout(resolve, 700, "silence"));
  const far = connect(t, laptop, phone).then(
    () => "connected",
    () => "refused"
  );
  assert.equal(await Promise.race([far, silence]), "silence");
  // The user can change the network while the feature is on.
  networks = { lan: [lan], own: [own] };
  assert.equal((await dictate(await connect(t, laptop, phone))).text, "hello test");
});

test("a phone has at most two dictations at once", async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  const { laptop, phone, dictations } = await startLaptop(t, { answer: () => promise });
  const start = async () => dictate(await connect(t, laptop, phone));
  const first = [start(), start()];
  await waitFor(() => dictations.filter((item) => item.state === "finished").length === 2);
  assert.deepEqual(await start(), { error: "busy" });
  assert.equal(dictations.length, 2);
  resolve({ text: "hello test" });
  await Promise.all(first);
  assert.equal((await start()).text, "hello test");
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
  assert.equal(await find(idOf(SecretKey.generate()), findPort), null);
});

test("a search that nobody can answer does not stop the app", async (t) => {
  let socket;
  t.mock.method(dgram, "createSocket", (...args) => (socket = createSocket(...args)));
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
  const text = JSON.stringify(log);
  for (const event of ["answered", "paired", "refused", "pairing_refused"]) {
    assert.match(text, new RegExp(`"${event}"`));
  }
  assert.doesNotMatch(text, /hello|Pixel|My laptop|127\.0\.0\.1|https|[0-9a-f]{16}/);
});
