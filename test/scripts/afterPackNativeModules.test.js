const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { verifyIroh, verifyNativeModules } = require("../../scripts/afterPack");
const { SHA256 } = require("../../scripts/download-iroh");
const { asarUnpack } = require("../../electron-builder.json");

const receiver = [
  "src/helpers/phoneNetworks.js",
  "src/helpers/phoneReceiver.js",
  "src/helpers/phoneLibraryWire.js",
  "src/helpers/phoneLibraryWireStream.js",
  "src/helpers/dbTimestamp.js",
  "src/helpers/dictionaryWrites.js",
  "src/helpers/phoneLibraryStore.js",
  "src/helpers/phoneLibraryStoreSearch.js",
  "src/helpers/phoneLibraryStoreSchema.js",
  "src/helpers/phoneTextTransfer.js",
  "src/constants/uploadAudioFormats.json",
];

test("the receiver and its local dependencies are unpacked together", () => {
  for (const file of receiver) assert.ok(asarUnpack.includes(file), file);
});

const IROH = {
  "win32 x64": "node_modules/@number0/iroh-win32-x64-msvc/iroh.win32-x64-msvc.node",
  "darwin arm64": "node_modules/@number0/iroh-darwin-arm64/iroh.darwin-arm64.node",
  "linux x64": "node_modules/@number0/iroh-linux-x64-gnu/iroh.linux-x64-gnu.node",
};
const SHERPA = {
  "win32 x64": "node_modules/sherpa-onnx-win-x64/sherpa-onnx.node",
  "darwin arm64": "node_modules/sherpa-onnx-darwin-arm64/sherpa-onnx.node",
  "linux x64": "node_modules/sherpa-onnx-linux-x64/sherpa-onnx.node",
};

for (const target of Object.keys(IROH)) {
  test(`a ${target} build without a native file of speech or the phone part stops`, (t) => {
    const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), "afterpack-native-"));
    t.after(() => fs.rmSync(unpacked, { recursive: true, force: true }));
    const files = [
      "src/helpers/parakeetWorker.js",
      ...receiver,
      "node_modules/sherpa-onnx-node/sherpa-onnx.js",
      "node_modules/@number0/iroh/index.js",
      IROH[target],
      SHERPA[target],
    ].map((file) => path.join(unpacked, file));
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
    }
    const [platform, cpu] = target.split(" ");
    assert.doesNotThrow(() => verifyNativeModules(unpacked, platform, [cpu]));
    for (const file of files) {
      fs.renameSync(file, file + ".away");
      assert.throws(() => verifyNativeModules(unpacked, platform, [cpu]), {
        message: `afterPack: the app is missing ${path.relative(unpacked, file).replaceAll(path.sep, "/")}`,
      });
      fs.renameSync(file + ".away", file);
    }
  });

  test(`a ${target} build with another iroh file than ours stops`, (t) => {
    const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), "afterpack-iroh-"));
    t.after(() => fs.rmSync(unpacked, { recursive: true, force: true }));
    const [platform, cpu] = target.split(" ");
    const file = path.join(unpacked, IROH[target]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "from npm");
    const check = () => verifyIroh(unpacked, platform, [cpu]);
    const message = `afterPack: ${IROH[target]} is not our build. Run pnpm run download:iroh.`;
    assert.throws(check, { message });
    const name = path.basename(file).slice("iroh.".length, -".node".length);
    const ours = SHA256[name];
    t.after(() => (SHA256[name] = ours));
    SHA256[name] = createHash("sha256").update("from npm").digest("hex");
    assert.doesNotThrow(check);
    // A system without a build of ours.
    delete SHA256[name];
    assert.throws(check, { message });
  });
}
