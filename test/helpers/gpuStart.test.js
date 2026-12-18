const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const os = require("node:os");

test("both GPU runners allow a slow device check at startup", async (t) => {
  const timeouts = new Map();
  t.mock.property(childProcess, "execFile", (_file, args, options, done) => {
    timeouts.set(args[0], options.timeout);
    done(new Error("stop after the device check"));
  });
  const { GpuSpeech } = require("../../src/helpers/gpuSpeech");
  const { LocalCleanup } = require("../../src/helpers/localCleanup");
  const { signal } = new AbortController();
  await assert.rejects(new GpuSpeech(os.tmpdir()).start(signal), /stop after the device check/);
  await assert.rejects(new LocalCleanup(os.tmpdir()).start(signal), /stop after the device check/);
  assert.equal(timeouts.get("doctor"), 30000, "Vulkan gets 30 seconds on a busy GPU");
  assert.equal(timeouts.get("--list-devices"), 30000, "CUDA gets 30 seconds on a busy GPU");
});
