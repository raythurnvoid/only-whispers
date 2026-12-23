const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("a newer release replaces the update toast instead of adding a second one", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  let sendUpdate = null;
  let sendProgress = null;
  const installs = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getDownloadedUpdate: async () => "1.2.0",
        onUpdateDownloaded: (callback) => {
          sendUpdate = callback;
          return () => {};
        },
        onUpdateProgress: (callback) => {
          sendProgress = callback;
          return () => {};
        },
        installUpdate: () => {
          installs.push(Promise.withResolvers());
          return installs.at(-1).promise;
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-update-toast-" });
  const { useUpdateReadyToast } = await vite.ssrLoadModule("/hooks/useUpdateReadyToast.ts");

  // A small stand-in for the toast list: ids in, titles out.
  const open = new Map();
  let nextId = 0;
  const toast = (props) => {
    const id = `toast-${++nextId}`;
    open.set(id, props);
    return id;
  };
  const dismiss = (id) => {
    open.get(id)?.onClose?.();
    open.delete(id);
  };
  const titles = () => [...open.values()].map((props) => props.title);
  const tr = (key, params) => (params ? `${key} ${params.version}` : key);

  function Harness() {
    useUpdateReadyToast({ toast, dismiss, t: tr });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  // An update downloaded before the window opened shows at once.
  assert.deepEqual(
    [...open.values()].map((props) => props.title),
    ["controlPanel.update.readyTitle"]
  );

  await React.act(async () => sendUpdate({ version: "1.3.0" }));
  await React.act(async () => sendUpdate({ version: "1.4.0" }));
  assert.deepEqual(
    [...open.values()].map((props) => props.title),
    ["controlPanel.update.readyTitle"]
  );
  assert.deepEqual([...open.keys()], ["toast-3"], "each download replaces the open toast");

  // After the user closes it, the next release shows a new toast.
  dismiss([...open.keys()][0]);
  await React.act(async () => sendUpdate({ version: "1.5.0" }));
  assert.deepEqual(
    [...open.values()].map((props) => props.title),
    ["controlPanel.update.readyTitle"]
  );

  // A newer release takes the offer away until it is ready.
  const downloading = (percent) => ({ status: "downloading", updateVersion: "1.6.0", percent });
  await React.act(async () => sendProgress(downloading()));
  assert.deepEqual(titles(), [], "no offer of the older update during the download");
  await React.act(async () => sendUpdate({ version: "1.6.0" }));
  assert.deepEqual(titles(), ["controlPanel.update.readyTitle"]);

  // A click that finds a newer release says so, once, and can be tried again.
  const click = () =>
    React.act(async () => {
      const [id, props] = [...open][0];
      dismiss(id);
      props.actions[0].onClick();
    });
  const closing = [...open.values()][0];
  await click();
  await React.act(async () => {
    closing.onClose();
    closing.actions[0].onClick();
  });
  assert.deepEqual(titles(), ["controlPanel.update.restarting"], "a second press adds nothing");
  assert.equal(installs.length, 1);
  await React.act(async () => sendProgress(downloading()));
  assert.deepEqual(titles(), ["controlPanel.update.newerTitle"]);
  dismiss([...open.keys()][0]);
  await React.act(async () => sendProgress(downloading(50)));
  assert.deepEqual(titles(), [], "a closed card stays closed during the download");
  await React.act(async () => installs.at(-1).resolve(false));
  assert.deepEqual(titles(), ["controlPanel.update.downloadError"]);
  await click();
  assert.equal(installs.length, 2);
  await React.act(async () => sendProgress(downloading(10)));
  assert.deepEqual(titles(), ["controlPanel.update.newerTitle"], "also when it joins a download");
  await React.act(async () => sendUpdate({ version: "1.6.0" }));
  assert.deepEqual(titles(), ["controlPanel.update.restarting"], "the app restarts by itself now");
});
