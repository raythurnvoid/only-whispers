// Prints the license texts of the Rust libraries in our iroh files. The workflow "Build iroh" runs it
// in the iroh-ffi folder, and src/helpers/phoneReceiver.RUST-LICENSES.txt is a copy of the result.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const TARGETS = ["x86_64-pc-windows-msvc", "aarch64-apple-darwin", "x86_64-unknown-linux-gnu"];
const run = (command, ...args) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28 });

// "name v1.2.3", without the tools that only run during the build.
const linked = new Set(
  TARGETS.flatMap((target) =>
    run(
      "cargo",
      ...["tree", "--locked", "--package", "number0_iroh", "--target", target],
      ...["--edges", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}"]
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").slice(0, 2).join(" "))
  )
);
const { packages } = JSON.parse(run("cargo", "metadata", "--locked", "--format-version", "1"));

// Many libraries have the same text, so each one is printed once.
const users = new Map();
function add(name, folder, license, authors) {
  let files = fs.readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice)/i.test(file));
  // With a choice we use MIT.
  const isMit = (file) => /mit/i.test(file);
  if (
    /MIT/.test(license) &&
    / OR |\//.test(license) &&
    !/ AND /.test(license) &&
    files.some(isMit)
  ) {
    files = files.filter((file) => isMit(file) || /^notice/i.test(file));
  }
  const texts = files
    .map((file) => path.join(folder, file))
    .filter((file) => fs.statSync(file).isFile())
    .map((file) => fs.readFileSync(file, "utf8").replace(/\r/g, "").trim());
  if (!texts.length) {
    if (!/MIT/.test(license)) throw new Error(`No license text for ${name} (${license})`);
    const owners = authors.join(", ") || "not named";
    texts.push(
      `It has no file with its license text. See the MIT license at the end. Authors: ${owners}`
    );
  }
  for (const text of texts) users.set(text, [...(users.get(text) ?? []), `${name} (${license})`]);
}

for (const item of packages) {
  if (!linked.delete(`${item.name} v${item.version}`)) continue;
  const link = item.repository ? `, ${item.repository}` : "";
  add(
    `${item.name} ${item.version}${link}`,
    path.dirname(item.manifest_path),
    item.license,
    item.authors
  );
}
if (linked.size) throw new Error(`Not found: ${[...linked].join(", ")}`);
const mit = path.join(run("rustc", "--print", "sysroot").trim(), "share/doc/rust/licenses/MIT.txt");
users.set(fs.readFileSync(mit, "utf8").trim(), [
  "The Rust standard library, https://github.com/rust-lang/rust (MIT OR Apache-2.0)",
  "Copyright (c) The Rust Project Contributors",
]);

console.log("The native file of iroh contains these Rust libraries.");
for (const [text, names] of users) {
  console.log(`\n${"=".repeat(80)}\n${names.sort().join("\n")}\n\n${text}`);
}
