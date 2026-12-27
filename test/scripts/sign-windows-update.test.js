const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, generateKeyPairSync } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const yaml = require("js-yaml");
const { version } = require("../../package.json");
const { verifyUpdate } = require("../../src/helpers/windows-update.cjs");
const signWindowsUpdate = require("../../scripts/sign-windows-update");

test(
  "the Windows publisher checks the reviewed release before publishing",
  { skip: process.platform !== "win32" },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-publish-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(__dirname, "publish-release.ps1");
    execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-File", script, process.execPath], {
      cwd: path.join(__dirname, "../.."),
      env: { ...process.env, TMP: dir, TEMP: dir },
      stdio: "inherit",
    });
  }
);

test("the publisher checks the exact build and leaves legacy metadata and files intact", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-sign-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pin = publicKey.export({ type: "spki", format: "pem" });
  const name = `only-whispers-Setup-${version}.exe`;
  const manifest = path.join(dir, "latest.yml");
  const file = path.join(dir, name);
  const bytes = Buffer.from("only test data");
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const info = { version, files: [{ url: name, size: bytes.length, sha512 }], path: name, sha512 };
  const publish = () => signWindowsUpdate(dir, privateKey, pin);
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(file + ".blockmap", "blockmap");
  fs.writeFileSync(manifest, yaml.dump({ ...info, version: "9.9.9" }));
  assert.throws(publish);
  fs.writeFileSync(manifest, yaml.dump(info) + "path: other.exe\n");
  assert.throws(publish, /duplicated mapping key/);
  fs.writeFileSync(manifest, yaml.dump(info));
  fs.writeFileSync(file + ".exe", bytes);
  assert.throws(publish);
  fs.unlinkSync(file + ".exe");
  fs.appendFileSync(file, "changed");
  assert.throws(publish, /Invalid Windows update/);
  fs.writeFileSync(file, bytes);
  const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  assert.throws(() => signWindowsUpdate(dir, other.privateKey, pin), /Wrong update key/);
  const output = publish();
  assert.equal(fs.readFileSync(manifest, "utf8"), yaml.dump(info));
  const signed = yaml.load(output);
  assert.deepEqual(verifyUpdate("only-whispers", signed, pin), info.files[0]);
  delete signed.updateSignature;
  assert.deepEqual(signed, info);
  assert.ok(fs.readFileSync(file).equals(bytes));
  assert.equal(fs.readFileSync(file + ".blockmap", "utf8"), "blockmap");
  fs.writeFileSync(manifest, output);
  assert.throws(publish, "never replace a signature");
});
