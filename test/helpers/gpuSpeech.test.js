const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { GpuSpeech } = require("../../src/helpers/gpuSpeech");

test("GPU speech starts after download by default and remembers when turned off", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "only-whispers-gpu-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const gpu = new GpuSpeech(dir);
  let installed = false;
  t.mock.method(gpu, "isInstalled", async () => installed);
  t.mock.method(gpu, "installFiles", async () => {
    installed = true;
  });
  const start = t.mock.method(gpu, "start", async () => ({ device: "Test GPU" }));

  gpu.warm();
  await gpu.starting;
  assert.equal(start.mock.callCount(), 0, "the runner must wait for the GPU download");
  assert.equal((await gpu.getStatus()).enabled, false);

  const downloaded = await gpu.install();
  assert.equal(downloaded.enabled, true, "the GPU should be on after download");
  await gpu.starting;
  assert.equal((await gpu.getStatus()).device, "Test GPU");

  await gpu.setEnabled(false);
  const reopened = new GpuSpeech(dir);
  t.mock.method(reopened, "isInstalled", async () => true);
  const restart = t.mock.method(reopened, "start", async () => ({ device: "Test GPU" }));
  reopened.warm();
  await reopened.starting;
  assert.equal((await reopened.getStatus()).enabled, false, "off should stay off after restart");
  assert.equal(restart.mock.callCount(), 0);

  await reopened.setEnabled(true);
  await reopened.starting;
  assert.equal((await reopened.getStatus()).device, "Test GPU");
});
