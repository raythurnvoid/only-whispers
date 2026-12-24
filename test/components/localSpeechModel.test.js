const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("Speech shows one status line, and a button only when it helps", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let status;
  const download = t.mock.fn(async () => {
    throw new Error("terminated");
  });
  const electronAPI = { getLocalModelStatus: async () => status, downloadLocalModel: download };
  installBrowserGlobals(t, { initialStorage: { uiLanguage: "en" }, window: { electronAPI } });
  const vite = await createRendererServer(t);
  await vite.ssrLoadModule("/i18n.ts");
  const { default: LocalSpeechModel } = await vite.ssrLoadModule(
    "/components/settings/LocalSpeechModel.tsx"
  );
  const container = installInteractiveDom(t);
  root = createRoot(container);
  const ready = [];
  const onReadyChange = (value) => ready.push(value);
  const buttons = () => [...container.querySelectorAll("button")].map((b) => b.textContent);

  for (const [next, text, canDictate, action] of [
    [{ state: "downloading", percent: 42 }, "Downloading · 42%", false],
    [{ state: "starting" }, "Starting… This can take a few minutes the first time.", false],
    [{ state: "ready" }, "Ready", true],
    [{ state: "missing" }, "Starting… This can take a few minutes the first time.", false, false],
    [
      { state: "error", problem: "download" },
      "The download stopped. Check your internet connection.",
      false,
      true,
    ],
    [
      { state: "error", problem: "memory" },
      "Not enough free graphics memory. Close other apps, then try again.",
      false,
      true,
    ],
    [{ state: "error", problem: "runtime" }, "Something went wrong", false, true],
    // The old model still writes the text while the new one comes.
    [
      { state: "downloading", percent: 42, usable: true },
      "Ready. An update is downloading · 42%",
      true,
    ],
    [{ state: "starting", usable: true }, "Ready", true],
    [{ state: "error", problem: "runtime", usable: true }, "Ready", true, true],
  ]) {
    status = { usable: false, ...next };
    await React.act(async () =>
      root.render(
        React.createElement(LocalSpeechModel, {
          key: JSON.stringify(status),
          setup: true,
          onReadyChange,
        })
      )
    );
    assert.equal(container.querySelectorAll("p").at(-1).textContent, text);
    assert.equal(ready.at(-1), canDictate, text);
    assert.deepEqual(buttons(), action ? ["Try again"] : []);
    assert.equal(
      container.querySelectorAll("progress").length,
      next.state === "downloading" ? 1 : 0
    );
    assert.doesNotMatch(
      container.textContent,
      /Parakeet|Kiita|Nano|CPU|GPU|CUDA|Q5|NVIDIA/,
      "no technical words"
    );
    assert.doesNotMatch(container.textContent, /Logs/, "Logs is out of reach");
  }
  assert.equal(container.querySelectorAll("[data-active]").length, 0, "no badge in the setup");
  await React.act(async () =>
    container.querySelectorAll("button")[0].dispatchEvent({ type: "click", bubbles: true })
  );
  assert.equal(download.mock.callCount(), 1);
  assert.doesNotMatch(container.textContent, /terminated/, "no technical error in the UI");

  // Settings names the model and says what it does now. "Try again" is only there
  // when the app does not try again by itself with the next dictation.
  const STOPPED = "The download stopped. Check your internet connection. Details are in Logs.";
  for (const [next, name, badge, text, action, backup] of [
    [{ state: "ready" }, "Kiita", "In use", "On this computer"],
    [
      { state: "ready" },
      "Kiita",
      "Backup",
      "On this computer. Takes over when Voxtral can't answer.",
      false,
      true,
    ],
    [{ state: "downloading", percent: 42 }, "Kiita", "Not ready yet", "Downloading · 42%"],
    [{ state: "error", problem: "download" }, "Kiita", "Off for now", STOPPED, true],
    [{ state: "error", problem: "memory" }, "Kiita", "Off for now", /^Not enough/],
    [
      { state: "error", problem: "runtime", retries: false },
      "Kiita",
      "Off for now",
      /^Speech/,
      true,
    ],
    [
      { state: "error", problem: "runtime" },
      "Kiita",
      "Off for now",
      "Speech is not working. Details are in Logs.",
    ],
    [
      { state: "error", problem: "runtime", usable: true, provider: "parakeet", retries: false },
      "Parakeet",
      "In use",
      "Ready. The update stopped. Details are in Logs.",
      true,
    ],
  ]) {
    status = { usable: false, provider: "kiita", retries: true, ...next };
    await React.act(async () =>
      root.render(
        React.createElement(LocalSpeechModel, {
          key: JSON.stringify([status, backup]),
          backup,
        })
      )
    );
    const [title, line] = [...container.querySelectorAll("p")].map((p) => p.textContent);
    assert.equal(title, name);
    if (typeof text === "string") assert.equal(line, text);
    else assert.match(line, text);
    assert.equal(container.querySelector("[data-active]").textContent, badge);
    assert.deepEqual(buttons(), action ? ["Try again"] : [], line);
  }
});
