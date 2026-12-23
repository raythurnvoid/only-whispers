const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { otherChat, setupT3Plugin: setup, until } = require("./harness/t3codePlugin");

const TIME = / \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;
const LINK = "https://app.t3.codes/threads/my%20pc/thread%3Ax?prompt=a/b";

describe("the chats of the T3 Code plugin", { concurrency: 4 }, () => {
  it("a new chat keeps its place, and New chat is always the last one", async (t) => {
    const { say, pick, names, chosen, chatCount, timesSent } = await setup(t);
    assert.deepEqual(names(), ["New chat"]);
    await say("First task.");
    assert.deepEqual(names(), ["First task", "New chat"]);
    assert.equal(chosen(), "First task");
    await say("More words.");
    assert.equal(chatCount(), 1, "no press, so the same chat");
    pick("New chat");
    await say("Second task.");
    assert.deepEqual(names(), ["First task", "Second task", "New chat"]);
    pick("First task");
    await say("Back again.");
    assert.equal(chatCount(), 2);
    for (const text of ["First task.", "More words.", "Second task.", "Back again."]) {
      assert.equal(timesSent(text), 1, text);
    }
  });

  it("two tasks for New chat make two chats, also when T3 Code is slow", async (t) => {
    const { say, pick, names, world } = await setup(t);
    const first = say("First task.", { start: "late" }, 15000);
    const more = say("More words.", { start: "late" }, 15000);
    await until(() => names().length === 2);
    pick("New chat");
    const second = say("Second task.", { start: "late" }, 15000);
    assert.deepEqual([await first, await more, await second], ["Sent", "Sent", "Sent"]);
    assert.deepEqual(
      world().chats.map(({ title, messages }) => [title.replace(TIME, ""), messages.length]),
      [
        ["Second task", 1],
        ["First task", 2],
      ]
    );
  });

  it("names a chat after its first words, with nothing strange on the command line", async (t) => {
    const { say, pick, names, world } = await setup(t);
    for (const [text, name] of [
      ['Say "a & b" to %PATH% | $HOME\nand don\'t `stop`', "Say a b to PATH HOME and dont stop"],
      ["Schöne Grüße, café déjà vu!", "Schone Grusse cafe deja vu"],
      ["Проверь почту 日本語 🎉", "Voice chat"],
      ["--model x", "model x"],
      [
        "Please find out why the slow tests take so long",
        "Please find out why the slow tests take",
      ],
      ["x".repeat(99), "x".repeat(40)],
    ]) {
      pick("New chat");
      assert.equal(await say(text), "Sent");
      const { title, messages } = world().chats[0];
      assert.ok(messages[0].startsWith(text), "the whole text arrives");
      assert.match(title, /^[A-Za-z0-9][A-Za-z0-9 :-]{0,63}$/);
      assert.match(title, TIME);
      assert.equal(title.replace(TIME, ""), name);
      assert.equal(names().at(-2), name);
    }
  });

  it("the page gets the accounts and chats, and a chat gets its new title", async (t) => {
    const { say, page, world, names, file } = await setup(t);
    await say("First task.");
    world(({ chats }) => {
      chats[0].title = "Release notes";
      chats.push(
        otherChat("mcp:b", { title: "Slow tests 2026-12-22 10:41:05", runtimeMode: "auto" }),
        otherChat("thread:command%3Amcp%3A1", { providerInstanceId: "helper" }),
        otherChat("mcp:c", { projectId: "another project" })
      );
    });
    const { account, accounts, chats, found } = await page({ type: "search" });
    const claude = { provider: "claudeAgent", model: "test-model" };
    const codex = { provider: "codex", model: "gpt-6.1" };
    assert.deepEqual(account, claude);
    assert.deepEqual(accounts, [claude, codex], "the newest first");
    assert.deepEqual(found, [
      { chat: "mcp:1", name: "Release notes", ...claude, access: "full-access" },
      { chat: "mcp:b", name: "Slow tests", ...codex, access: "auto" },
    ]);
    assert.equal(chats[0].access, "full-access");
    assert.deepEqual(names(), ["Release notes", "New chat"]);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).chats[0].name, "Release notes");
    assert.deepEqual((await page({ type: "account", ...codex })).account, codex);
  });

  it("adds a chat of another project by its link, and warns its agent once", async (t) => {
    const { say, page, world, names, chosen } = await setup(t);
    world(({ chats }) => chats.push(otherChat("thread:x", { title: "Login", projectId: "q" })));
    const { chats } = await page({ type: "add", chat: LINK });
    assert.deepEqual(names(), ["Login", "New chat"]);
    assert.equal(chosen(), "Login", "the user wants to speak there now");
    assert.equal(chats[0].model, "gpt-6.1");
    await page({ type: "add", chat: "thread:x" });
    assert.equal(names().length, 2, "a second time only picks it");

    // The note would be a wrong answer to a question.
    world((now) => Object.assign(now.chats[0], { asks: true, delivery: "answered" }));
    assert.equal(await say("The blue one."), "Answered");
    world((now) => Object.assign(now.chats[0], { asks: false, delivery: "started" }));
    await say("Go on.");
    await say("Stop here.");
    const [first, second, third] = world().chats[0].messages;
    assert.equal(first, "The blue one.");
    assert.match(second, /^Go on\.\n\n\(The messages in this chat are spoken/);
    assert.equal(third, "Stop here.");
  });

  for (const state of ["archived", "deleted"]) {
    it(`makes no new chat when a chat that the user added is ${state}`, async (t) => {
      const { say, page, world, names, chatCount } = await setup(t);
      world(({ chats }) => chats.push(otherChat("thread:x", { projectId: "q" })));
      await page({ type: "add", chat: LINK });
      world((now) => (now.chats[0][state] = true));
      assert.equal(await say("one"), "error: This chat is gone. Pick another one.");
      assert.equal(chatCount(), 1);
      assert.deepEqual(names(), ["Other", "New chat"]);
      assert.equal(await page({ type: "add", chat: LINK }), "error: This chat cannot be added.");
    });
  }

  it("sends while its file cannot be saved, and saves it later", async (t) => {
    const { say, page, world, pick, file, timesSent } = await setup(t);
    world(({ chats }) => chats.push(otherChat("thread:x", { title: "Login", projectId: "q" })));
    await page({ type: "add", chat: LINK });
    fs.mkdirSync(`${file}.new`); // It cannot write there.
    assert.equal(await say("one"), "Sent", "its first text, so the list changes");
    pick("New chat");
    assert.equal(await say("two"), "Sent");
    assert.deepEqual([timesSent("one"), timesSent("two")], [1, 1]);
    const saved = () => JSON.parse(fs.readFileSync(file, "utf8")).chats;
    assert.equal(saved().length, 1);
    fs.rmdirSync(`${file}.new`);
    await until(() => saved().length === 2);
    assert.equal(saved()[1].chat, world().chats[0].threadId);
  });

  it("a text for a chat that was removed goes nowhere", async (t) => {
    const { say, page, world, names, file, timesSent } = await setup(t);
    await say("one");
    const slow = say("two", { send: "late" }, 15000);
    const waiting = say("three", { send: "late" }, 15000);
    await until(() => timesSent("two"));
    const { id } = JSON.parse(fs.readFileSync(file, "utf8")).chats[0];
    const { chats } = await page({ type: "remove", id });
    assert.deepEqual(chats, []);
    assert.deepEqual(names(), ["New chat"]);
    assert.equal(await slow, "Sent");
    assert.equal(await waiting, "error: This chat is not on your list any more.");
    assert.equal(world().chats.length, 1);
    assert.equal(timesSent("three"), 0);
  });

  it("a chat that is removed while it starts gets its text and stays off the list", async (t) => {
    const { say, page, names, file, chatCount } = await setup(t);
    const starting = say("one", { start: "late" }, 15000);
    await until(() => chatCount());
    const { id } = JSON.parse(fs.readFileSync(file, "utf8")).chats[0];
    await page({ type: "remove", id });
    assert.equal(await starting, "Sent");
    assert.deepEqual(names(), ["New chat"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).chats, []);
  });

  it("the page says why there is no list, and the chats stay", async (t) => {
    const { say, page, world, names } = await setup(t);
    await say("one");
    world((now) => (now.modes = { all: "closed" }));
    const closed = "error: T3 Code is not running. Open it and try again.";
    assert.equal(await page({ type: "search" }), closed);
    assert.equal(await page({ type: "add", chat: "mcp:1" }), closed);
    for (const field of ["threadId", "title", "providerInstanceId", "model", "runtimeMode"]) {
      world((now) => {
        now.modes = {};
        now.chats = [otherChat("mcp:1", { [field]: undefined })];
      });
      assert.match(await page({ type: "search" }), /did not give its list/, field);
      if (field === "threadId") continue; // The fake one cannot find it.
      assert.match(await page({ type: "add", chat: "mcp:1" }), /cannot be added/, field);
    }
    assert.deepEqual(names(), ["one", "New chat"]);
  });

  it("says why a chat was not added", async (t) => {
    const { page, world, home } = await setup(t);
    world((now) => {
      now.chats.push(otherChat("mcp:b"));
      now.modes = { show: "late" };
    });
    fs.writeFileSync(path.join(home, "limit"), "100");
    const add = () => page({ type: "add", chat: "mcp:b" });
    assert.equal(await add(), "error: T3 Code did not answer in time. Try again.");
    await until(() => world().calls.includes("show")); // Windows has read t3.cmd.
    world((now) => (now.modes = { show: "lost" }));
    fs.writeFileSync(path.join(home, "limit"), "15000");
    assert.equal(await add(), "error: Could not reach the T3 Code server.");
    fs.rmSync(path.join(home, ".t3/bin"), { recursive: true });
    assert.equal(await add(), "error: T3 Code is not installed.");
  });

  it("adds a chat whose start had no answer only once", async (t) => {
    const { say, page, world, names, chatCount } = await setup(t);
    assert.match(await say("one", { start: "lost" }), /Could not reach/);
    await page({ type: "add", chat: world().chats[0].threadId });
    assert.deepEqual(names(), ["one", "New chat"]);
    assert.equal(await say("two"), "Sent");
    assert.equal(chatCount(), 1);
    assert.equal(world().chats[0].messages.at(-1), "two");
  });

  it("sends to a chat that the user adds while the plugin looks for it", async (t) => {
    const { say, page, world, chatCount, timesSent } = await setup(t);
    assert.match(await say("one", { start: "lost" }), /Could not reach/);
    const second = say("two", { list: "late" }, 15000);
    await until(() => world().calls.includes("list"));
    await page({ type: "add", chat: world().chats[0].threadId });
    assert.equal(await second, "Sent");
    assert.deepEqual([chatCount(), timesSent("two")], [1, 1]);
  });
});

// Version 1 had one chat, and the user wrote settings.json.
describe("the T3 Code plugin after version 1", { concurrency: 4 }, () => {
  const account = '\uFEFF{ "provider": "claudeAgent", "model": "old-model" }';
  const copy = "../../plugins/t3code/data";

  for (const [name, folder] of [
    ["its own folder", "."],
    ["the user's copy", copy],
  ]) {
    it(`goes on with the chat and the account from ${name}`, async (t) => {
      const files = {
        [`${folder}/chat.json`]: '{"id":"mcp:old"}',
        [`${folder}/settings.json`]: account,
      };
      const { say, home, world, names, pick, restart, dataDir } = await setup(t, files);
      world(({ chats }) => chats.push(otherChat("mcp:old")));
      assert.deepEqual(names(), ["Voice chat", "New chat"]);
      assert.equal(await say("one"), "Sent");
      assert.deepEqual(world().chats[0].messages, ["one"], "its agent has the note already");
      pick("New chat");
      await say("two");
      assert.equal(world().chats[0].model, "old-model");
      await restart();
      assert.deepEqual(names(), ["Voice chat", "two", "New chat"], "it reads them only once");
      for (const [file, content] of Object.entries(files)) {
        assert.equal(fs.readFileSync(path.join(dataDir, file), "utf8"), content);
      }
      if (folder === copy) {
        assert.deepEqual(fs.readdirSync(path.join(home, "plugins/t3code/data")).sort(), [
          "chat.json",
          "settings.json",
        ]);
      }
    });
  }

  it("finds the chat whose start had no answer", async (t) => {
    const title = "Voice chat 2026-12-22 10:41:05";
    const { say, world } = await setup(t, {
      [`${copy}/chat.json`]: JSON.stringify({ starting: title, at: Date.now() }),
      [`${copy}/settings.json`]: account,
    });
    world(({ chats }) => chats.push(otherChat("mcp:old", { title })));
    assert.equal(await say("one"), "Sent");
    assert.deepEqual(world().chats[0].messages, ["one"]);
  });

  it("starts empty when the old files are broken", async (t) => {
    const { say, names } = await setup(t, {
      [`${copy}/chat.json`]: '{"id":',
      [`${copy}/settings.json`]: '{"provider":"a b"}',
    });
    assert.deepEqual(names(), ["New chat"]);
    assert.match(await say("one"), /Pick an account/);
  });
});
