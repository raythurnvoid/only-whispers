const fs = require("fs");
const { createHash } = require("crypto");
const { pipeline } = require("stream/promises");

async function downloadSpeechFile(url, target, file, size, checksum, onBytes) {
  const saved = await fs.promises.stat(target).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  // Only verified files get their final name, so retry can reuse them.
  if (saved?.size === size) {
    onBytes(size);
    return;
  }
  const response = await fetch(url);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Could not download ${file} (HTTP ${response.status}).`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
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
    fs.createWriteStream(target + ".download")
  );
  if (bytes !== size || hash.digest("hex") !== checksum) {
    throw new Error(`The download of ${file} did not pass its checksum.`);
  }
  await fs.promises.rename(target + ".download", target);
}

module.exports = { downloadSpeechFile };
