const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { otherChat, setupT3Plugin, until } = require("./harness/t3codePlugin");

const HTML = fs.readFileSync(
  path.join(__dirname, "../../examples/plugins/t3code/page.html"),
  "utf8"
);
const LINK = "https://app.t3.codes/threads/thread%3Ax?from=copy";

class FakeElement {
  children = [];
  value = "";
  own = "";
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  get textContent() {
    return this.own + this.children.map((child) => child.textContent).join(" | ");
  }
  set textContent(text) {
    this.own = text;
    this.children = [];
  }
  setAttribute() {}
  inView = false;
  scrollIntoView(options) {
    this.inView = options;
  }
}

// Runs the script of the real page.html with the real plugin and a fake T3 Code. The plugin has an
// empty list at first.
async function openPage(t, { chats = [], files = {}, modes = {} } = {}) {
  const plugin = await setupT3Plugin(t, files);
  plugin.world((world) => Object.assign(world, { chats, modes }));
  const ids = [...HTML.matchAll(/ id="([\w-]+)"/g)].map((match) => match[1]);
  const document = {
    documentElement: { hasAttribute: () => false },
    getElementById: (id) => elements.get(id) ?? buttons().find((button) => button.id === id),
    createElement() {
      const element = new FakeElement();
      element.focus = () => (document.activeElement = element);
      return element;
    },
  };
  const elements = new Map(ids.map((id) => [id, document.createElement()]));
  const buttons = () => elements.get("chats").children.flatMap(({ children }) => children);
  const [, script] = HTML.match(/<script>([\s\S]*)<\/script>/);
  const window = {};
  vm.runInNewContext(script, { document, window, setTimeout, plugin: plugin.bridge });

  const { chats: list, field, found, note, problem, again } = Object.fromEntries(elements);
  const texts = (element) => element.children.map((child) => child.textContent);
  const type = (text) => {
    field.value = text;
    field.oninput();
  };
  const press = (key, more) => field.onkeydown({ key, preventDefault() {}, ...more });
  const row = (name) =>
    list.children.find(({ children }) => children[0].textContent.startsWith(name));
  return {
    ...plugin,
    menu: elements.get("menu"),
    ...{ window, field, found, note, problem, again, texts, type, press, row },
    focused: () => document.activeElement,
    marked: () => found.children.find(({ ariaSelected }) => ariaSelected === "true").textContent,
    rows: () => texts(list),
    chosenRow: () =>
      list.children.find(({ className }) => className === "chat chosen")?.textContent,
    options: () => texts(found),
  };
}

const LOGIN = otherChat("mcp:a", { title: "Fix the login page" });
const LOGS = otherChat("mcp:b", { title: "Read the server logs", model: "gpt-6.1-mini" });
const LOGIN_ROW = "Fix the login page | codex · gpt-6.1 · full access";
const LOGS_ROW = "Read the server logs | codex · gpt-6.1-mini · full access";

// Four at a time, as in the other tests of this plugin.
describe("the page of the T3 Code plugin", { concurrency: 4 }, () => {
  it("shows the chats, picks one and takes one off the list", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS] });
    assert.doesNotMatch(HTML.split("<input")[0], /<p\b/);
    assert.match(HTML, /aria-label="Select a chat or paste a link"/);
    assert.match(HTML, /placeholder="Select a chat or paste a link…"/);
    assert.deepEqual(page.rows(), []);
    await page.pageSettled();
    page.type("LOG");
    const option = page.found.children[0];
    await page.pageSettled();
    assert.ok(page.found.children[0] === option, "a click on it is not lost");
    assert.deepEqual(page.options(), [LOGIN_ROW, LOGS_ROW]);
    assert.equal(
      page.found.children[0].children[0].dir,
      "auto",
      "a long Arabic or Hebrew name is cut at its end"
    );
    assert.equal(page.window.onresize, undefined, "opening does not scroll Settings");
    page.menu.scrollTop = 500;
    page.type("LoG");
    assert.equal(
      page.menu.scrollTop,
      0,
      "the first match stays visible when the results are the same"
    );
    page.type("logs");
    assert.equal(page.options().length, 1);
    page.found.children[0].onclick();
    assert.deepEqual([page.options(), page.field.value], [[], ""], "the list closes");
    assert.equal(page.note.textContent, "Adding the chat…");
    await page.pageSettled();
    assert.equal(page.note.textContent, "");
    assert.equal(page.chosenRow(), `${LOGS_ROW} | ×`);
    page.type("login");
    page.press("Enter");
    await page.pageSettled();
    assert.equal(page.chosenRow(), `${LOGIN_ROW} | ×`);

    const login = page.row("Fix");
    page.type("");
    await page.pageSettled();
    assert.ok(page.row("Fix") === login, "a click on it is not lost");
    page.press("Escape");
    page.row("Fix").children[1].focus();
    page.row("Read").children[0].onclick();
    assert.equal(page.chosen(), "Read the server logs");
    assert.equal(page.chosenRow(), `${LOGS_ROW} | ×`);
    assert.ok(page.focused() === page.row("Fix").children[1], "the keyboard keeps its place");
    page.focused().onclick();
    await page.pageSettled();
    assert.deepEqual(page.rows(), [`${LOGS_ROW} | ×`]);
    assert.ok(page.focused() === page.row("Read").children[0]);
    assert.deepEqual(page.messages(), { [LOGIN.title]: [], [LOGS.title]: [] }, "both still there");
  });

  it("picks no other chat when the picked one goes", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS] });
    for (const name of ["login", "logs"]) {
      page.type(name);
      await page.pageSettled();
      page.press("Enter");
      await page.pageSettled();
    }
    page.row("Read").children[1].focus();
    page.focused().onclick();
    await page.pageSettled();
    assert.deepEqual([page.rows(), page.chosenRow()], [[`${LOGIN_ROW} | ×`], undefined]);
    assert.ok(page.focused() === page.field, "the keyboard has a place");
    assert.match(await page.say("one"), /^error: No chat is picked/);
    page.row("Fix").children[0].onclick();
    assert.equal(page.chosenRow(), `${LOGIN_ROW} | ×`);
    page.row("Fix").children[1].onclick();
    await page.pageSettled();
    assert.deepEqual(page.rows(), []);
    assert.deepEqual(page.messages(), { [LOGIN.title]: [], [LOGS.title]: [] });
  });

  it("keeps the last pick of the user when T3 Code is slow with a chat", async (t) => {
    const shop = otherChat("mcp:c", { title: "Shop" });
    const page = await openPage(t, { chats: [LOGIN, LOGS, shop] });
    const add = async (name) => {
      page.type(name);
      await page.pageSettled();
      page.press("Enter");
    };
    const isAdded = () => until(() => page.note.textContent !== "Adding the chat…");
    // T3 Code answers about this chat only after the user did something else.
    const addSlowly = async (name, chat, meanwhile) => {
      const answer = page.holdChat(chat.threadId);
      const before = page.world().calls.length;
      await add(name);
      await until(() => page.world().calls.includes("show", before));
      await meanwhile();
      answer();
      await isAdded();
    };
    await add("login");
    await isAdded();

    await addSlowly("logs", LOGS, page.pressNext);
    assert.equal(page.rows().length, 2, "the chat is on the list");
    assert.equal(page.chosen(), LOGIN.title, "a press of Next chat counts, also with one chat");

    await addSlowly("logs", LOGS, () => page.row("Fix").children[0].onclick());
    assert.equal(page.chosen(), LOGIN.title, "a click after it counts, also on the picked one");

    await addSlowly("shop", shop, page.pressNext);
    assert.equal(page.rows().length, 3);
    assert.equal(page.chosen(), LOGS.title, "a press of Next chat after it counts");

    await addSlowly("shop", shop, async () => {
      await add("login");
      await until(() => page.chosen() === LOGIN.title);
    });
    assert.equal(page.chosen(), LOGIN.title, "a chat that was added after it counts");

    await addSlowly("shop", shop, async () => {
      page.row("Fix").children[1].onclick();
      await until(() => !page.chosen());
    });
    assert.equal(page.chosen(), "Shop", "taking another chat off the list is no pick");

    await addSlowly("shop", shop, async () => {
      page.row("Shop").children[1].onclick();
      await until(() => page.rows().length === 1);
    });
    assert.deepEqual(page.rows(), [`${LOGS_ROW} | ×`], "it was taken off the list after it");
    assert.equal(page.chosenRow(), undefined);
    await page.pageSettled();
  });

  it("adds with the keys, and a chat of another project by its link", async (t) => {
    const other = otherChat("thread:x", { title: "Shop", projectId: "q" });
    const page = await openPage(t, { chats: [LOGIN, LOGS, other] });
    await page.pageSettled();
    page.world(({ chats }) => chats.unshift(otherChat("mcp:c", { title: "Just made" })));
    page.press("ArrowDown"); // It opens the list and looks again.
    assert.match(page.marked(), /^Fix the login page/);
    page.press("ArrowDown");
    assert.equal(page.found.children[1].inView.container, "nearest", "only scroll the list");
    page.press("ArrowDown"); // It stays on the last one.
    assert.equal(page.marked(), LOGS_ROW);
    page.press("Escape");
    page.problem.textContent = "An old error";
    page.field.onclick();
    assert.equal(page.problem.textContent, "", "it goes away at once");
    page.press("ArrowDown");
    assert.equal(page.pageCalls(), 1, "one look at a time");
    await page.pageSettled();
    assert.equal(page.options().length, 3);
    assert.equal(page.marked(), LOGS_ROW, "the same chat, below the new one");
    assert.equal(page.found.children[2].inView.container, "nearest", "the moved choice is visible");
    page.press("Enter", { isComposing: true }); // It ends a Japanese word.
    assert.equal(page.options().length, 3);
    page.press("Enter");
    await page.pageSettled();
    assert.equal(page.chosen(), "Read the server logs");

    page.type("nothing like it");
    assert.equal(page.note.textContent, "Looking in T3 Code…");
    await page.pageSettled();
    assert.deepEqual(page.options(), []);
    assert.match(page.note.textContent, /^Not found in "No project"\. .* paste its link\.$/);
    page.press("Enter");
    page.type(LINK);
    assert.deepEqual(page.options(), [`Add this link | ${LINK}`]);
    page.press("Enter");
    await page.pageSettled();
    assert.equal(page.chosen(), "Shop");

    page.type("log");
    await page.pageSettled();
    page.press("Escape");
    assert.deepEqual([page.options(), page.note.textContent], [[], ""]);
    page.type("logs");
    await page.pageSettled();
    page.field.onblur({});
    assert.equal(page.options().length, 0, "blur closes the floating list at once");
    page.field.onclick();
    assert.equal(page.options().length, 1, "the text is still there");
    await page.pageSettled();
  });

  it("keeps a late error from the first search out of the closed page", async (t) => {
    const page = await openPage(t, { modes: { all: "closed" } });
    page.field.onclick();
    page.press("Escape");
    await page.pageSettled();
    assert.equal(page.problem.textContent, "", "the error must not move the hotkeys");
    assert.equal(page.again.hidden, true);
    page.field.onclick();
    await page.pageSettled();
    assert.match(page.problem.textContent, /not running/);
    assert.equal(page.again.hidden, false);
  });

  it("keeps a failed refresh and its retry inside the list", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS] });
    await page.pageSettled();
    page.world((world) => (world.modes = { all: "closed" }));
    page.field.onclick();
    await page.pageSettled();
    assert.equal(page.again.hidden, false);
    page.field.onblur({ relatedTarget: page.again });
    assert.equal(page.options().length, 2, "Tab reaches Try again");
    page.again.onkeydown({ key: "Escape" });
    assert.equal(page.focused(), page.field);
    assert.deepEqual([page.problem.textContent, page.again.hidden, page.options()], ["", true, []]);
    page.field.onclick();
    page.press("Escape");
    await page.pageSettled();
    assert.equal(page.again.hidden, true, "a late failure cannot reopen the list");
  });

  it("says what to do when T3 Code has no chat, is closed or refuses a link", async (t) => {
    const files = { "chats.json": '{"chats":[{"id":"a","name":"Shop","chat":"mcp:s"}]}' };
    const page = await openPage(t, { files, modes: { all: "unknown" } });
    await page.pageSettled();
    page.field.onclick();
    await page.pageSettled();
    assert.match(page.note.textContent, /^Not found in "No project"\. .* paste its link\.$/);
    assert.deepEqual([page.problem.textContent, page.again.hidden], ["", true]);
    page.press("Escape");

    page.world((world) => (world.modes = { all: "closed" }));
    page.field.onclick();
    await page.pageSettled();
    let closesList = true;
    page.again.onmousedown({ preventDefault: () => (closesList = false) });
    assert.equal(closesList, false, "the button would move away from the mouse");
    page.again.onclick();
    assert.deepEqual([page.again.textContent, page.focused()], ["Looking…", page.field]);
    await page.pageSettled();
    assert.equal(page.problem.textContent, "T3 Code is not running. Open it and try again.");
    assert.deepEqual([page.again.textContent, page.again.hidden], ["Try again", false]);
    assert.deepEqual(page.rows(), ["Shop |  | ×"], "the list stays");
    page.row("Shop").children[0].onclick();
    page.type(LINK);
    await page.pageSettled();
    page.press("Enter");
    await page.pageSettled();
    assert.equal(page.again.hidden, false, "it stays until a look works");

    page.world((world) => Object.assign(world, { modes: {}, chats: [LOGS] }));
    page.type("log");
    await page.pageSettled();
    assert.deepEqual(page.options(), [LOGS_ROW]);
    assert.deepEqual([page.problem.textContent, page.again.hidden], ["", true]);

    page.type("https://example.com/not-a-chat");
    page.press("Enter");
    await page.pageSettled();
    page.row("Shop").children[0].onclick();
    await page.pageSettled();
    assert.equal(page.problem.textContent, "This chat cannot be added.");
    assert.equal(page.again.hidden, true, "the same link would not help");
    assert.equal(page.chosen(), "Shop");
  });

  it("has nothing to start a chat or to set an account or a model", async (t) => {
    const page = await openPage(t, { chats: [LOGIN] });
    await page.pageSettled();
    assert.deepEqual(page.rows(), [], "no New chat");
    assert.ok(!/<select|account/i.test(HTML));
    const answer = await page.page({ type: "account", provider: "codex", model: "gpt-6.1" });
    assert.deepEqual(answer, { chats: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(page.file, "utf8")), { chats: [] });
  });
});
