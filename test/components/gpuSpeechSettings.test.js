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
  const nano = "Cohere Nano 2.0 · Clean Q8";
  const kiita = "Kiita Nano 1.7 r2 · Strict Q5";
  const installed = { nano: 0, kiita: 0 };
  for (const [status, nanoAction, kiitaAction] of [
    [
      { selected: "parakeet", models: { nano: 473e6, kiita: 367e6 } },
      "Download (473 MB)",
      "Download (367 MB)",
    ],
    [{ selected: "nano", ready: true, failedChoice: "kiita" }, "✓ Active", "Retry"],
    [{ selected: "kiita", ready: true, failedChoice: "nano" }, "Retry", "✓ Active"],
    [{ selected: "parakeet" }, "Use", "Use"],
  ]) {
    cuda = { models: installed, ...status };
    await React.act(async () =>
      root.render(React.createElement(GpuSpeechSettings, { key: JSON.stringify(cuda) }))
    );
    const [, first, second] = container.querySelectorAll("[aria-pressed]");
    for (const [button, action, model] of [
      [first, nanoAction, nano],
      [second, kiitaAction, kiita],
    ]) {
      assert.equal(button.textContent, action);
      assert.equal(button.getAttribute("aria-label"), `${action} · ${model}`);
    }
  }
});
