const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("setup waits for the local cleanup download only on a PC that can run it", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let status = null;
  installBrowserGlobals(t, {
    window: { electronAPI: { getLocalCleanupStatus: async () => status } },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-local-cleanup-setup-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: LocalCleanupModel } = await vite.ssrLoadModule(
    "/components/settings/LocalCleanupModel.tsx"
  );

  const container = installInteractiveDom(t);
  let ready = null;
  const onReadyChange = (value) => (ready = value);
  // A fresh mount reads the status once.
  const show = async (next) => {
    status = next;
    await React.act(async () => {
      root?.unmount();
      root = createRoot(container);
      root.render(React.createElement(LocalCleanupModel, { onReadyChange }));
    });
  };
  const base = {
    enabled: true,
    starting: false,
    runtimeError: false,
    model: "Qwen 3.5 4B",
    totalBytes: 3_500_000_000,
    downloadedBytes: 0,
  };

  await show(null);
  assert.equal(ready, true, "not on this PC: setup doesn't wait");
  assert.equal(container.textContent, "");

  await show({ ...base, state: "missing", unsupported: "gpu" });
  assert.equal(ready, true, "no NVIDIA GPU: setup doesn't wait");
  assert.equal(container.textContent, "");

  await show({ ...base, state: "missing", unsupported: "driver", driver: "531.00" });
  assert.equal(ready, true, "old driver: setup doesn't wait");
  assert.match(container.textContent, /localCleanup\.oldDriver/);

  await show({ ...base, state: "missing" });
  assert.equal(ready, false, "not downloaded: setup waits");
  assert.match(container.textContent, /localCleanup\.download/);

  await show({ ...base, state: "downloading", downloadedBytes: 1_000_000_000 });
  assert.equal(ready, false, "downloading: setup waits");

  await show({ ...base, state: "ready", downloadedBytes: base.totalBytes });
  assert.equal(ready, true, "downloaded: setup can finish");
  assert.match(container.textContent, /localCleanup\.downloaded/);
});
