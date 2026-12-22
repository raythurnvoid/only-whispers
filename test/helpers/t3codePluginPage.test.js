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
async function openPage(t, { chats = [], files } = {}) {
  const plugin = await setupT3Plugin(t, files);
  plugin.world((world) => world.chats.push(...chats));
  const ids = [...HTML.matchAll(/ id="([\w-]+)"/g)].map((match) => match[1]);
  const elements = new Map(ids.map((id) => [id, new FakeElement()]));
  const document = {
    getElementById: (id) => elements.get(id) ?? null,
    createElement: () => new FakeElement(),
  };
  const [, script] = HTML.match(/<script>([\s\S]*)<\/script>/);
  const window = {};
  vm.runInNewContext(script, { document, window, plugin: plugin.bridge });

  const { chats: list, field, found, note, problem, account } = Object.fromEntries(elements);
  const texts = (element) => element.children.map((child) => child.textContent);
  const type = (text) => {
    field.value = text;
    field.oninput();
  };
  const press = (key) => field.onkeydown({ key, preventDefault() {} });
  const row = (name) =>
    list.children.find(({ children }) => children[0].textContent.startsWith(name));
  return {
    ...plugin,
    ...{ window, field, found, note, problem, account, texts, type, press, row },
    rows: () => texts(list),
    chosenRow: () => list.children.find(({ className }) => className === "chat chosen").textContent,
    options: () => texts(found),
  };
}

const NEW_CHAT = "New chat | Always here. Starts with your next words";
const LOGIN = otherChat("mcp:a", { title: "Fix the login page" });
const LOGS = otherChat("mcp:b", { title: "Read the server logs", model: "gpt-6.1-mini" });

// Four at a time, as in the other tests of this plugin.
describe("the page of the T3 Code plugin", { concurrency: 4 }, () => {
  it("shows the chats, picks one and takes one off the list", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS] });
    assert.deepEqual(page.rows(), [NEW_CHAT], "at once, without T3 Code");
    page.type("LOG");
    await until(() => page.options().length);
    assert.deepEqual(page.options(), [
      "Fix the login page | codex · gpt-6.1 · full access",
      "Read the server logs | codex · gpt-6.1-mini · full access",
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
    const logs = "Read the server logs | codex · gpt-6.1-mini · full access | ×";
    await until(() => page.rows()[0] === logs);
    assert.equal(page.chosenRow(), logs);

    page.row("New chat").children[0].onclick();
    assert.equal(page.chosen(), "New chat");
    assert.equal(page.chosenRow(), NEW_CHAT);
    assert.equal(page.row("New chat").children.length, 1, "New chat has no ×");
    page.row("Read").children[1].onclick();
    await until(() => page.rows().length === 1);
    assert.deepEqual(page.names(), ["New chat"]);
    assert.equal(page.chatCount(), 2, "nothing changed in T3 Code");
  });

  it("adds with the keys, and a chat of another project by its link", async (t) => {
    const other = otherChat("thread:x", { title: "Shop", projectId: "q" });
    const page = await openPage(t, { chats: [LOGIN, LOGS, other] });
    page.type("");
    await until(() => page.options().length === 2);
    page.press("ArrowDown");
    page.press("ArrowDown"); // It stays on the last one.
    assert.deepEqual(
      page.found.children.map(({ ariaSelected }) => ariaSelected),
      ["false", "true"]
    );
    page.press("Enter");
    await until(() => page.names().includes("Read the server logs"));

    page.type("nothing like it");
    assert.deepEqual([page.options(), page.note.textContent], [[], "No chat has this name."]);
    page.press("Enter");
    page.type(LINK);
    assert.deepEqual(page.options(), [`Add this link | ${LINK}`]);
    page.press("Enter");
    await until(() => page.names().includes("Shop"));
    assert.equal(page.chosen(), "Shop");

    page.type("log");
    page.press("Escape");
    assert.deepEqual([page.options(), page.note.textContent], [[], ""]);
    page.type("logs");
    page.field.onblur();
    assert.deepEqual(page.options(), []);
    page.field.onclick();
    assert.equal(page.options().length, 1, "the text is still there");
  });

  it("asks for an account and never picks one", async (t) => {
    const page = await openPage(t, { chats: [LOGIN, LOGS], files: {} });
    await until(() => page.texts(page.account).length === 3);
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
    const page = await openPage(t, { files: {} });
    await until(() => page.problem.textContent);
    assert.equal(page.problem.textContent, 'Make one "No project" chat in T3 Code first.');

    page.world((world) => (world.modes = { all: "closed" }));
    page.field.onclick();
    await until(() => page.problem.textContent.startsWith("T3 Code"));
    assert.equal(page.problem.textContent, "T3 Code is not running. Open it and try again.");
    assert.deepEqual(page.rows(), [NEW_CHAT], "the list stays");

    page.world((world) => (world.modes = {}));
    page.type("https://example.com/not-a-chat");
    page.press("Enter");
    await until(() => page.problem.textContent.startsWith("This"));
    assert.equal(page.problem.textContent, "This chat cannot be added.");
  });
});
