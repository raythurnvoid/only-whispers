#!/usr/bin/env node
// Puts our own build of iroh in the place of the npm file, which asks the router to open a port to
// the internet. The build is .github/workflows/build-iroh.yml. "Own iroh build" in CLAUDE.md says how
// to update it.
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { downloadFile } = require("./lib/download-utils");

// The version of @number0/iroh that the files belong to.
const VERSION = "2.0.0";
const RELEASE = `https://github.com/raythurnvoid/only-whispers/releases/download/iroh-v${VERSION}-1`;
const SHA256 = {
  "win32-x64-msvc": "ddacd6a809b2cef3a68167bb26dce394ac8cab46cbd64752b9167df5b1cc1087",
  "darwin-arm64": "4993af0c4e2120bc324047d42c5e254a7b45c30db3d1a2301d38e901adfb2ab9",
  "linux-x64-gnu": "7ce6d5145a9ca2d9972b8487bb6b7b7cf6074b6ff1522e10cda02c67a2ff1572",
};

const irohName = (platform, cpu) =>
  `${platform}-${cpu}${{ win32: "-msvc", linux: "-gnu" }[platform] ?? ""}`;
const irohFile = (name) => `node_modules/@number0/iroh-${name}/iroh.${name}.node`;
const isOurs = (file, name) =>
  createHash("sha256").update(fs.readFileSync(file)).digest("hex") === SHA256[name];

async function main() {
  const name = irohName(process.platform, process.arch);
  if (!SHA256[name]) {
    console.log(`[iroh] We have no build for ${name}. The npm file stays, only for development.`);
    return;
  }
  const { version } = require("@number0/iroh/package.json");
  if (version !== VERSION) {
    throw new Error(`Our build is for @number0/iroh ${VERSION}, not ${version}. See CLAUDE.md.`);
  }
  const file = path.join(__dirname, "..", irohFile(name));
  if (isOurs(file, name)) return;
  const part = `${file}.part`;
  await downloadFile(`${RELEASE}/${path.basename(file)}`, part);
  if (!isOurs(part, name)) throw new Error(`${part} has the wrong SHA-256.`);
  fs.renameSync(part, file);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[iroh] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { SHA256, irohFile, irohName, isOurs };
