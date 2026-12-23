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
  scrollIntoView() {
    this.inView = true;
  }
}

// Runs the script of the real page.html with the real plugin and a fake T3 Code.
async function openPage(t, { chats = [], files, modes = {} } = {}) {
  const plugin = await setupT3Plugin(t, files);
  plugin.world((world) => Object.assign(world, { chats, modes }));
  const ids = [...HTML.matchAll(/ id="([\w-]+)"/g)].map((match) => match[1]);
  const document = {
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

  const { chats: list, field, found, note, problem, again, account } = Object.fromEntries(elements);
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
    ...{ window, field, found, note, problem, again, account, texts, type, press, row },
    focused: () => document.activeElement,
    marked: () => found.children.find(({ ariaSelected }) => ariaSelected === "true").textContent,
    rows: () => texts(list),
    chosenRow: () => list.children.find(({ className }) => className === "chat chosen").textContent,
    options: () => texts(found),
  };
}

const NEW_CHAT = "New chat | Always here. Starts with your next words";
const LOGIN = otherChat("mcp:a", { title: "Fix the login page" });
const LOGS = otherChat("mcp:b", { title: "Read the server logs", model: "gpt-6.1-mini" });
const LOGS_ROW = "Read the server logs | codex · gpt-6.1-mini · full access";

// Four at a time, as in the other tests of this plugin.
describe("the page of the T3 Code plugin", { concurrency: 4 }, () => {
  it("shows the chats, picks one and takes one off the list", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS] });
    assert.deepEqual(page.rows(), [NEW_CHAT], "at once, without T3 Code");
    const newChat = page.row("New chat");
    await page.pageSettled();
    page.type("LOG");
    const option = page.found.children[0];
    await page.pageSettled();
    assert.ok(page.row("New chat") === newChat, "a click on it is not lost");
    assert.ok(page.found.children[0] === option, "a click on it is not lost");
    assert.deepEqual(page.options(), [
      "Fix the login page | codex · gpt-6.1 · full access",
      LOGS_ROW,
    ]);
    assert.equal(
      page.found.children[0].children[0].dir,
      "auto",
      "a long Arabic or Hebrew name is cut at its end"
    );
    page.window.onresize(); // The frame is as high as its page, so it grew with the list.
    assert.equal(page.found.inView, true);
    page.type("logs");
    assert.equal(page.options().length, 1);
    page.found.children[0].onclick();
    assert.deepEqual([page.options(), page.field.value], [[], ""], "the list closes");
    assert.equal(page.note.textContent, "Adding the chat…");
    await page.pageSettled();
    assert.equal(page.note.textContent, "");
    assert.equal(page.chosenRow(), `${LOGS_ROW} | ×`);

    page.row("Read").children[1].focus();
    page.row("New chat").children[0].onclick();
    assert.equal(page.chosen(), "New chat");
    assert.equal(page.chosenRow(), NEW_CHAT);
    assert.equal(page.row("New chat").children.length, 1, "New chat has no ×");
    assert.equal(page.focused(), page.row("Read").children[1], "the keyboard keeps its place");
    page.focused().onclick();
    await page.pageSettled();
    assert.equal(page.rows().length, 1);
    assert.equal(page.focused(), page.row("New chat").children[0]);
    assert.deepEqual(page.names(), ["New chat"]);
    assert.equal(page.chatCount(), 2, "nothing changed in T3 Code");
  });

  it("adds with the keys, and a chat of another project by its link", async (t) => {
    const other = otherChat("thread:x", { title: "Shop", projectId: "q" });
    const page = await openPage(t, { chats: [LOGIN, LOGS, other] });
    await page.pageSettled();
    page.world(({ chats }) => chats.unshift(otherChat("mcp:c", { title: "Just made" })));
    page.press("ArrowDown"); // It opens the list and looks again.
    assert.match(page.marked(), /^Fix the login page/);
    page.press("ArrowDown");
    page.press("ArrowDown"); // It stays on the last one.
    assert.equal(page.marked(), LOGS_ROW);
    page.press("Escape");
    page.problem.textContent = "An old error";
    page.field.onclick();
    assert.equal(page.problem.textContent, "", "it goes away at once");
    page.press("ArrowDown");
    await page.pageSettled();
    assert.equal(page.world().calls.length, 2, "one look at a time");
    assert.equal(page.options().length, 3);
    assert.equal(page.marked(), LOGS_ROW, "the same chat, below the new one");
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
    page.field.onblur();
    assert.equal(page.options().length, 1, "a click below the list ends before it closes");
    await until(() => !page.options().length);
    page.field.onclick();
    assert.equal(page.options().length, 1, "the text is still there");
  });

  it("asks for an account and never picks one", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS], files: {} });
    assert.deepEqual(page.texts(page.account), ["Looking in T3 Code…"]);
    await page.pageSettled();
    assert.deepEqual(page.texts(page.account), [
      "Pick an account",
      "codex · gpt-6.1",
      "codex · gpt-6.1-mini",
    ]);
    assert.equal(page.account.value, "");
    page.account.value = "codex · gpt-6.1-mini";
    page.account.onchange();
    await until(() => page.texts(page.account).length === 2);
    assert.equal(page.account.value, "codex · gpt-6.1-mini");
    const { account } = JSON.parse(fs.readFileSync(page.file, "utf8"));
    assert.deepEqual(account, { provider: "codex", model: "gpt-6.1-mini" });
  });

  it("says what to do when T3 Code has no chat, is closed or refuses a link", async (t) => {
    const page = await openPage(t, { files: {}, modes: { all: "unknown" } });
    await page.pageSettled();
    assert.equal(page.problem.textContent, 'Make one "No project" chat in T3 Code first.');
    assert.equal(page.again.hidden, false);
    page.world((world) => (world.modes = {}));
    page.again.onclick();
    await page.pageSettled();
    assert.equal(page.problem.textContent, 'Make one "No project" chat in T3 Code first.');

    page.world((world) => (world.modes = { all: "closed" }));
    let closesList = true;
    page.again.onmousedown({ preventDefault: () => (closesList = false) });
    assert.equal(closesList, false, "the button would move away from the mouse");
    page.again.onclick();
    assert.deepEqual([page.again.textContent, page.focused()], ["Looking…", page.field]);
    await page.pageSettled();
    assert.equal(page.problem.textContent, "T3 Code is not running. Open it and try again.");
    assert.deepEqual([page.again.textContent, page.again.hidden], ["Try again", false]);
    assert.deepEqual(page.rows(), [NEW_CHAT], "the list stays");
    page.row("New chat").children[0].onclick();
    page.type(LINK);
    await page.pageSettled();
    page.press("Enter");
    await page.pageSettled();
    assert.equal(page.again.hidden, false, "it stays until a look works");

    page.world((world) => Object.assign(world, { modes: {}, chats: [LOGS] }));
    page.type("log");
    await page.pageSettled();
    assert.deepEqual(page.options(), [LOGS_ROW]);
    assert.equal(page.texts(page.account).length, 2, "now it knows an account");
    assert.deepEqual([page.problem.textContent, page.again.hidden], ["", true]);

    page.type("https://example.com/not-a-chat");
    page.press("Enter");
    await page.pageSettled();
    page.row("New chat").children[0].onclick();
    await page.pageSettled();
    assert.equal(page.problem.textContent, "This chat cannot be added.");
    assert.equal(page.again.hidden, true, "the same link would not help");
  });

  it("shows the account of a chat that a dictation makes", async (t) => {
    const page = await openPage(t);
    await page.pageSettled();
    await page.say("Buy milk", { start: "closed" });
    await page.pageSettled();
    assert.equal(page.rows()[0], "Buy milk | No answer from T3 Code yet | ×");
    await page.say("Buy milk");
    await page.pageSettled();
    assert.equal(page.rows()[0], "Buy milk | claudeAgent · test-model | ×");
  });
});
