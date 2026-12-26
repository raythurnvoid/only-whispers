const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

const HOTKEY = {
  id: "talk",
  title: "Talk to the agent",
  type: "dictation",
  key: "",
  isPressOnly: false,
};
const row = (changes) => ({
  id: "t3code",
  name: "T3 Code",
  description: "Talk to an agent.",
  on: false,
  hotkeys: [],
  page: false,
  problem: null,
  ...changes,
});

test("Settings lists the plugins, turns them on and off and sets their hotkeys", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  let rows = [];
  let onFocus = null;
  const api = {
    getPlugins: t.mock.fn(async () => rows),
    turnOnPlugin: t.mock.fn(async () => {}),
    turnOffPlugin: t.mock.fn(async () => {}),
    setPluginHotkey: t.mock.fn(async () => ({ success: true })),
    openPluginsFolder: t.mock.fn(async () => {}),
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      __activationMode: "push",
      __platform: "win32",
      __commits: [],
      addEventListener: (name, listener) => name === "focus" && (onFocus = listener),
      removeEventListener: (name) => name === "focus" && (onFocus = null),
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-plugins-section-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key, values) => [key, ...Object.values(values || {})].join(" ").trim();
        export const useTranslation = () => ({ t });
      `,
      "/stores/settingsStore": `export const useSettingsStore = (pick) =>
        pick({ activationMode: window.__activationMode });`,
      "/utils/platform":
        "export const getPlatform = () => window.__platform; export const getCachedPlatform = getPlatform;",
      "/PluginPage": `import { createElement } from "react";
        export default ({ id, name }) => createElement("i", null, "page:" + id + ":" + name);`,
      // Two buttons in place of the key capture.
      "/ui/HotkeyListInput": `import { createElement, Fragment } from "react";
        export function HotkeyListInput({ value, onChange, onClear, validate, disabled }) {
          const commit = async (work) => window.__commits.push(await work());
          return createElement(Fragment, null,
            createElement("button", { disabled, onClick: () => commit(() => onChange("F21")) },
              "key:" + value),
            createElement("button", { disabled, onClick: () => commit(onClear) }, "clear"),
            createElement("i", null, "check:" + validate("F21"))
          );
        }`,
    },
  });
  const { default: PluginsSection } = await vite.ssrLoadModule(
    "/components/settings/PluginsSection.tsx"
  );
  const container = installInteractiveDom(t);
  root = createRoot(container);
  let mounts = 0;
  const open = () =>
    React.act(async () => root.render(React.createElement(PluginsSection, { key: ++mounts })));
  const buttons = () => container.querySelectorAll("button");
  const turnButton = () => buttons()[1];
  const isDisabled = (button) => button.getAttribute("disabled") !== null;
  const labels = () => buttons().map((button) => button.textContent);
  const click = (label, detail = 1) =>
    React.act(async () => {
      const button = buttons().find((item) => item.textContent === label);
      assert.ok(button, label);
      button.dispatchEvent({ type: "click", bubbles: true, detail });
    });
  const alerts = () =>
    container
      .querySelectorAll("[role]")
      .filter((item) => item.getAttribute("role") === "alert")
      .map((item) => item.textContent);

  await t.test("the button opens the plugins folder", async () => {
    await open();
    assert.doesNotMatch(container.textContent, /plugins\.description/);
    await click("plugins.openFolder");
    assert.equal(api.openPluginsFolder.mock.callCount(), 1);
  });

  await t.test("a folder copied in the meantime shows when the window gets the focus", async () => {
    rows = [row()];
    await React.act(async () => onFocus());
    assert.match(container.textContent, /T3 CodeTalk to an agent\./);
    assert.deepEqual(labels(), ["plugins.openFolder", "plugins.turnOn"]);
  });

  await t.test("Turn on waits for the dialog and then shows the hotkeys", async () => {
    const dialog = Promise.withResolvers();
    api.turnOnPlugin = t.mock.fn(() => dialog.promise);
    await click("plugins.turnOn");
    assert.deepEqual(api.turnOnPlugin.mock.calls[0].arguments, ["t3code"]);
    assert.ok(isDisabled(turnButton()), "no second click");
    rows = [row({ on: true, hotkeys: [HOTKEY] })];
    await React.act(async () => dialog.resolve());
    assert.match(container.textContent, /Talk to the agent/);
    assert.match(container.textContent, /check:null/, "F21 is a good key");
    assert.deepEqual(labels(), ["plugins.openFolder", "plugins.turnOff", "key:", "clear"]);
    assert.ok(!isDisabled(turnButton()));
  });

  await t.test("a hotkey is saved, refused with a reason, and cleared", async () => {
    const commits = globalThis.window.__commits;
    rows = [row({ on: true, hotkeys: [{ ...HOTKEY, key: "F21" }] })];
    await click("key:");
    assert.deepEqual(api.setPluginHotkey.mock.calls[0].arguments, ["t3code", "talk", "F21"]);
    assert.ok(labels().includes("key:F21"));
    assert.doesNotMatch(container.textContent, /plugins\.pressToStop/, "Hold works on Windows");

    api.setPluginHotkey = async () => ({ success: false, message: "Already used." });
    await click("key:F21");
    assert.deepEqual(alerts(), ["Already used."]);
    const before = rows;
    rows = [row({ problem: { code: "changed" } })];
    await React.act(async () => onFocus());
    assert.deepEqual(alerts(), ["plugins.problems.changed"], "the newer problem");
    rows = before;
    await React.act(async () => onFocus());
    await click("key:F21");
    assert.deepEqual(alerts(), ["Already used."]);

    api.setPluginHotkey = async () => {
      throw new Error("Error invoking remote method");
    };
    await click("key:F21");
    assert.deepEqual(alerts(), ["common.errorSeeLogs"]);

    api.setPluginHotkey = t.mock.fn(async () => ({ success: true }));
    await click("clear");
    assert.deepEqual(api.setPluginHotkey.mock.calls[0].arguments, ["t3code", "talk", ""]);
    assert.deepEqual(alerts(), [], "a good change removes the old error");
    assert.deepEqual(commits, [true, false, false, false, true], "false puts the old key back");
  });

  await t.test("a plugin with a page shows it above the hotkeys", async () => {
    assert.doesNotMatch(container.textContent, /page:/);
    rows = [row({ on: true, hotkeys: [HOTKEY], page: true })];
    await React.act(async () => onFocus());
    assert.match(container.textContent, /page:t3code:T3 Code.*Talk to the agent/);
  });

  await t.test("Turn off", async () => {
    rows = [row()];
    await click("plugins.turnOff");
    assert.deepEqual(api.turnOffPlugin.mock.calls[0].arguments, ["t3code"]);
    assert.ok(labels().includes("plugins.turnOn"));
    const count = api.turnOnPlugin.mock.callCount();
    await click("plugins.turnOn", 2);
    assert.equal(
      api.turnOnPlugin.mock.callCount(),
      count,
      "a double click does not turn it on again"
    );
  });

  await t.test("each problem has its line, and a bad plugin has no Turn on", async () => {
    const cases = [
      [{ code: "manifest", detail: "No name." }, "plugins.problems.manifest No name.", false],
      [{ code: "newer", detail: '"api" is 2.' }, /^plugins\.problems\.newer/, false],
      [{ code: "changed" }, "plugins.problems.changed", true],
      [{ code: "failed", detail: "Write data/settings.json." }, "Write data/settings.json.", true],
    ];
    for (const [problem, text, canTurnOn] of cases) {
      rows = [row({ problem })];
      await open();
      assert.equal(alerts().length, 1);
      if (text instanceof RegExp) assert.match(alerts()[0], text);
      else assert.equal(alerts()[0], text);
      assert.equal(labels().includes("plugins.turnOn"), canTurnOn, problem.code);
    }
  });

  await t.test("the note about press to start shows only where Hold cannot work", async () => {
    const shows = async ({ platform = "win32", mode = "push", ...hotkey }) => {
      rows = [row({ on: true, hotkeys: [{ ...HOTKEY, ...hotkey }] })];
      globalThis.window.__activationMode = mode;
      globalThis.window.__platform = platform;
      await open();
      return container.textContent.includes("plugins.pressToStop");
    };
    assert.equal(await shows({ key: "F21" }), false);
    // On GNOME, KDE and Hyprland the main process knows it.
    const linux = { platform: "linux", key: "Alt+R" };
    assert.equal(await shows(linux), false);
    assert.equal(await shows({ ...linux, isPressOnly: true }), true);
    assert.equal(await shows({ ...linux, isPressOnly: true, key: "" }), false, "no key yet");
    const next = { ...linux, isPressOnly: true, type: "next-target" };
    assert.equal(await shows(next), false, "it stops nothing");
    assert.equal(await shows({ ...linux, isPressOnly: true, mode: "tap" }), false);
    for (const key of ["Command+J", "GLOBE", "Fn", "RightOption", "MouseButton4"])
      assert.equal(await shows({ key, platform: "darwin" }), false, key);
    // The last one is the arrow key.
    for (const key of ["F8", "Right"])
      assert.equal(await shows({ key, platform: "darwin" }), true, key);
  });
});
