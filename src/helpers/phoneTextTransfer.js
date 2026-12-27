const { Worker, parentPort, workerData } = require("node:worker_threads");
const { constants } = require("node:buffer");
const { getHeapStatistics } = require("node:v8");
const { freemem } = require("node:os");

function reject(code) {
  throw Object.assign(new Error("Cannot accept text"), { code });
}

// Decode only after all blocks arrive. Keep incomplete input out of SQLite and off disk.
if (workerData?.phoneText) {
  try {
    const { blocks, field } = workerData;
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(blocks)
    );
    const result =
      field === "words"
        ? value
            .split(/[,\n]/)
            .map((w) => w.trim())
            .filter(Boolean)
        : value;
    if (field === "word" || field === "words") {
      const words = Array.isArray(result) ? result : [result];
      if (
        !words.length ||
        words.some((word) => !word.trim() || /[,\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(word))
      ) {
        reject("invalid");
      }
    }
    parentPort.postMessage({ result });
  } catch {
    parentPort.postMessage({ error: "invalid" });
  }
}

class PhoneTextTransfer {
  constructor(request, id) {
    this.id = id;
    this.request = request;
    this.discarded = request.base.discarded === true;
    this.total = Number(request.byteLength);
    this.offset = 0;
    this.blocks = [];
    // Leave room for the input, decoded text in both threads, the SQL bind and a reply.
    const heap = getHeapStatistics();
    const available = Math.min(freemem(), heap.heap_size_limit - heap.used_heap_size);
    if (this.total > constants.MAX_STRING_LENGTH || this.total * 10 > available)
      reject("too_large");
    this.timer = setTimeout(() => this.cancel(), 30000).unref();
  }

  append(offset, bytes) {
    if (!this.blocks || this.offset !== Number(offset) || this.offset + bytes.length > this.total) {
      this.cancel();
      reject("invalid");
    }
    this.timer.refresh();
    // Tiny writes must not retain a separate Buffer for every byte.
    let start = 0;
    while (start < bytes.length) {
      const used = this.offset % 65536;
      if (!used) this.blocks.push(Buffer.alloc(Math.min(this.total - this.offset, 65536)));
      const count = bytes.copy(this.blocks.at(-1), used, start);
      this.offset += count;
      start += count;
    }
    return { offset: String(this.offset) };
  }

  cancel() {
    clearTimeout(this.timer);
    this.blocks = null;
    this.worker?.terminate();
  }

  async finish(total) {
    if (!this.blocks || this.offset !== this.total || this.total !== Number(total))
      reject("invalid");
    const { action, field, base } = this.request;
    const worker = new Worker(__filename.replace(/app\.asar([/\\])/, "app.asar.unpacked$1"), {
      workerData: { phoneText: true, field, blocks: this.blocks },
      transferList: this.blocks.map((block) => block.buffer),
    });
    this.worker = worker;
    this.blocks = null;
    const value = await new Promise((resolve, reject) => {
      worker.once("error", reject);
      worker.once("message", resolve);
      worker.once("exit", () => reject(new Error("Text transfer ended")));
    });
    if (value.error) reject(value.error);
    return { op: action, ...base, [field]: value.result };
  }
}

module.exports = PhoneTextTransfer;
