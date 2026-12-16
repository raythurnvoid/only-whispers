const fs = require("fs");
const { createHash } = require("crypto");
const { pipeline } = require("stream/promises");

async function downloadSpeechFile(url, target, file, size, checksum, onBytes, signal) {
  const saved = await fs.promises.stat(target).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  // Only verified files get their final name, so retry can reuse them.
  if (saved?.size === size) {
    onBytes(size);
    return;
  }
  // A broken download keeps its bytes in ".download"; the next try asks only for the rest.
  const partial = target + ".download";
  const kept = (await fs.promises.stat(partial).catch(() => null))?.size ?? 0;
  const resume = kept > 0 && kept < size;
  const response = await fetch(url, {
    signal,
    headers: resume ? { Range: `bytes=${kept}-` } : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Could not download ${file} (HTTP ${response.status}).`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  // 206: the server sent only the rest. Anything else is the whole file.
  if (resume && response.status === 206) {
    await pipeline(
      fs.createReadStream(partial),
      async (chunks) => {
        for await (const chunk of chunks) hash.update(chunk);
      },
      { signal }
    );
    bytes = kept;
    onBytes(bytes);
  }
  await pipeline(
    response.body,
    async function* (chunks) {
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > size) throw new Error(`Wrong download size for ${file}.`);
        hash.update(chunk);
        onBytes(chunk.length);
        yield chunk;
      }
    },
    fs.createWriteStream(partial, { flags: bytes ? "a" : "w" }),
    { signal }
  );
  if (bytes !== size || hash.digest("hex") !== checksum) {
    // Bad bytes must not be resumed, so the next try starts from zero.
    await fs.promises.rm(partial, { force: true });
    throw new Error(`The download of ${file} did not pass its checksum.`);
  }
  await fs.promises.rename(partial, target);
}

module.exports = { downloadSpeechFile };
