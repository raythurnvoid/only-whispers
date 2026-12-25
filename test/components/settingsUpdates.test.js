const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("opening Settings checks for updates and offers retry or restart", async (t) => {
  let root;
  t.after(() => root && React.act(async () => root.unmount()));
  const checks = [];
  let progress;
  let downloaded;
  let restarts = 0;
  let restart = null;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        checkForUpdates: () => {
          const request = Promise.withResolvers();
          checks.push(request);
          return request.promise;
        },
        onUpdateProgress: (listener) => {
          progress = listener;
          return () => {
            progress = null;
          };
        },
        onUpdateDownloaded: (listener) => {
          downloaded = listener;
          return () => {
            downloaded = null;
          };
        },
        installUpdate: () => {
          restarts += 1;
          return restart ? restart.promise : Promise.resolve(restarts > 1);
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "only-whispers-settings-updates-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key, args) => key + (args?.version ? " " + args.version : "") });`,
      "/ui/SidebarModal": `
        import { createElement, Fragment } from "react";
        export default function Modal({ children, sidebarItems, onSectionChange }) {
          return createElement(Fragment, null,
            sidebarItems.map(({ id }) =>
              createElement("button", { key: id, onClick: () => onSectionChange(id) }, id)
            ),
            children
          );
        }
      `,
      "/SettingsPage": "export default function Page({ activeSection }) { return activeSection; }",
    },
  });
  const { default: SettingsModal } = await vite.ssrLoadModule("/components/SettingsModal.tsx");
  const container = installInteractiveDom(t);
  root = createRoot(container);
  const open = (key, initialSection) =>
    React.act(async () => {
      root.render(
        React.createElement(SettingsModal, { key, initialSection, open: true, onOpenChange() {} })
      );
    });
  const click = (label) =>
    React.act(async () => {
      const button = container
        .querySelectorAll("button")
        .find((item) => item.textContent === label);
      assert.ok(button, label);
      button.dispatchEvent({ type: "click", bubbles: true });
    });
  const settle = (status) =>
    React.act(async () => {
      checks.at(-1).resolve({ status, currentVersion: "1.0.0" });
    });

  await open("linked", "speechToText");
  assert.equal(checks.length, 1, "even a named Settings link starts a check");
  assert.ok(container.textContent.endsWith("llms"));
  await open("normal");
  assert.equal(checks.length, 2);
  assert.match(container.textContent, /controlPanel.update.checking/);
  await settle("error");
  assert.match(container.textContent, /controlPanel.update.installed 1.0.0/);
  assert.match(container.textContent, /controlPanel.update.error/);
  await click("common.retry");
  assert.equal(checks.length, 3);
  await settle("current");
  assert.match(container.textContent, /controlPanel.update.current/);

  await click("hotkeys");
  assert.equal(checks.length, 3, "leaving General does not check");
  await click("general");
  assert.equal(checks.length, 4, "returning to General checks immediately");
  assert.match(container.textContent, /controlPanel.update.checking/);
  await settle("current");

  await click("controlPanel.update.check");
  const update = { status: "downloading", currentVersion: "1.0.0", updateVersion: "1.1.0" };
  await React.act(async () => progress?.(update));
  assert.match(container.textContent, /controlPanel.update.downloading 1.1.0/);
  assert.doesNotMatch(container.textContent, /controlPanel.update.check/);
  assert.doesNotMatch(container.textContent, /%/, "wait for a real percentage");
  await React.act(async () => progress({ ...update, percent: 42 }));
  assert.match(container.textContent, /42%/);
  assert.equal(container.querySelector("progress").getAttribute("value"), "42");
  await settle("downloadError");
  assert.match(container.textContent, /controlPanel.update.downloadError/);
  assert.equal(container.querySelectorAll("progress").length, 0);
  await click("common.retry");
  await React.act(async () => progress({ ...update, status: "preparing" }));
  assert.match(container.textContent, /controlPanel.update.preparing 1.1.0/);
  assert.doesNotMatch(container.textContent, /controlPanel.update.restart/);
  await React.act(async () => downloaded({ version: "1.1.0" }));
  await settle("current"); // An older check must not hide the downloaded update.
  assert.match(container.textContent, /controlPanel.update.readyTitleVersion 1.1.0/);
  await click("controlPanel.update.restart");
  assert.match(container.textContent, /controlPanel.update.installError/);
  await click("controlPanel.update.restart");
  assert.match(container.textContent, /controlPanel.update.restarting/);
  assert.equal(restarts, 2);

  // A newer release replaces the ready one: show its download, then it.
  await React.act(async () => progress({ ...update, updateVersion: "1.2.0" }));
  assert.match(container.textContent, /controlPanel.update.downloading 1.2.0/);
  await React.act(async () => downloaded({ version: "1.2.0" }));
  assert.match(container.textContent, /controlPanel.update.readyTitleVersion 1.2.0/);

  // Restart finds a newer release, and its download fails: say that, not "could not restart".
  await open("restart");
  await React.act(async () => downloaded({ version: "1.2.0" }));
  restart = Promise.withResolvers();
  await click("controlPanel.update.restart");
  await React.act(async () => progress({ ...update, updateVersion: "1.3.0", percent: 5 }));
  assert.match(container.textContent, /controlPanel.update.downloading 1.3.0/);
  await React.act(async () => {
    progress({ status: "downloadError", currentVersion: "1.0.0" });
    restart.resolve(false);
  });
  assert.match(container.textContent, /controlPanel.update.downloadError/);
  assert.doesNotMatch(container.textContent, /controlPanel.update.installError/);
  await click("common.retry");
  await React.act(async () => progress({ ...update, updateVersion: "1.3.0" }));
  await React.act(async () => downloaded({ version: "1.3.0" }));
  assert.match(container.textContent, /controlPanel.update.readyTitleVersion 1.3.0/);

  for (const status of ["dev", "unsupported"]) {
    await open(status);
    await settle(status);
    assert.ok(container.textContent.includes("controlPanel.update." + status));
    assert.equal(container.querySelectorAll("button").length, 5, "only the tab buttons remain");
  }
});
