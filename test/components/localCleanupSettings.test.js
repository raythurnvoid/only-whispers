const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("Cleanup shows one status line, recovery actions and who cleans up instead", async (t) => {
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
  const show = async (state, extra = {}, props = {}) => {
    status = {
      state,
      totalBytes: 3_875_783_477,
      downloadedBytes: 750_000_000,
      installedBytes: 4.55e9,
      ...extra,
    };
    await React.act(async () =>
      root.render(
        React.createElement(LocalCleanupSettings, { key: JSON.stringify(status), ...props })
      )
    );
    assert.equal(container.querySelectorAll('[role="switch"]').length, 0);
    assert.equal(container.querySelectorAll("[data-active]").length, 0, "no badge");
  };
  const buttons = () => [...container.querySelectorAll("button")].map((b) => b.textContent);
  const click = async () =>
    React.act(async () =>
      container.querySelectorAll("button")[0].dispatchEvent({ type: "click", bubbles: true })
    );

  await show("ready", { runtimeError: true, retrying: true });
  assert.match(container.textContent, /localCleanup\.restarting/);
  assert.deepEqual(buttons(), ["localCleanup.remove 4.6 GB"], "nothing for the user to do");

  await show("ready", { runtimeError: true, retrying: true, slow: false, problem: "memory" });
  assert.match(
    container.textContent,
    /localCleanup\.lowMemory/,
    "show available memory for new runtimes"
  );
  await show("ready", { runtimeError: true, retrying: true, problem: "memory" });
  assert.match(container.textContent, /localCleanup\.lowMemory/);
  assert.deepEqual(buttons(), ["localCleanup.remove 4.6 GB"]);

  await show("ready", { installedBytes: 3_106_738_272 });
  assert.deepEqual(buttons(), ["localCleanup.remove 3.1 GB"], "speech keeps the CUDA files");

  await show("ready", { starting: true });
  assert.match(container.textContent, /localSpeech\.starting/);
  await show("ready", { device: "Test NVIDIA", model: "qwen" });
  assert.match(container.textContent, /^Qwen 3\.5/, "after an update, until Gemma works");
  await show("ready", { device: "Test NVIDIA" });
  assert.match(container.textContent, /^Gemma 4settingsPage\.aiModels\.onThisComputer/);
  assert.doesNotMatch(container.textContent, /NVIDIA/);
  assert.deepEqual(buttons(), ["localCleanup.remove 4.6 GB"]);
  await click();
  assert.equal(remove.mock.callCount(), 1);
  assert.match(container.textContent, /localCleanup\.missing/);
  assert.deepEqual(buttons(), ["localCleanup.download 3.9 GB"]);
  await click();
  assert.match(container.textContent, /localSpeech\.downloading 19/);
  assert.equal(container.querySelectorAll("progress").length, 1);
  assert.deepEqual(buttons(), ["common.cancel"]);

  await show("error", { error: "terminated" });
  assert.match(container.textContent, /localSpeech\.downloadStopped/);
  assert.equal(container.querySelectorAll("progress").length, 1);
  assert.deepEqual(buttons(), ["common.tryAgain", "common.remove"]);
  await click();
  assert.equal(download.mock.callCount(), 2);
  await show("error", { error: "terminated", retrying: true });
  assert.match(container.textContent, /localCleanup\.restarting/);
  assert.deepEqual(buttons(), ["common.remove"], "the download starts again by itself");

  await show("missing", { unsupported: "gpu" });
  assert.equal(container.textContent, "", "no row on a computer that can't run it");
  await show("ready", { unsupported: "gpu" });
  assert.deepEqual(
    buttons(),
    ["localCleanup.remove 4.6 GB"],
    "the card is gone, the files are not"
  );
  await show("missing", { unsupported: "driver" });
  assert.match(container.textContent, /localCleanup\.oldDriver/);
  assert.deepEqual(buttons(), []);

  // The first setup shows a status only when it says something new, and nothing to remove.
  const onSetUpChange = t.mock.fn();
  const setUp = () => onSetUpChange.mock.calls.at(-1).arguments[0];
  const setup = { setup: true, onSetUpChange };
  await show("missing", { setup: 1 }, setup);
  assert.equal(container.textContent, "Gemma 4localCleanup.download 3.9 GB");
  assert.equal(setUp(), true, "the user is signed in");
  await React.act(async () => sendStatus({ signedIn: false }));
  assert.equal(setUp(), false);
  await click();
  assert.equal(container.textContent, "Gemma 4localSpeech.downloading 19");
  assert.equal(setUp(), true, "it does not wait for the end of the download");
  for (const [state, extra, text, done] of [
    ["ready", { device: "Test NVIDIA" }, "localSpeech.ready", true],
    ["ready", { starting: true }, "localSpeech.starting", true],
    ["ready", { runtimeError: true, retrying: true }, "localCleanup.restarting", true],
    ["error", { retrying: true }, "localCleanup.restarting", true],
    ["error", {}, "localSpeech.downloadStoppedShortcommon.tryAgain", false],
  ]) {
    await show(state, { ...extra, setup: 1 }, setup);
    await React.act(async () => sendStatus({ signedIn: false }));
    assert.equal(container.textContent, "Gemma 4" + text);
    assert.equal(setUp(), done, text);
  }
  await show("missing", { unsupported: "gpu", setup: 1 }, setup);
  assert.equal(setUp(), null, "nothing to set up on a computer that can't run it");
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
    totalBytes: 3_875_783_477,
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
  assert.match(container.textContent, /localCleanup\.missing.*common\.errorSeeLogs/);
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
  assert.match(container.textContent, /localSpeech\.downloadStopped/);
  assert.doesNotMatch(container.textContent, /terminated/);
});
