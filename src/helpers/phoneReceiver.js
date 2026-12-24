// Pairs phones and takes their dictations over iroh. The rules are in CONTRACT.md of the
// only-whispers-mobile repo: what the phone sends, who may connect, and what a log may hold.
// It runs in its own process (phoneReceiverProcess.js).
const { randomBytes } = require("node:crypto");
const { createSocket } = require("node:dgram");

const ALPN = Buffer.from("only-whispers/dictation/1");
const PAIR_ALPN = Buffer.from("only-whispers/pair/1");
const FIND_PORT = 42159;
// The first free one. The firewall rule names all of them.
const PORTS = [42158, 42160, 42161, 42162, 42163, 42164, 42165, 42166, 42167];
const CODE_MS = 5 * 60_000;
const MESSAGE_MS = 10_000;
const MAX_NAME = 60;
const MAX_HEADER = 4096;
// 10 minutes of 16 kHz, 16-bit, mono sound.
const MAX_AUDIO = 10 * 60 * 32000;
// Strangers can connect too, until the app knows their ID.
const MAX_UNKNOWN = 20;

// phones: the IDs of the paired phones. addPhone(id, name) saves a new one and calls setPhones.
// startDictation() gives { write(sound), finish(), end(isCancelled) }. finish() gives the answer for
// the phone. end() comes when the connection is gone.
async function startReceiver({
  secretKey,
  name,
  relay,
  phones,
  addPhone,
  startDictation,
  log,
  ports = PORTS,
  findPort = FIND_PORT,
  now = Date.now,
}) {
  const iroh = require("@number0/iroh");

  function bind(port) {
    const builder = iroh.Endpoint.builder();
    // No servers of the iroh company. Without a relay, nothing outside the local network is used.
    iroh.presetMinimal(builder);
    if (relay) {
      const relays = iroh.RelayMap.empty();
      relays.insert({ url: relay });
      builder.relayMode(iroh.RelayMode.custom(relays));
    }
    builder.secretKey(secretKey);
    builder.alpns([ALPN, PAIR_ALPN]);
    builder.bindAddr(`0.0.0.0:${port}`);
    return builder.bind();
  }

  let endpoint, port;
  for (port of ports) {
    endpoint = await bind(port).catch(() => null);
    if (endpoint) break;
  }
  if (!endpoint)
    throw Object.assign(new Error("All phone ports are busy."), { code: "PORTS_BUSY" });
  const id = endpoint.id().toString();
  const finder = await answerSearches(id, port, findPort).catch(() => {
    log({ event: "search_port_busy" });
    return null;
  });

  // The code in the QR code on the screen. It is only in memory.
  let code = null;
  const isValid = () => code !== null && now() < code.until;
  let paired = new Set(phones);
  // The open connections of paired phones, each with the ID of its phone.
  const open = new Map();
  let unknown = 0;

  // The connection, when its phone may dictate.
  async function admit(incoming) {
    const connection = await (await incoming.accept()).connect();
    // iroh has proved that the phone holds the secret key of this ID.
    const phone = connection.remoteId().toString();
    if (PAIR_ALPN.equals(connection.alpn())) await pair(connection, phone);
    else if (!paired.has(phone)) refuse(connection);
    else {
      open.set(connection, phone);
      connection.closed().finally(() => open.delete(connection));
      return connection;
    }
    return null;
  }

  async function serve(incoming) {
    if (unknown >= MAX_UNKNOWN) return incoming.refuse();
    unknown++;
    const connection = await admit(incoming).finally(() => unknown--);
    if (!connection) return;
    const phone = connection.remoteId().toString();
    // One connection is one dictation.
    connection.setMaxConcurrentBiStreams(1n);
    log({ event: "connected", path: pathOf(connection) });
    const stream = await connection.acceptBi().catch(() => null);
    if (!stream) return;
    // The user can remove the phone while its connection is open.
    if (!paired.has(phone)) return refuse(connection);
    await takeDictation(connection, stream);
  }

  function refuse(connection) {
    log({ event: "refused" });
    connection.close(403n, Buffer.from("unknown device"));
  }

  // Every device can call this. So it reads nothing when no QR code is on the screen.
  async function pair(connection, phone) {
    const { send, message } =
      (isValid() && (await inTime(readPairing(connection)).catch(() => null))) || {};
    if (!isValid() || message?.code !== code.text) {
      log({ event: "pairing_refused" });
      return connection.close(403n, Buffer.from("code not valid"));
    }
    // It works only once.
    code = null;
    await addPhone(phone, cleanName(message.name));
    log({ event: "paired" });
    await send.writeAll(Buffer.from(JSON.stringify({ name: cleanName(name) })));
    await send.finish();
    // The phone closes it when it has the answer.
    await connection.closed();
  }

  async function takeDictation(connection, { send, recv }) {
    const started = performance.now();
    let audioBytes = 0;
    const done = (event) =>
      log({
        event,
        path: pathOf(connection),
        audioBytes,
        ms: Math.round(performance.now() - started),
      });
    let dictation, reply;
    try {
      if (!(await readHeader(recv))) reply = { error: "failed" };
      else dictation = startDictation();
      while (!reply) {
        const part = Buffer.from(await recv.read(65_536));
        if (!part.length) break;
        audioBytes += part.length;
        if (audioBytes > MAX_AUDIO) reply = { error: "too_long" };
        else dictation.write(part);
      }
    } catch {
      // Before Stop, a lost connection is a Cancel too.
      dictation?.end(true);
      done("cancelled");
      // It can also be half a message, and then the phone waits for an answer.
      return deliver(send, { error: "failed" });
    }
    if (reply) dictation?.end(true);
    else {
      // The user tapped Stop, so from here on the text must not get lost with the connection.
      // finish() saves it in the history. Only a Cancel deletes it again.
      connection.closed().then(() => dictation.end(isCancelled(connection)));
      reply = await dictation.finish().catch(() => ({ error: "failed" }));
    }
    const isDelivered = await deliver(send, reply);
    if (isCancelled(connection)) done("cancelled");
    else done(reply.error ? "failed" : isDelivered ? "answered" : "kept");
  }

  // "refused" means that this PC is not on the list of the relay.
  async function logRelay() {
    let state = relay ? "no_connection" : "off";
    for (let tries = 0; relay && state === "no_connection" && tries < 20; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const [status] = endpoint.homeRelayStatus();
      if (status?.isConnected) state = "connected";
      else if (status?.authDeniedReason) state = "refused";
    }
    log({ event: "ready", relay: state });
  }

  const accepting = (async () => {
    for (;;) {
      const incoming = await endpoint.acceptNext();
      if (!incoming) return;
      // No reason in the log: an error message can hold parts of the data.
      serve(incoming).catch(() => log({ event: "failed" }));
    }
  })();

  void logRelay().catch(() => {});

  return {
    id,
    port,
    hasAddress: () => endpoint.addr().directAddresses().length > 0,
    // The text for a new QR code. The last one stops working.
    pairingLink() {
      code = { text: randomBytes(16).toString("hex"), until: now() + CODE_MS };
      const address = new iroh.EndpointAddr(
        endpoint.id(),
        relay || null,
        endpoint.addr().directAddresses()
      );
      const ticket = iroh.EndpointTicket.fromAddr(address).toString();
      return { link: `onlywhispers://pair#${ticket}.${code.text}`, until: code.until };
    },
    stopPairing() {
      code = null;
    },
    // A phone that is not on the new list loses its connections at once.
    setPhones(ids) {
      paired = new Set(ids);
      for (const [connection, phone] of open) if (!paired.has(phone)) refuse(connection);
    },
    async close() {
      finder?.close();
      await endpoint.close();
      await accepting;
    },
  };
}

// True when the phone has the whole answer.
async function deliver(send, reply) {
  try {
    await send.writeAll(Buffer.from(JSON.stringify(reply)));
    await send.finish();
    return (await send.stopped()) === null;
  } catch {
    return false;
  }
}

// Cancel after Stop: the phone closes with this word and code 1. A lost connection has another reason.
const isCancelled = (connection) =>
  connection.closeReason() === "closed by peer: cancelled (code 1)";

async function readMessage(recv) {
  const size = Buffer.from(await recv.readExact(4)).readUInt32BE();
  if (size > MAX_HEADER) return null;
  const bytes = Buffer.from(await recv.readExact(size));
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

async function readPairing(connection) {
  const { send, recv } = await connection.acceptBi();
  return { send, message: await readMessage(recv) };
}

// False when this version cannot use the message.
async function readHeader(recv) {
  const { v, audio, rate, channels } = (await readMessage(recv)) ?? {};
  return v === 1 && audio === "pcm_s16le" && rate === 16000 && channels === 1;
}

function inTime(work) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(reject, MESSAGE_MS, new Error("late"));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// The name comes from another device.
function cleanName(name) {
  const text = String(name ?? "")
    .replace(/\p{C}/gu, "")
    .trim();
  return text.slice(0, MAX_NAME) || "No name";
}

// The phone asks the whole network for the laptop with this ID. Only that laptop answers, with
// its port. The phone does not trust the answer: iroh checks the key of the laptop after it.
async function answerSearches(id, port, findPort) {
  const socket = createSocket("udp4");
  socket.on("message", (message, phone) => {
    if (message.toString() === `only-whispers/find/1 ${id}`) {
      socket.send(`only-whispers/here/1 ${id} ${port}`, phone.port, phone.address, () => {});
    }
  });
  await new Promise((resolve, reject) => {
    socket.once("error", reject).bind(findPort, "0.0.0.0", resolve);
  });
  // A network that goes away must not stop the app.
  socket.on("error", () => {});
  return socket;
}

// "direct" or "relay" with the round trip time. No address, because the log must not hold one.
function pathOf(connection) {
  const path = connection.paths().find((item) => item.isSelected);
  return path ? `${path.isRelay ? "relay" : "direct"} ${Math.round(path.rttMs)}ms` : "none";
}

// The messages of phoneReceiverProcess.js: { name, args }, with an id when an answer must come back.
function runAsProcess() {
  let receiver;
  let lastId = 0;
  const waiting = new Map();
  const tell = (name, ...args) => process.send({ name, args });
  const ask = (name, ...args) =>
    new Promise((resolve, reject) => {
      waiting.set(++lastId, { resolve, reject });
      process.send({ id: lastId, name, args });
    });
  const actions = {
    async start(options) {
      receiver = await startReceiver({
        ...options,
        log: (entry) => tell("log", entry),
        addPhone: (id, name) => ask("addPhone", id, name),
        startDictation: () => {
          const dictation = ++lastId;
          tell("startDictation", dictation);
          return {
            write: (part) => tell("write", dictation, part),
            finish: () => ask("finish", dictation),
            end: (isCancelled) => tell("end", dictation, isCancelled),
          };
        },
      });
      return { id: receiver.id, port: receiver.port };
    },
    async pairingLink() {
      // iroh needs a moment after its start to list the addresses of this PC.
      for (let tries = 0; tries < 20 && !receiver.hasAddress(); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return receiver.pairingLink();
    },
    stopPairing: () => receiver.stopPairing(),
    setPhones: (ids) => receiver.setPhones(ids),
    // The end of the process frees the ports. iroh itself does that only when JavaScript
    // drops its objects, and nobody knows when.
    async close() {
      await receiver?.close();
      process.exit();
    },
  };
  process.on("disconnect", () => process.exit());
  process.on("message", async ({ id, name, args, answer, value, isError }) => {
    if (answer) {
      const { resolve, reject } = waiting.get(answer);
      waiting.delete(answer);
      if (isError) reject(new Error("The app could not do it."));
      else resolve(value);
      return;
    }
    try {
      const result = await actions[name](...args);
      if (id) process.send({ answer: id, value: result });
    } catch (error) {
      if (id) process.send({ answer: id, isError: true, code: error.code });
    }
  });
}

module.exports = { startReceiver, cleanName, ALPN, PAIR_ALPN };

if (require.main === module) runAsProcess();
