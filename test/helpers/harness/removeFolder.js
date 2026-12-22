const fs = require("node:fs");

// Windows keeps a folder while a process that is ending still uses it. Not the retries of
// fs.rm: they multiply with each folder level, so a process that stays hid the real failure.
module.exports = async function removeFolder(folder) {
  for (let i = 0; i < 30; i++) {
    try {
      return fs.rmSync(folder, { recursive: true, force: true });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
};
