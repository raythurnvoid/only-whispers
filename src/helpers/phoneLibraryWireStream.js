// One control stream and one optional player or uploader per paired phone.
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { MAX_FRAME, parseMessage, validHeader, replyFor, writes } = require("./phoneLibraryWire");

const MiB = 1024 * 1024;
const FRAME_MS = 5000;
const IDLE_MS = 30_000;
const REPLY_MS = 10_000;

function inTime(work, ms) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(reject, ms, new Error("late"));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function readFrame(recv, idle) {
  // Only the wait for the first byte can be longer than a frame deadline.
  if (idle) {
    // Pausing Play is allowed while the control stream stays open.
    const first =
      idle === Infinity ? await recv.readExact(1) : await inTime(recv.readExact(1), idle);
    return inTime(readBody(recv, first[0]), FRAME_MS);
  }
  return inTime(readBody(recv), FRAME_MS);
}

async function readBody(recv, first) {
  const size =
    first === undefined
      ? Buffer.from(await recv.readExact(4)).readUInt32BE()
      : first * 2 ** 24 + Buffer.from(await recv.readExact(3)).readUIntBE(0, 3);
  if (!size || size > MAX_FRAME) throw new Error("invalid");
  return { request: parseMessage(await recv.readExact(size)), size };
}

async function readBlock(recv, length) {
  const bytes = Buffer.alloc(length);
  const until = performance.now() + 30_000;
  let offset = 0;
  while (offset < length) {
    const left = until - performance.now();
    if (left <= 0) throw new Error("late");
    const part = await inTime(recv.read(length - offset), Math.min(left, 10_000));
    if (!part.length) throw new Error("short");
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

async function writeBlock(send, frame, live) {
  const until = performance.now() + 30_000;
  let offset = 0;
  while (offset < frame.length && live()) {
    const left = until - performance.now();
    if (left <= 0) throw new Error("late");
    const sent = await inTime(send.write(frame.subarray(offset)), Math.min(left, REPLY_MS));
    if (!sent) throw new Error("short");
    offset += sent;
  }
}

// Keep budgets outside the stream. Reconnecting cannot refill them.
function spend(bucket, key, now, rate, capacity, period = 1000) {
  const { at, left } = bucket[key] ?? { at: now, left: capacity };
  const available = Math.min(capacity, left + ((now - at) * rate) / period);
  if (available < 1) return Math.ceil(((1 - available) * period) / rate);
  bucket[key] = { at: now, left: available - 1 };
  return 0;
}

function within(bucket, key, now, max, period) {
  const attempts = (bucket[key] ?? []).filter((at) => at > now - period);
  if (attempts.length >= max) return Math.ceil(attempts[0] + period - now);
  attempts.push(now);
  bucket[key] = attempts;
  return 0;
}

function charge(peer, all, request, now) {
  const { op } = request;
  if (op === "operation.cancel" || op === "operation.status" || op === "changes") {
    return spend(peer, op, now, 6, 12);
  }
  const action = op === "text.begin" ? request.action : op;
  if (Object.hasOwn(writes, action)) {
    return (
      spend(peer, "write", now, 12, 3, 60_000) ||
      within(all, "write", now, 30, 60_000) ||
      (action === "history.delete" && within(peer, "delete", now, 3, 60_000)) ||
      (action === "history.retry" && within(peer, "retry", now, 2, 60_000))
    );
  }
  return spend(peer, "read", now, 6, 12) || within(all, "read", now, 24, 1000);
}

// Each stream waits for its own block before reading another. No pending block queue.
async function pace(peer, all, direction, length, block = false) {
  const now = performance.now();
  const start = Math.max(
    now,
    peer[direction] ?? 0,
    all[direction] ?? 0,
    block ? (peer.block ?? 0) : 0
  );
  peer[direction] = start + (length * 1000) / (2 * MiB);
  all[direction] = start + (length * 1000) / (4 * MiB);
  if (block) peer.block = start + 1000 / 64;
  if (start > now) await delay(Math.ceil(start - now));
}

function createLibrary(library, libraryClose) {
  const streams = new Map();
  const budgets = new Map();
  const all = {};
  const active = (peer) => [...streams.values()].filter((item) => item.context.peer === peer);
  const control = (peer) => active(peer).find((item) => item.session && !item.parent);

  function close(id) {
    const item = streams.get(id);
    if (!item) return;
    streams.delete(id);
    libraryClose(item.context);
    for (const child of streams.values())
      if (child.parent === item) close(child.context.connection);
    if (item.socket.closeReason() === null) item.socket.close(0n, Buffer.alloc(0));
  }

  function admit(socket, phone) {
    const { peer, pairing, generation } = phone;
    if (streams.size >= 8 || active(peer).length >= 2) return null;
    const connection = randomUUID();
    const context = { peer, pairing, generation, connection };
    const item = { socket, context };
    streams.set(connection, item);
    if (!budgets.has(peer)) budgets.set(peer, {});
    socket.closed().then(() => close(connection));
    return item;
  }

  async function serve(item, { recv, send }) {
    const { context, socket } = item;
    const { connection, peer } = context;
    const budget = budgets.get(peer);
    const live = () => streams.has(connection) && socket.closeReason() === null;
    let last = 0;
    try {
      while (live()) {
        const idle = item.playing ? Infinity : last ? IDLE_MS : 0;
        const { request, size } = await readFrame(recv, idle);
        const { n, op, session, operation, transfer } = request;
        if (!Number.isSafeInteger(n) || n <= last || !Number.isSafeInteger(request.v)) break;
        const first = last === 0;
        last = n;
        let result;
        if (request.v !== 1) result = { error: "unsupported" };
        else if (!validHeader(request, size) || first !== (op === "hello"))
          result = { error: "invalid" };
        if (!first && !result) {
          const media = op.startsWith("audio.") || op === "import.part" || op === "import.finish";
          if (media !== !!item.parent) result = { error: "invalid" };
        }
        if (first && !result) {
          if (session) {
            const parent = control(peer);
            if (!parent || parent.session !== session) result = { error: "denied" };
            else item.parent = parent;
          } else if (active(peer).some((other) => other.control && other !== item)) {
            result = { error: "busy" };
          } else item.control = true;
        }
        const part = op === "text.part" || op === "import.part";
        const block =
          part ||
          op === "audio.read" ||
          op === "words.get" ||
          (op === "history.get" && request.part !== undefined);
        if (op === "text.part" && item.transfer !== transfer) result ??= { error: "denied" };
        if (
          (op === "import.part" || op === "import.finish") &&
          (item.parent?.upload !== operation || !item.parent?.approved)
        ) {
          result ??= { error: "denied" };
        }
        if (!result) {
          const bytes = part ? await readBlock(recv, Number(request.length)) : undefined;
          await pace(budget, all, "incoming", size + (bytes?.length ?? 0), block);
          if (!live()) break;
          const wait = block ? 0 : charge(budget, all, request, performance.now());
          if (wait) result = { error: "busy", retryAfterMs: wait };
          else result = await inTime(library(context, request, bytes), REPLY_MS);
        }
        const { bytes, ...reply } = replyFor(request, result);
        if (reply.ok) {
          if (first) item.session = session ?? reply.session;
          if (op === "audio.open") item.playing = true;
          if (op === "text.begin") item.transfer = reply.transfer;
          if (op === "text.finish") item.transfer = null;
          if (op === "import.begin") item.upload = operation;
          if (op === "import.finish" && item.parent) item.parent.approved = false;
          if (op === "import.begin" || op === "operation.status" || op === "operation.cancel") {
            const upload = active(peer).find((stream) => stream.upload === operation);
            if (upload) upload.approved = op !== "operation.cancel" && reply.state === "ready";
          }
        }
        const body = Buffer.from(JSON.stringify(reply));
        const frame = Buffer.alloc(4 + body.length + (bytes?.length ?? 0));
        frame.writeUInt32BE(body.length);
        body.copy(frame, 4);
        bytes?.copy(frame, 4 + body.length);
        await pace(budget, all, "outgoing", frame.length);
        // A permission change can land during either wait, even for the same phone.
        if (!live()) break;
        if (bytes) await writeBlock(send, frame, live);
        else await inTime(send.writeAll(frame), REPLY_MS);
        if (
          !reply.ok &&
          (first || part || op === "audio.read" || reply.error === "invalid" || request.v !== 1)
        ) {
          await inTime(
            send.finish().then(() => send.stopped()),
            REPLY_MS
          );
          break;
        }
      }
    } finally {
      close(connection);
    }
  }

  function revoke(phones) {
    for (const { context } of streams.values()) {
      if (
        phones.get(context.peer)?.generation !== context.generation ||
        !phones.has(context.peer)
      ) {
        close(context.connection);
      }
    }
    for (const peer of budgets.keys()) if (!phones.has(peer)) budgets.delete(peer);
  }

  async function writeReplyPart(control, send, frame, live) {
    await pace(budgets.get(control.context.peer), all, "outgoing", frame.length, true);
    await writeBlock(send, frame, live);
  }

  return { admit, serve, close, control, revoke, writeReplyPart };
}

module.exports = { createLibrary, inTime, charge };
