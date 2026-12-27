const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const React = require("react");
const { deferred } = require("../helpers/harness/deferred");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

function setup(t, api, initialStorage) {
  let root;
  t.after(() => root && React.act(async () => root.unmount()));
  const events = new EventEmitter();
  const listen = (name) => (callback) => {
    events.on(name, callback);
    return () => events.off(name, callback);
  };
  const { storage } = installBrowserGlobals(t, {
    initialStorage,
    window: {
      location: { search: "?panel=true" },
      addEventListener: events.on.bind(events),
      removeEventListener: events.off.bind(events),
      electronAPI: {
        onDictionaryUpdated: listen("words"),
        onTranscriptionAdded: listen("added"),
        onTranscriptionDeleted: listen("deleted"),
        onTranscriptionUpdated: listen("updated"),
        onTranscriptionsCleared: listen("cleared"),
        ...api,
      },
    },
  });
  const container = installInteractiveDom(t);
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  return {
    container,
    storage,
    mount: (element) => React.act(async () => root.render(element)),
    send: (event, data) => React.act(async () => events.emit(event, data)),
  };
}

async function home(t, getTranscriptionSnapshot) {
  const { mount, send } = setup(t, { getTranscriptionSnapshot });
  const vite = await createRendererServer(t);
  const store = await vite.ssrLoadModule("/stores/transcriptionStore.ts");
  const view = {};
  function Home() {
    view.rows = store.useTranscriptions();
    view.discarded = store.useShowDiscarded();
    return null;
  }
  await store.initializeTranscriptions();
  await mount(React.createElement(Home));
  return { view, store, send };
}

test("Home ignores a late read, an old add and a duplicate delete", async (t) => {
  const row = { id: 8, desktop_rev: 1, text: "Blue" };
  const added = { id: 9, desktop_rev: 1, text: "Green" };
  let snapshot = { revision: "8", transcriptions: [row] };
  let reads = 0;
  const { view, store, send } = await home(t, async () => {
    reads++;
    return snapshot;
  });
  const late = deferred();
  snapshot = late.promise;
  await send("added", { ...added, revision: "9" });
  snapshot = { revision: "10", transcriptions: [added] };
  await send("deleted", { id: 8, revision: "10" });
  assert.deepEqual(view.rows, [added], "the delete refreshes Home");
  await React.act(async () => late.resolve({ revision: "9", transcriptions: [added, row] }));
  await send("added", { ...row, revision: "8" });
  await send("deleted", { id: 8, revision: "10" });
  assert.equal(reads, 3, "old and duplicate events need no new read");
  assert.equal(store.historyRevision(), "10");
  assert.deepEqual(view.rows, [added], "the old read cannot bring the row back");
});

test("Home follows the last Show discarded choice even when revisions tie", async (t) => {
  const late = deferred();
  const hidden = { revision: "4", transcriptions: [] };
  const discarded = { id: 2, status: "discarded", desktop_rev: 1 };
  const { view, store, send } = await home(t, async (_limit, show) =>
    show ? late.promise : hidden
  );
  const pending = store.initializeTranscriptions(50, true);
  await React.act(async () => store.initializeTranscriptions(50, false));
  await React.act(async () => {
    late.resolve({ revision: "4", transcriptions: [discarded] });
    await pending;
  });
  assert.equal(view.discarded, false, "an older reply must not turn Show back on");
  assert.deepEqual(view.rows, []);
  await send("focus");
  assert.deepEqual(view.rows, [], "focus keeps the chosen mode");
  await React.act(async () => store.initializeTranscriptions(50, true));
  assert.deepEqual(view.rows, [discarded], "a fresh Show at the same revision still works");
});

test("Home refreshes on recovery and focus, and ignores a late edit reply", async (t) => {
  let snapshot = { revision: "1", transcriptions: [] };
  const { view, store, send } = await home(t, async () => snapshot);
  const recovered = { id: 2, desktop_rev: 2, text: "Recovered" };
  snapshot = { revision: "3", transcriptions: [recovered] };
  await send("updated", { ...recovered, revision: "3" });
  assert.deepEqual(view.rows, [recovered], "a recovered row joins the ordinary list");
  const edited = { ...recovered, desktop_rev: 3, text: "Edited on the phone" };
  snapshot = { revision: "4", transcriptions: [edited] };
  await send("focus");
  assert.equal(view.rows[0].text, edited.text, "focus picks up a missed change");
  await React.act(async () => store.updateTranscription(recovered));
  assert.equal(view.rows[0].text, edited.text, "a late save cannot undo the newer edit");
  snapshot = { revision: "5", transcriptions: [] };
  await send("cleared", { revision: "5", cleared: 1 });
  assert.deepEqual(view.rows, []);
});

test("two windows keep an empty Dictionary after late reads and writes", async (t) => {
  const startup = deferred();
  const saved = deferred();
  const writes = [];
  let reads = 0;
  const empty = { words: [], d: "10" };
  const { mount, send, storage } = setup(
    t,
    {
      getDictionary: async () => (++reads === 1 ? startup.promise : empty),
      applyDictionaryChanges: (changes) => {
        writes.push(changes);
        return saved.promise;
      },
    },
    { customDictionary: '["Blue"]' }
  );
  // The pill and the panel share storage, but have separate stores and subscriptions.
  const stores = [];
  const providers = [];
  for (const key of ["pill", "panel"]) {
    const vite = await createRendererServer(t);
    const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
    const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
    stores.push(useSettingsStore);
    providers.push(React.createElement(SettingsProvider, { key }));
  }
  const words = () => stores.map((store) => store.getState().customDictionary);
  await mount(React.createElement(React.Fragment, null, providers));
  assert.equal(reads, 2);
  assert.deepEqual(words()[1], [], "the empty database wins over a stale cache at startup");
  await send("words", empty);
  await React.act(async () => startup.resolve({ words: ["Blue"], d: "9" }));
  await send("storage", { key: "customDictionary", storageArea: storage, newValue: '["Blue"]' });
  assert.deepEqual(words(), [[], []], "neither window restores the deleted word");
  assert.deepEqual(writes, [], "refresh never writes back to main");
  await send("words", { words: ["Mint"], d: "11" });
  assert.deepEqual(words(), [["Mint"], ["Mint"]], "both windows follow broadcasts");
  let pending;
  await React.act(async () => {
    pending = stores[1].getState().updateCustomDictionary({ add: ["Gold"] });
  });
  assert.deepEqual(writes, [{ add: ["Gold"], d: "11" }]);
  assert.deepEqual(words()[1], ["Mint"], "the panel waits for the saved words");
  await send("words", { words: [], d: "13" });
  await React.act(async () => {
    saved.resolve({ success: true, words: ["Mint", "Gold"], d: "12" });
    await pending;
  });
  assert.deepEqual(words(), [[], []], "a late save cannot reverse the newer clear");
  assert.equal(
    storage.getItem("customDictionary"),
    null,
    "no second full list in the browser cache"
  );
});

async function dictionary(t, applyDictionaryChanges) {
  const { container, mount, send } = setup(t, {
    getDictionary: async () => ({ words: ["Blue", "Green"], d: "1" }),
    applyDictionaryChanges,
  });
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next", "@radix-ui/react-dialog"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
      "@radix-ui/react-dialog": `
        export const Root = ({ open, children }) => open && children;
        const Box = ({ children }) => children;
        export { Box as Overlay, Box as Content, Box as Description, Box as Title,
          Box as Portal, Box as Close, Box as Trigger };
      `,
    },
  });
  const { default: DictionaryView } = await vite.ssrLoadModule("/components/DictionaryView.tsx");
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  await mount(
    React.createElement(
      SettingsProvider,
      null,
      React.createElement(ToastProvider, null, React.createElement(DictionaryView))
    )
  );
  const click = (label, row = container) => {
    const button = row
      .querySelectorAll("button")
      .find((el) => (el.getAttribute("aria-label") ?? el.textContent) === label);
    assert.ok(button, label);
    return React.act(async () => button.dispatchEvent({ type: "click", bubbles: true }));
  };
  const field = () => container.querySelector("input");
  const edit = async (word, draft) => {
    const row = container.querySelectorAll("li").find((el) => el.textContent === word);
    assert.ok(row, "the word is visible");
    await click("dictionary.editWord", row);
    await React.act(async () => {
      // The fake DOM has no default input type. React needs it to fire onChange.
      field().type = "text";
      field().value = draft;
      field().dispatchEvent({ type: "input", bubbles: true });
    });
  };
  const enter = () =>
    React.act(async () => field().dispatchEvent({ type: "keydown", key: "Enter", bubbles: true }));
  return { container, send, click, field, edit, enter };
}

test("a late rename reply leaves the next word's draft open", async (t) => {
  const reply = deferred();
  const writes = [];
  const page = await dictionary(t, (changes) => {
    writes.push(changes);
    return reply.promise;
  });
  await page.edit("Blue", "Azure");
  await page.enter();
  assert.deepEqual(writes, [{ add: ["Azure"], remove: ["Blue"], d: "1" }]);
  await page.edit("Green", "Mint");
  assert.equal(page.field()?.value, "Mint");
  await React.act(async () => reply.resolve({ success: true, words: ["Green", "Azure"], d: "2" }));
  assert.equal(page.field()?.value, "Mint", "saving Blue must not close the Green draft");
});

test("a removed word's draft stays gone if the spelling returns", async (t) => {
  const page = await dictionary(t);
  await page.edit("Blue", "Azure");
  await page.send("words", { words: ["Green"], d: "2" });
  assert.equal(page.container.querySelectorAll("input").length, 0);
  await page.send("words", { words: ["Green", "Blue"], d: "3" });
  assert.equal(page.container.querySelectorAll("input").length, 0, "the new Blue has no old draft");
});

test("a stale rename on blur can retry on Enter while the source word stays", async (t) => {
  const writes = [];
  const page = await dictionary(t, async (changes) => {
    writes.push(changes);
    return { success: false, words: ["Blue", "Green", "Mint"], d: "2" };
  });
  await page.edit("Blue", "Azure");
  await React.act(async () => page.field().dispatchEvent({ type: "focusout", bubbles: true }));
  assert.equal(page.field()?.value, "Azure");
  await page.enter();
  assert.deepEqual(writes.map((write) => write.d), ["1", "2"]);
  await page.send("words", { words: ["Navy", "Green", "Mint"], d: "3" });
  assert.equal(page.container.querySelectorAll("input").length, 0, "the phone renamed Blue");
});

test("rename and Clear use the revision from when each was opened", async (t) => {
  const writes = [];
  let current = { words: ["Blue", "Green", "Mint"], d: "2" };
  const page = await dictionary(t, async (changes) => {
    writes.push(changes);
    if (changes.d === current.d && changes.add) {
      const kept = current.words.filter((word) => !changes.remove.includes(word));
      current = { words: [...kept, ...changes.add], d: "4" };
      return { success: true, ...current };
    }
    return { success: false, ...current };
  });
  await page.edit("Blue", "Azure");
  await page.send("words", current);
  current = { words: [...current.words, "Red"], d: "3" };
  await page.enter();
  assert.deepEqual(writes[0], { add: ["Azure"], remove: ["Blue"], d: "1" });
  assert.equal(page.field()?.value, "Azure", "a conflict keeps the draft");
  assert.match(page.container.textContent, /Red/, "a rejected write also returns missed changes");
  await React.act(async () => page.field().dispatchEvent({ type: "focusout", bubbles: true }));
  assert.equal(writes.length, 1, "leaving the field does not retry the rejected rename");
  await page.enter();
  assert.deepEqual(writes[1], { add: ["Azure"], remove: ["Blue"], d: "3" });
  assert.equal(page.container.querySelectorAll("input").length, 0, "the retry saved the draft");
  assert.match(page.container.textContent, /Red/, "the phone addition stays after retry");
  await page.click("dictionary.clearAll");
  current = { words: [...current.words, "Gold"], d: "5" };
  await page.send("words", current);
  await page.click("Confirm");
  assert.equal(writes[2].d, "4", "Clear cannot use a revision the user never confirmed");
  assert.match(page.container.textContent, /Gold/, "the new word stays");
});
