const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

const targets = [
  { id: "a", name: "A" },
  { id: "b", name: "B" },
];
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Runs the bridge of the document as the frame would. sent has what the page sent to the app.
function openDocument(srcDoc, { height = 100 } = {}) {
  const script = srcDoc.match(/<script>([\s\S]*?)<\/script>/)[1];
  const sent = [];
  const listeners = {};
  const parent = { postMessage: (message) => sent.push(structuredClone(message)) };
  const observed = [];
  const page = {
    parent,
    document: { documentElement: { getBoundingClientRect: () => ({ height }) } },
    addEventListener: (name, listener) => (listeners[name] = listener),
    ResizeObserver: class {
      constructor(run) {
        observed.push(run);
      }
      observe() {}
    },
  };
  page.window = page;
  vm.runInNewContext(script, page);
  return {
    plugin: page.plugin,
    sent,
    load: () => listeners.DOMContentLoaded(),
    resize: () => observed.forEach((run) => run()),
    receive: (data, source = parent) => listeners.message({ source, data }),
  };
}

test("a plugin's page and the app talk only through the messages of its frame", async (t) => {
  let root = null;
  t.after(() => root && React.act(async () => root.unmount())); // first: before globals go
  const listeners = {};
  const themes = [];
  let onTarget = null;
  const api = {
    getPluginPage: t.mock.fn(async () => ({ html: "<b>My page</b>", targets, chosen: "a" })),
    choosePluginTarget: t.mock.fn(async () => {}),
    callPluginPage: t.mock.fn(async (_id, message) => ({ result: message })),
    onPluginTarget: (callback) => {
      onTarget = callback;
      return () => (onTarget = null);
    },
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      addEventListener: (name, listener) => (listeners[name] = listener),
      removeEventListener: (name) => delete listeners[name],
    },
  });
  globalThis.MutationObserver = class {
    constructor(run) {
      this.run = run;
    }
    observe() {
      themes.push(this.run);
    }
    disconnect() {
      themes.splice(themes.indexOf(this.run), 1);
    }
  };
  let color = "#2a1e16";
  globalThis.getComputedStyle = () => ({
    getPropertyValue: (name) => (name === "--color-foreground" ? color : "#fff"),
  });
  t.after(() => {
    delete globalThis.MutationObserver;
    delete globalThis.getComputedStyle;
  });
  const vite = await createRendererServer(t, { cachePrefix: "only-whispers-plugin-page-" });
  const { default: PluginPage } = await vite.ssrLoadModule("/components/settings/PluginPage.tsx");
  const container = installInteractiveDom(t);
  let dark = false;
  globalThis.document.documentElement.lang = "de";
  globalThis.document.documentElement.classList = { contains: (name) => name === "dark" && dark };
  root = createRoot(container);
  const open = () =>
    React.act(async () => {
      root.render(React.createElement(PluginPage, { id: "t3code", name: "T3 Code" }));
      await settle();
    });
  const frame = () => container.querySelector("iframe");
  const srcDoc = () => frame().getAttribute("srcDoc");
  // The frame's window. toPage has what the app sent to it.
  const toPage = [];
  const frameWindow = { postMessage: (message) => toPage.push(message) };
  const fromPage = (data, source = frameWindow) =>
    React.act(async () => {
      await listeners.message({ source, data });
      await settle();
    });

  await t.test("the page is in a closed frame, with the rule before everything else", async () => {
    await open();
    frame().contentWindow = frameWindow;
    assert.equal(frame().getAttribute("sandbox"), "allow-scripts");
    assert.equal(frame().getAttribute("title"), "T3 Code");
    const [start, rule, , , , ...rest] = srcDoc().split("\n");
    assert.equal(start, '<!doctype html><html lang="de" class="">');
    assert.match(rule, /^<meta http-equiv="Content-Security-Policy" content="default-src 'none'; /);
    assert.doesNotMatch(rule, /https?:|file:|\*|'self'|connect-src|frame-src/);
    assert.match(rest.join("\n"), /<b>My page<\/b>$/);
    assert.match(srcDoc(), /--color-foreground: #2a1e16;/);
    assert.doesNotMatch(srcDoc(), /\.floating-surface/);
    assert.match(srcDoc(), /src: url\("?data:font\/woff2;base64,/, "the frame cannot load a font");
  });

  await t.test("the page gets the targets when it is ready and at each change", async () => {
    await fromPage({ type: "ready" });
    assert.deepEqual(toPage.splice(0), [{ type: "targets", targets, chosen: "a" }]);
    const change = { id: "t3code", targets, target: targets[1] };
    onTarget({ ...change, id: "another" });
    assert.deepEqual(toPage, []);
    onTarget(change);
    assert.deepEqual(toPage.splice(0), [{ type: "targets", targets, chosen: "b" }]);
    await fromPage({ type: "ready" });
    assert.equal(toPage.splice(0)[0].chosen, "b", "the page can load again");
  });

  await t.test("the page picks a target and calls the plugin", async () => {
    await fromPage({ type: "choose", id: "a" });
    assert.deepEqual(api.choosePluginTarget.mock.calls[0].arguments, ["t3code", "a"]);
    await fromPage({ type: "call", id: 7, message: { type: "search" } });
    assert.deepEqual(api.callPluginPage.mock.calls[0].arguments, ["t3code", { type: "search" }]);
    assert.deepEqual(toPage.splice(0), [{ type: "answer", id: 7, result: { type: "search" } }]);

    api.callPluginPage.mock.mockImplementation(async () => {
      throw new Error("Cannot send this.");
    });
    await fromPage({ type: "call", id: 8 });
    assert.deepEqual(toPage.splice(0), [
      { type: "answer", id: 8, error: "Error: Cannot send this." },
    ]);
    api.callPluginPage.mock.mockImplementation(async () => null);
    await fromPage({ type: "call", id: 9 });
    assert.deepEqual(toPage, [], "the plugin is off");
  });

  await t.test("the frame is as high as the page, so it has no scroll bar", async () => {
    await fromPage({ type: "height", height: 200 });
    assert.equal(frame().style.height, "200px");
    await fromPage({ type: "height", height: 900 });
    assert.equal(frame().style.height, "900px");
    await fromPage({ type: "height", height: { toString: 1 } });
    assert.equal(frame().style.height, "900px", "a wrong one cannot break Settings");
    await fromPage({ type: "menu", fromApp: true, menu: { top: 0, bottom: 900, height: 190 } });
    assert.equal(frame().style.height, "900px", "a plugin cannot give itself a floating list");
    assert.ok(!frame().style.position);
  });

  await t.test("a message from another window or frame counts as nothing", async () => {
    const before = [api.choosePluginTarget, api.callPluginPage].map((fn) => fn.mock.callCount());
    for (const source of [{ postMessage() {} }, globalThis.window, null]) {
      for (const data of [
        { type: "ready" },
        { type: "choose", id: "a" },
        { type: "call", id: 1, message: "x" },
        { type: "height", height: 10 },
      ])
        await fromPage(data, source);
    }
    await fromPage(null);
    assert.deepEqual(toPage, []);
    assert.equal(frame().style.height, "900px");
    assert.deepEqual(
      [api.choosePluginTarget, api.callPluginPage].map((fn) => fn.mock.callCount()),
      before
    );
  });

  await t.test("a new theme gives the page the new colors", async () => {
    color = "#f1e6d3";
    dark = true;
    await React.act(async () => themes.forEach((run) => run()));
    assert.match(srcDoc(), /--color-foreground: #f1e6d3;/);
    assert.match(srcDoc(), /^<!doctype html><html lang="de" class="dark">/);
  });

  await t.test("window.plugin gives the targets and the answers to the page", async () => {
    const page = openDocument(srcDoc(), { height: 99.2 });
    assert.deepEqual(page.sent.splice(0), [{ type: "ready" }]);
    const early = [];
    const late = [];
    page.plugin.onTargets((now) => early.push(now.chosen));
    page.receive({ type: "targets", targets, chosen: "a" });
    page.plugin.onTargets((now) => late.push(now.chosen));
    page.receive({ type: "targets", targets, chosen: "b" });
    assert.deepEqual(
      [early, late],
      [
        ["a", "b"],
        ["a", "b"],
      ]
    );

    page.plugin.choose("b");
    assert.deepEqual(page.sent.splice(0), [{ type: "choose", id: "b" }]);
    const good = page.plugin.call("one");
    const bad = page.plugin.call("two");
    const [first, second] = page.sent.splice(0);
    assert.deepEqual([first.type, first.message, second.message], ["call", "one", "two"]);
    page.receive({ type: "answer", id: first.id, result: "stolen" }, {});
    page.receive({ type: "answer", id: second.id, error: "No." });
    page.receive({ type: "answer", id: first.id, result: 1 });
    page.receive({ type: "answer", id: first.id, result: 2 });
    assert.equal(await good, 1);
    await assert.rejects(bad, /^Error: No\.$/);

    const again = openDocument(srcDoc());
    void again.plugin.call("one");
    assert.notEqual(again.sent.at(-1).id, first.id, "an old answer must not fit a new page");

    page.load();
    page.resize();
    assert.deepEqual(page.sent, [
      { type: "height", height: 100 },
      { type: "height", height: 100 },
    ]);
  });

  await t.test("only the list overlaps the rows, within the visible part of Settings", async () => {
    api.getPluginPage.mock.mockImplementation(async () => ({ html: "", fromApp: true, targets }));
    await React.act(async () => root.unmount());
    root = createRoot(container);
    await open();
    assert.match(srcDoc(), / data-floating>/);
    assert.match(srcDoc(), /\.floating-surface/);
    const el = frame();
    el.contentWindow = frameWindow;
    const row = el.parentNode;
    el.parentElement = row;
    let top = 120;
    row.getBoundingClientRect = () => ({ top });
    const pane = {
      getBoundingClientRect: () => ({ top: 100, bottom: 400 }),
      addEventListener: (name, listener) => (listeners[name] = listener),
      removeEventListener: (name) => delete listeners[name],
    };
    el.closest = () => pane;
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    t.after(() => delete globalThis.ResizeObserver);
    await fromPage({ type: "height", height: 98 });
    const menu = { top: 60, bottom: 98, height: 190 };
    await fromPage({ type: "menu", menu }, {});
    assert.equal(el.style.height, "98px", "another frame cannot open it");
    await fromPage({ type: "menu", menu });
    const edge = row.lastChild;
    assert.equal(edge.style.top, "98px");
    assert.equal(edge.style.height, "166px");
    assert.equal(el.style.height, "264px");
    assert.equal(row.style.height, "98px");
    assert.deepEqual(toPage.at(-1), { type: "place", up: false, size: 166 });
    top = 280;
    listeners.scroll();
    assert.equal(el.style.top, "-130px", "the first 60px cover saved chats");
    assert.equal(edge.style.top, "-130px");
    assert.equal(edge.style.height, "190px");
    assert.equal(el.style.height, "228px");
    assert.equal(row.style.height, "98px");
    assert.deepEqual(toPage.at(-1), { type: "place", up: true, size: 190 });
    await fromPage({ type: "menu", menu: null });
    assert.equal(row.lastChild, el);
    assert.equal(el.style.height, "98px");
    assert.ok(!el.style.top && !el.style.position && !listeners.scroll && !listeners.pointerdown);
  });

  await t.test("a closed page listens to nothing", async () => {
    await React.act(async () => root.unmount());
    root = null;
    assert.deepEqual([listeners.message, onTarget, themes.length], [undefined, null, 0]);
  });
});
