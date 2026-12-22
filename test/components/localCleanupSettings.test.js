const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("local cleanup shows progress, recovery actions and the right fallback", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let sendStatus = null;
  let status;
  const download = t.mock.fn(async () => ({ ...status, state: "downloading" }));
  const remove = t.mock.fn(async () => ({ ...status, state: "missing" }));
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getLocalCleanupStatus: async () => status,
        downloadLocalCleanup: download,
        removeLocalCleanup: remove,
        chatgptStatus: async () => ({ signedIn: true, email: "me@example.com" }),
        onChatGPTStatusChanged: (callback) => {
          sendStatus = callback;
          return () => {};
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-local-cleanup-card-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key, values) => [key, ...Object.values(values || {})].join(" ");
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: LocalCleanupSettings } = await vite.ssrLoadModule(
    "/components/settings/LocalCleanupSettings.tsx"
  );

  const container = installInteractiveDom(t);
  root = createRoot(container);
  const show = async (state, extra = {}) => {
    status = { state, totalBytes: 3_246_098_293, downloadedBytes: 750_000_000, ...extra };
    await React.act(async () =>
      root.render(React.createElement(LocalCleanupSettings, { key: JSON.stringify(status) }))
    );
    assert.equal(container.querySelectorAll('[role="switch"]').length, 0);
  };
  const buttons = () => [...container.querySelectorAll("button")].map((b) => b.textContent);
  const click = async () =>
    React.act(async () =>
      container.querySelectorAll("button")[0].dispatchEvent({ type: "click", bubbles: true })
    );

  await show("ready", { runtimeError: true });
  assert.match(container.textContent, /localCleanup\.fallback(?!NoLuna)/);
  assert.deepEqual(buttons(), ["common.retry", "localCleanup.remove 3.9 GB"]);
  await React.act(async () => sendStatus({ signedIn: false }));
  assert.match(container.textContent, /localCleanup\.fallbackNoLuna/);
  await click();
  assert.equal(download.mock.callCount(), 1);

  await show("ready", { runtimeError: true, problem: "memory" });
  assert.match(container.textContent, /localCleanup\.lowMemory/);
  assert.equal(buttons()[0], "common.retry");

  await show("ready", { starting: true });
  assert.match(container.textContent, /localCleanup\.starting/);
  await show("ready", { pausedForSpeech: true });
  assert.match(container.textContent, /localCleanup\.pausedForSpeech/);
  assert.doesNotMatch(container.textContent, /localCleanup\.starting/);
  // A Mistral key keeps Qwen available, so main reports it as not paused.
  await show("ready", { pausedForSpeech: false, device: "Test NVIDIA" });
  assert.match(container.textContent, /localCleanup\.ready Test NVIDIA/);
  assert.doesNotMatch(container.textContent, /localCleanup\.pausedForSpeech/);
  assert.deepEqual(buttons(), ["localCleanup.remove 3.9 GB"]);
  await click();
  assert.equal(remove.mock.callCount(), 1);
  assert.match(container.textContent, /localCleanup\.missing/);
  assert.deepEqual(buttons(), ["localCleanup.download 3.2 GB"]);
  await click();
  assert.match(container.textContent, /localSpeech\.downloading 23/);
  assert.equal(container.querySelectorAll("progress").length, 1);
  assert.deepEqual(buttons(), ["common.remove"]);

  await show("error", { retryMinutes: 5, error: "terminated" });
  assert.match(container.textContent, /localCleanup\.retrying 23 5/);
  assert.equal(container.querySelectorAll("progress").length, 1);
  assert.deepEqual(buttons(), ["localCleanup.resume", "common.remove"]);
  await click();
  assert.equal(download.mock.callCount(), 3);

  await show("missing", { unsupported: "gpu" });
  assert.match(container.textContent, /localCleanup\.noGpu/);
  assert.deepEqual(buttons(), []);
  await show("missing", { unsupported: "driver", driver: "537.13" });
  assert.match(container.textContent, /localCleanup\.oldDriver 537.13/);
  assert.deepEqual(buttons(), []);
});

test("a failed download shows a short message and logs the technical error", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  const technical = "Error invoking remote method 'download-local-cleanup': TypeError: terminated";
  const logs = [];
  let status = {
    state: "missing",
    starting: false,
    runtimeError: false,
    totalBytes: 3_246_098_293,
    downloadedBytes: 0,
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getLocalCleanupStatus: async () => status,
        downloadLocalCleanup: async () => {
          throw new Error(technical);
        },
        chatgptStatus: async () => ({ signedIn: true, email: "me@example.com" }),
        getLogLevel: async () => "info",
        log: async (entry) => logs.push(entry),
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-local-cleanup-card-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: LocalCleanupSettings } = await vite.ssrLoadModule(
    "/components/settings/LocalCleanupSettings.tsx"
  );

  const container = installInteractiveDom(t);
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(LocalCleanupSettings)));
  const download = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("localCleanup.download")
  );
  await React.act(async () => download.dispatchEvent({ type: "click", bubbles: true }));
  assert.match(container.textContent, /common\.errorSeeLogs/);
  assert.doesNotMatch(container.textContent, /terminated/, "no technical error in the UI");
  assert.ok(
    logs.some((entry) => JSON.stringify(entry.meta).includes("terminated")),
    "the technical error goes to Logs"
  );

  // A failure the main process remembers (status.error) also stays out of the UI.
  status = { ...status, state: "error", error: "terminated" };
  await React.act(async () => {
    root.unmount();
    root = createRoot(container);
  });
  await React.act(async () => root.render(React.createElement(LocalCleanupSettings)));
  assert.match(container.textContent, /localCleanup\.paused/);
  assert.doesNotMatch(container.textContent, /terminated/);
});
