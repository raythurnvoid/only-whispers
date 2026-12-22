const path = require("path");
const { execFile } = require("child_process");
const execFileAsync = require("util").promisify(execFile);

// On Windows, a fresh CUDA process can miss memory held by other runners.
// CUDA and Vulkan can number the same cards differently. Match their names.
async function nvidiaMemory(signal, id = "name") {
  const { stdout } = await execFileAsync(
    path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "nvidia-smi.exe"),
    [`--query-gpu=${id},memory.free`, "--format=csv,noheader,nounits"],
    { windowsHide: true, timeout: 10000, signal }
  );
  const free = new Map();
  for (const line of stdout.trim().split(/\r?\n/)) {
    const match = line.match(/^(.+),\s*(\d+)$/);
    if (!match) continue;
    const [, name, mib] = match;
    // Two cards can have the same name. Use the smaller amount in that case.
    free.set(name, Math.min(free.get(name) ?? Infinity, Number(mib)));
  }
  return free;
}

module.exports = { nvidiaMemory };
