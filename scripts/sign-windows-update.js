const assert = require("node:assert/strict");
const { createPrivateKey, createPublicKey, sign } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const yaml = require("js-yaml");
const { version } = require("../package.json");
const {
  updatePayload,
  verifyUpdate,
  verifyInstallerSync,
} = require("../src/helpers/windows-update.cjs");

function readReviewedUpdate(dir) {
  const name = `only-whispers-Setup-${version}.exe`;
  const installer = path.join(dir, name);
  const manifest = path.join(dir, "latest.yml");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["latest.yml", name, name + ".blockmap"]);
  assert.ok(fs.statSync(installer + ".blockmap").size > 0);
  const info = yaml.load(fs.readFileSync(manifest, "utf8"));
  const payload = updatePayload("only-whispers", info);
  assert.equal(info.version, version);
  assert.equal(info.path, name);
  assert.equal(info.sha512, info.files[0].sha512);
  assert.ok(!("updateSignature" in info) && !("tag" in info));
  verifyInstallerSync(installer, info.files[0]);
  return { info, installer, payload };
}

function signWindowsUpdate(dir, privateKey, pin) {
  const { info, installer, payload } = readReviewedUpdate(dir);
  assert.ok(createPublicKey(privateKey).equals(createPublicKey(pin)), "Wrong update key");
  info.updateSignature = sign("sha256", payload, {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64");
  const signed = yaml.dump(info, { lineWidth: -1 });
  verifyInstallerSync(installer, verifyUpdate("only-whispers", yaml.load(signed), pin));
  return signed;
}

// The signed feed of a draft must be the reviewed feed plus a valid signature, byte for byte.
function checkSignedUpdate(dir, file, pin) {
  const { info, installer } = readReviewedUpdate(dir);
  const signed = fs.readFileSync(file, "utf8");
  info.updateSignature = yaml.load(signed).updateSignature;
  assert.equal(signed, yaml.dump(info, { lineWidth: -1 }), "Changed feed");
  verifyInstallerSync(installer, verifyUpdate("only-whispers", info, pin));
}

if (require.main === module) {
  const pin = fs.readFileSync(path.join(__dirname, "../src/helpers/windows-update.pem"));
  const [, , dir, signedFile] = process.argv;
  if (signedFile) {
    checkSignedUpdate(dir, signedFile, pin);
  } else {
    const key = fs.readFileSync(0);
    try {
      const privateKey = createPrivateKey({ key, format: "der", type: "pkcs8" });
      process.stdout.write(signWindowsUpdate(dir, privateKey, pin));
    } finally {
      key.fill(0);
    }
  }
}

module.exports = { signWindowsUpdate, checkSignedUpdate };
