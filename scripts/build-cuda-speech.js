#!/usr/bin/env node
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");

if (process.platform !== "win32" || process.arch !== "x64") process.exit(0);

const source = path.resolve(__dirname, "../resources/cuda-speech");
const output = path.resolve(__dirname, "../resources/bin/cuda-speech");
const root = path.resolve(process.env.CUDA_SPEECH_BUILD_DIR || os.tmpdir());
fs.mkdirSync(root, { recursive: true });
const work = fs.mkdtempSync(path.join(root, "cuda-speech-"));
const env = { ...process.env, TMP: work, TEMP: work };
const opts = { cwd: work, env, windowsHide: true, encoding: "utf8" };

const llama = "50283ac0e2d0eb3ff3b7b12cbf24cb46ffad9abb"; // b13581
const fork = "06e575eee6500f6665a5be5580df6003d5a70d65";

async function archive(name, url, sha256) {
  const file = path.join(process.env.CUDA_SPEECH_BUILD_DIR ? root : work, name);
  if (!fs.existsSync(file)) {
    console.log("Downloading " + name);
    const reply = await fetch(url);
    assert(reply.ok, name + " HTTP " + reply.status);
    const part = path.join(work, name + ".part");
    await pipeline(reply.body, fs.createWriteStream(part));
    fs.renameSync(part, file);
  }
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  assert.equal(hash.digest("hex"), sha256, name + " SHA-256 mismatch");
  return file;
}

function setupMSVC() {
  const installer = path.join(
    process.env["ProgramFiles(x86)"],
    "Microsoft Visual Studio/Installer"
  );
  env.PATH = process.env.PATH + ";" + installer;
  const vs = execFileSync(
    path.join(installer, "vswhere.exe"),
    [
      "-latest",
      "-products",
      "*",
      "-version",
      "[17,18)",
      "-utf8",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
    ],
    opts
  ).trim();
  assert(vs, "Install the Visual Studio 2022 x64 C++ build tools");
  const vcvars = path.join(vs, "VC/Auxiliary/Build/vcvars64.bat");
  const setup = execFileSync(
    "cmd.exe",
    ["/d", "/u", "/c", "call", '"' + vcvars + '"', ">nul", "&&", "set"],
    {
      ...opts,
      encoding: "utf16le",
      windowsVerbatimArguments: true,
    }
  );
  for (const line of setup.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return (tool, args) =>
    execFileSync(path.join(env.VCToolsInstallDir, "bin/Hostx64/x64", tool + ".exe"), args, opts);
}

function check(exe) {
  const test = (mode, input, status, stdout = "") => {
    const result = spawnSync(exe, [mode], { ...opts, input });
    assert.equal(result.status, status, mode + " exit code");
    assert.equal(result.stdout, stdout, mode + " stdout");
    assert.equal(result.stderr, "", mode + " stderr");
  };
  test("ok", null, 0);
  for (const mode of [
    "order",
    "audio",
    "decoder",
    "missing",
    "unsupported",
    "reassigned",
    "unverified",
  ]) {
    test(mode, null, 2);
  }
  const request = (count, terms) => {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(count);
    header.writeUInt32LE(terms.length, 4);
    const sample = Buffer.alloc(4);
    sample.writeFloatLE(0.25);
    return Buffer.concat([header, terms, Buffer.alloc(count * 4, sample)]);
  };
  const terms = Buffer.from("é\n测试");
  const first = request(1, terms);
  const empty = request(479999, Buffer.alloc(0));
  test(
    "pipe",
    Buffer.concat([first, empty]),
    0,
    "READY\nOUT " + terms.toString("hex") + "\nOUT \n"
  );
  test("nano", first, 2, "READY\n");
  for (const input of [
    first.subarray(0, 3),
    first.subarray(0, 9),
    first.subarray(0, -1),
    request(0, terms),
    request(480000, terms),
  ]) {
    test("pipe", input, 2, "READY\n");
  }
  console.log("CPU-only placement and pipe checks passed");
}

function writeNotices() {
  const read = (file) => fs.readFileSync(path.join(work, file), "utf8");
  const notices = [
    "Only Whispers native speech helpers for Windows x64",
    "CrispASR with CUDA placement and decode checks\nhttps://github.com/cattworks-studio/CrispASR/tree/" +
      fork,
    read("crisp/LICENSE"),
    read("crisp/THIRD_PARTY_NOTICES.txt"),
    "Unicode tables\nhttps://www.unicode.org/license.txt",
    fs.readFileSync(path.join(source, "LICENSE-Unicode.txt"), "utf8").replaceAll("\r\n", "\n"),
    "llama.cpp and GGML b13581\nhttps://github.com/ggml-org/llama.cpp/tree/" + llama,
    "YaRN (MIT)\nCopyright (c) 2023 Jeffrey Quesnelle and Bowen Peng.",
    read("llama/LICENSE"),
    ...[
      "hash/rotate-bits/LICENSE.md",
      "hash/sha256/LICENSE",
      "hash/xxhash/LICENSE",
      "wuffs/LICENSE",
    ].map((file) => file + "\n" + read("llama/vendor/" + file)),
    "miniaudio\n" + read("llama/vendor/miniaudio/miniaudio.h").split("/*").at(-1).split("*/")[0],
    read("llama/vendor/sheredom/subprocess.h").split("*/", 2).join("*/") + "*/",
    read("LICENSE-LLVM-OpenMP"),
    "Microsoft Visual C++ runtime, supplied unmodified for use with this application.\nhttps://learn.microsoft.com/en-us/visualstudio/releases/2022/redistribution",
    "NVIDIA CUDA 12.4 runtime and cuBLAS, downloaded for use only with Only Whispers.\nhttps://docs.nvidia.com/cuda/archive/12.4.1/eula/index.html",
    "Optional English speech models (Apache License 2.0)\nhttps://huggingface.co/ggml-org/cohere-transcribe-2.0-nano-GGUF\nhttps://huggingface.co/cattworks/kiita-nano-gguf",
    fs.readFileSync(path.join(source, "LICENSE-Apache-2.0.txt"), "utf8"),
  ];
  fs.writeFileSync(path.join(output, "NATIVE-NOTICES.txt"), notices.join("\n\n"));
}

async function build() {
  const run = setupMSVC();
  const [crisp, headers, dlls] = await Promise.all([
    archive(
      "fork.tar.gz",
      "https://codeload.github.com/cattworks-studio/CrispASR/tar.gz/" + fork,
      "46404384679289f8564e41530a099f6dc99712dc20b6e4b15e493c81f057af19"
    ),
    archive(
      "llama.tar.gz",
      "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/" + llama,
      "1725391a585c7b2b77a3af955a3fb0ca126f82fc8aad2ed234a3a4fbec4c1ddc"
    ),
    archive(
      "cuda.zip",
      "https://github.com/ggml-org/llama.cpp/releases/download/b13581/llama-b13581-bin-win-cuda-12.4-x64.zip",
      "575b27262f9548d58430a73e972ce47fae294393fdabe09958d06949439f9285"
    ),
  ]);
  function extract(file, dir, prefix, files) {
    const target = path.join(work, dir);
    fs.mkdirSync(target);
    execFileSync(
      "tar.exe",
      [
        "-xf",
        file,
        "-C",
        target,
        "--strip-components",
        "1",
        ...files.map((name) => prefix + "/" + name),
      ],
      opts
    );
  }
  extract(crisp, "crisp", "CrispASR-" + fork, ["src", "LICENSE", "THIRD_PARTY_NOTICES.txt"]);
  extract(headers, "llama", "llama.cpp-" + llama, [
    "include",
    "ggml/include",
    "ggml/src/ggml-backend-impl.h",
    "ggml/src/ggml-impl.h",
    "ggml/src/ggml-quants.h",
    "ggml/src/ggml-common.h",
    "tools/mtmd/mtmd.h",
    "tools/mtmd/mtmd-helper.h",
    "LICENSE",
    "vendor/hash",
    "vendor/wuffs/LICENSE",
    "vendor/miniaudio/miniaudio.h",
    "vendor/sheredom/subprocess.h",
  ]);
  execFileSync("git", ["apply", "-"], {
    ...opts,
    cwd: path.join(work, "crisp"),
    input: fs.readFileSync(path.join(source, "kiita.patch"), "utf8").replaceAll("\r\n", "\n"),
  });

  // Release DLLs have no import libraries. Generate them without loading any DLL.
  const names = ["ggml", "ggml-base", "llama", "mtmd"];
  execFileSync(
    "tar.exe",
    ["-xf", dlls, "-C", work, "LICENSE-LLVM-OpenMP", ...names.map((name) => name + ".dll")],
    opts
  );
  const libs = names.map((name) => {
    const dll = path.join(work, name + ".dll");
    const exports = run("dumpbin", ["/exports", dll]);
    const symbols = [
      ...exports.matchAll(/^\s+\d+\s+[\dA-F]+\s+[\dA-F]+\s+((?:ggml|gguf|llama|mtmd)_\w+)/gm),
    ];
    assert(symbols.length, "Missing exports in " + dll);
    const def = path.join(work, name + ".def");
    const lib = path.join(work, name + ".lib");
    fs.writeFileSync(
      def,
      "LIBRARY " + name + ".dll\nEXPORTS\n" + symbols.map((m) => m[1]).join("\n") + "\n"
    );
    run("lib", ["/nologo", "/machine:x64", "/def:" + def, "/out:" + lib]);
    return lib;
  });

  const includes = [
    source,
    ...[
      "crisp/src",
      "llama/include",
      "llama/ggml/include",
      "llama/ggml/src",
      "llama/tools/mtmd",
    ].map((dir) => path.join(work, dir)),
  ];
  function compile(file) {
    const obj = path.join(work, path.basename(file) + ".obj");
    run("cl", [
      "/nologo",
      "/c",
      "/std:c++17",
      "/EHsc",
      "/utf-8",
      "/MT",
      "/O2",
      "/DNOMINMAX",
      "/experimental:deterministic",
      "/pathmap:" + work + "=.",
      "/pathmap:" + source + "=cuda-speech",
      "/D_USE_MATH_DEFINES",
      "/DGGML_BACKEND_DL",
      ...includes.map((dir) => "/I" + dir),
      file + ".cpp",
      "/Fo" + obj,
    ]);
    return obj;
  }
  const testExe = path.join(work, "check.exe");
  run("link", ["/NOLOGO", "/OUT:" + testExe, compile(path.join(source, "check"))]);
  check(testExe);
  for (const name of ["nano", "kiita"]) {
    console.log("Building " + name);
    const objects = [compile(path.join(source, name))];
    if (name === "kiita") {
      for (const unit of [
        "cohere_v2",
        "cohere_v2_verified",
        "cohere_v2_spotter",
        "core/gguf_loader",
        "core/mel",
        "align",
      ]) {
        objects.push(compile(path.join(work, "crisp/src", unit)));
      }
    }
    run("link", [
      "/NOLOGO",
      "/Brepro",
      "/OUT:" + path.join(work, name + ".exe"),
      ...objects,
      ...libs,
    ]);
  }
  fs.mkdirSync(output, { recursive: true });
  writeNotices();
  // The downloaded CUDA libraries import these even though our helpers use /MT.
  const crt = path.join(env.VCToolsRedistDir, "x64/Microsoft.VC143.CRT");
  for (const file of ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
    fs.copyFileSync(path.join(crt, file), path.join(output, file));
  }
  for (const name of ["nano.exe", "kiita.exe"]) {
    fs.copyFileSync(path.join(work, name), path.join(output, name));
  }
}

build()
  .catch((err) => {
    console.error(err.stdout || err);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(work, { recursive: true, force: true }));
