const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { downloadSpeechFile } = require("../../src/helpers/speechModelDownload");

const BODY = randomBytes(256 * 1024);
const CHECKSUM = createHash("sha256").update(BODY).digest("hex");

// Serves BODY. `answer(request, response)` decides each reply.
async function serve(t, answer) {
  const ranges = [];
  const server = http.createServer((request, response) => {
    ranges.push(request.headers.range ?? null);
    answer(request, response, ranges.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}/model.bin`, ranges };
}

async function tempTarget(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-download-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, "model.bin");
}

// The first reply sends the first `cut` bytes and drops the connection.
function breakAt(cut) {
  return (request, response, count) => {
    if (count === 1) {
      response.writeHead(200, { "Content-Length": BODY.length });
      response.write(BODY.subarray(0, cut), () => setTimeout(() => response.socket.destroy(), 50));
      return;
    }
    const start = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    if (!start) {
      response.writeHead(200, { "Content-Length": BODY.length });
      response.end(BODY);
      return;
    }
    response.writeHead(206, {
      "Content-Length": BODY.length - start,
      "Content-Range": `bytes ${start}-${BODY.length - 1}/${BODY.length}`,
    });
    response.end(BODY.subarray(start));
  };
}

test("a broken download resumes from its saved bytes and passes the checksum", async (t) => {
  const { url, ranges } = await serve(t, breakAt(100 * 1024));
  const target = await tempTarget(t);
  let progress = 0;
  const onBytes = (bytes) => {
    progress += bytes;
  };

  await assert.rejects(
    downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, onBytes)
  );
  const kept = (await fs.stat(target + ".download")).size;
  assert.ok(kept > 0 && kept < BODY.length, "the broken download should keep its bytes");

  progress = 0;
  await downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, onBytes);
  assert.deepEqual(ranges, [null, `bytes=${kept}-`], "the retry should ask only for the rest");
  assert.equal(progress, BODY.length, "progress should count the kept bytes once");
  assert.ok((await fs.readFile(target)).equals(BODY));
  await assert.rejects(fs.stat(target + ".download"), { code: "ENOENT" });
});

test("aborting a download stops the stream and keeps its bytes for Range", async (t) => {
  const controller = new AbortController();
  const target = await tempTarget(t);
  const { url, ranges } = await serve(t, (request, response, count) => {
    if (count > 1) return breakAt(65536)(request, response, count);
    response.writeHead(200, { "Content-Length": BODY.length });
    response.write(BODY.subarray(0, 65536));
  });
  const download = downloadSpeechFile(
    url,
    target,
    "model.bin",
    BODY.length,
    CHECKSUM,
    () => {},
    controller.signal
  );
  await t.waitFor(async () => (await fs.stat(target + ".download")).size > 0);
  controller.abort();
  await assert.rejects(download, { name: "AbortError" });
  const kept = (await fs.stat(target + ".download")).size;
  await downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, () => {});
  assert.deepEqual(ranges, [null, `bytes=${kept}-`]);
  assert.ok((await fs.readFile(target)).equals(BODY));
});

test("a server that ignores Range gets the whole file written again", async (t) => {
  const { url } = await serve(t, (request, response, count) => {
    if (count === 1) return breakAt(100 * 1024)(request, response, count);
    response.writeHead(200, { "Content-Length": BODY.length });
    response.end(BODY);
  });
  const target = await tempTarget(t);
  await assert.rejects(
    downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, () => {})
  );
  await downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, () => {});
  assert.ok((await fs.readFile(target)).equals(BODY));
});

test("a download that fails its checksum is deleted, so the next try starts from zero", async (t) => {
  const { url, ranges } = await serve(t, breakAt(100 * 1024));
  const target = await tempTarget(t);
  await assert.rejects(
    downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, () => {})
  );
  // Damage a saved byte, so the resumed file is wrong.
  const handle = await fs.open(target + ".download", "r+");
  await handle.write(Buffer.from([BODY[0] ^ 0xff]), 0, 1, 0);
  await handle.close();

  await assert.rejects(
    downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, () => {}),
    /checksum/
  );
  await assert.rejects(fs.stat(target + ".download"), { code: "ENOENT" });
  await downloadSpeechFile(url, target, "model.bin", BODY.length, CHECKSUM, () => {});
  assert.equal(ranges.at(-1), null, "after a bad checksum the download should start from zero");
  assert.ok((await fs.readFile(target)).equals(BODY));
});
