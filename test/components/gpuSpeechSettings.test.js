const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("GPU speech buttons name both the visible action and the model", async (t) => {
  let root;
  t.after(() => root && React.act(async () => root.unmount()));
  let cuda;
  installBrowserGlobals(t, {
    initialStorage: { uiLanguage: "en" },
    window: { electronAPI: { getGpuSpeechStatus: async () => ({ cuda, totalBytes: 1 }) } },
  });
  const vite = await createRendererServer(t);
  await vite.ssrLoadModule("/i18n.ts");
  const { default: GpuSpeechSettings } = await vite.ssrLoadModule(
    "/components/settings/GpuSpeechSettings.tsx"
  );
  const container = installInteractiveDom(t);
  root = createRoot(container);
  const kiita = "Kiita Nano 1.7 r2 · Strict Q5";
  for (const [status, action] of [
    [{ selected: "parakeet", downloadBytes: 367e6 }, "Download (367 MB)"],
    [{ selected: "parakeet", downloadBytes: 0 }, "Use"],
    [{ selected: "parakeet", downloadBytes: 0, problem: "memory" }, "Retry"],
    [{ selected: "kiita", downloadBytes: 0, ready: true }, "✓ Active"],
    [{ selected: "kiita", downloadBytes: 0, ready: false }, "Retry"],
  ]) {
    cuda = status;
    await React.act(async () =>
      root.render(React.createElement(GpuSpeechSettings, { key: JSON.stringify(cuda) }))
    );
    const [, button] = container.querySelectorAll("[aria-pressed]");
    assert.equal(button.textContent, action);
    assert.equal(button.getAttribute("aria-label"), `${action} · ${kiita}`);
  }
});
