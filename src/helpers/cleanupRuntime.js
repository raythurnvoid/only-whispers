const fs = require("fs");
const path = require("path");
const { pipeline } = require("stream/promises");
const { downloadSpeechFile } = require("./speechModelDownload");

// b13146 release archives. CUDA is owned by localCleanup and shared with Kiita.
const builds = {
  "macos-arm64.tar.gz": [
    17276688,
    "e00958feecabd205a904fe6a3bab7083ec39bd47ee2915cb926d810cda1f8c32",
  ],
  "ubuntu-vulkan-x64.tar.gz": [
    36732957,
    "fddf8052d740f6c072e2deff3a9e8d8194a7f6a51ef57330d97eb7f51c3db331",
  ],
  "ubuntu-x64.tar.gz": [
    23896132,
    "804a500dba2cd0096970128fa826a8ba9b60c614ec190407d6ca520183aa9dda",
  ],
  "win-cpu-x64.zip": [25679655, "8664888616ebdfbccf2c0bc0f41506631c36eaff766e220deaf40a5d8a28cdc8"],
  "win-vulkan-x64.zip": [
    38788427,
    "58b409381586c749e74fca92e13223056a1723180e15600c27fc421a69b32257",
  ],
};

function cleanupBuild(platform, arch, devices) {
  if (platform === "darwin" && arch === "arm64") return "macos-arm64.tar.gz";
  if (arch !== "x64") return null;
  const gpu = devices.some(({ vendorId }) => [0x1002, 0x8086, 0x10de].includes(vendorId));
  if (platform === "win32") return gpu ? "win-vulkan-x64.zip" : "win-cpu-x64.zip";
  if (platform === "linux") return gpu ? "ubuntu-vulkan-x64.tar.gz" : "ubuntu-x64.tar.gz";
  return null;
}

function pickGraphics(listing) {
  let best;
  for (const line of listing.split(/\r?\n/)) {
    const match = /^\s*((?:Vulkan|Metal)\d*): (.+) \((\d+) MiB, (\d+) MiB free\)\s*$/.exec(line);
    if (!match || /llvmpipe|lavapipe|swiftshader|software rasterizer/i.test(match[2])) continue;
    const freeMiB = Number(match[4]);
    if (!best || freeMiB > best.freeMiB) best = { id: match[1], name: match[2], freeMiB };
  }
  return best;
}

function runtimeFiles(name) {
  return /^(llama-server(\.exe)?|LICENSE[^/]*|(?:lib)?(?:ggml[\w.-]*|llama(?:-common|-server-impl)?|mtmd|libomp)(?:\.[\d.]+)?\.(?:dll|dylib|so(?:\.[\d.]+)?))$/.test(
    name
  );
}

async function installBuild(runtime, onBytes, signal) {
  const { directory, file, size, hash, executable } = runtime;
  const staging = directory + ".partial";
  const archive = path.join(staging, file);
  await fs.promises.mkdir(staging, { recursive: true });
  const url = "https://github.com/ggml-org/llama.cpp/releases/download/b13146/" + file;
  await downloadSpeechFile(url, archive, file, size, hash, onBytes, signal);
  signal.throwIfAborted();
  const target = path.join(staging, "bin");
  await fs.promises.rm(target, { recursive: true, force: true });
  await fs.promises.mkdir(target);
  if (file.endsWith(".zip")) {
    const zip = await require("unzipper").Open.file(archive);
    for (const entry of zip.files) {
      if (entry.type !== "File" || !runtimeFiles(entry.path)) continue;
      await pipeline(entry.stream(), fs.createWriteStream(path.join(target, entry.path)), {
        signal,
      });
    }
    const bin =
      process.versions.electron && require("electron").app.isPackaged
        ? path.join(process.resourcesPath, "bin")
        : path.resolve(__dirname, "../../resources/bin");
    for (const name of ["msvcp140.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
      await fs.promises.copyFile(path.join(bin, "cuda-speech", name), path.join(target, name));
    }
  } else {
    // The .so -> .so.1 -> .so.1.2.0 chains trip tar's symlink check.
    // Extract only files, then create the flat, in-folder links.
    const links = [];
    await require("tar").x({
      file: archive,
      cwd: target,
      strip: 1,
      strict: true,
      filter: (name, entry) => {
        if (!/^[^/]+\/[^/]+$/.test(name) || !runtimeFiles(path.basename(name))) return false;
        if (entry.type === "SymbolicLink" && runtimeFiles(entry.linkpath)) {
          links.push([entry.linkpath, path.basename(name)]);
        }
        return entry.type === "File";
      },
    });
    for (const [source, name] of links) await fs.promises.symlink(source, path.join(target, name));
    await fs.promises.chmod(path.join(target, executable), 0o755);
  }
  await fs.promises.access(path.join(target, executable));
  signal.throwIfAborted();
  await fs.promises.rm(directory, { recursive: true, force: true });
  await fs.promises.rename(target, directory);
  await fs.promises.rm(staging, { recursive: true, force: true });
}

function cleanupRuntime(root, build) {
  const [size, hash] = builds[build];
  const file = "llama-b13146-bin-" + build;
  return {
    file,
    size,
    hash,
    directory: path.join(root, "runtimes", file.replace(/\.(zip|tar.gz)$/, "")),
    executable: build.endsWith(".zip") ? "llama-server.exe" : "llama-server",
    graphics: /vulkan|macos/.test(build),
  };
}

module.exports = { cleanupBuild, cleanupRuntime, pickGraphics, installBuild };
