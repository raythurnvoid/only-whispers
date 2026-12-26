const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { otherChat, setupT3Plugin: setup } = require("./harness/t3codePlugin");

const GONE = "error: This chat was deleted or archived in T3 Code. Pick another one.";

// Four at a time: each case has its own folder and processes.
describe("the T3 Code plugin", { concurrency: 4 }, () => {
  it("sends to one chat, also when it is busy or asks something", async (t) => {
    const { say, world, messages } = await setup(t);
    assert.equal(await say("one"), "Sent");
    assert.equal(await say("two"), "Sent");
    world((now) => (now.chats[0].delivery = "queued"));
    assert.equal(await say("three"), "Waiting");
    world((now) => (now.chats[0].delivery = "answered"));
    assert.equal(await say("four"), "Answered");
    assert.deepEqual(messages(), { Login: ["one", "two", "three", "four"] });
    assert.deepEqual(world().calls, ["send", "send", "send", "send"], "no other call");
  });

  it("warns the agent of a new chat once, and sends each text as it is", async (t) => {
    const { say, page, world, messages } = await setup(t, {});
    world(({ chats }) => chats.push(otherChat("mcp:a", { title: "A" })));
    await page({ type: "add", chat: "mcp:a" });
    const text = 'Say "a & b" %PATH% $HOME `x`\nÜber 日本語 🎉';
    await say(text);
    await say(text);
    const [first, second] = messages().A;
    assert.ok(first.startsWith(`${text}\n\n(The messages in this chat are spoken`));
    assert.equal(second, text);
  });

  it("keeps the chat after a restart of the app", async (t) => {
    const { say, restart, chosen, messages } = await setup(t);
    await say("one");
    assert.equal(await restart(), "loaded");
    assert.equal(chosen(), "Login");
    assert.equal(await say("two"), "Sent");
    assert.deepEqual(messages(), { Login: ["one", "two"] });
  });

  for (const state of ["archived", "deleted"]) {
    it(`sends nowhere else when the picked chat is ${state}`, async (t) => {
      const { say, page, world, names, chosen, restart, messages } = await setup(t);
      world(({ chats }) => chats.push(otherChat("mcp:b", { title: "Logs" })));
      await page({ type: "add", chat: "mcp:b" });
      world(({ chats }) => (chats[1][state] = true));
      assert.equal(await say("one"), GONE);
      await page({ type: "search" });
      await restart();
      assert.equal(await say("two"), GONE);
      assert.deepEqual(messages(), { Login: [], Logs: [] });
      assert.deepEqual([names(), chosen()], [["Login", "Logs"], "Logs"], "the user decides");
      assert.equal(await page({ type: "add", chat: "mcp:b" }), "error: This chat cannot be added.");
    });
  }

  it("sends nothing while T3 Code is closed", async (t) => {
    const { say, world, chosen, messages } = await setup(t);
    assert.equal(
      await say("one", { all: "closed" }),
      "error: T3 Code is not running. Open it and try again."
    );
    assert.deepEqual(world().calls, ["send"]);
    assert.equal(chosen(), "Login");
    assert.equal(await say("two"), "Sent");
    assert.deepEqual(messages(), { Login: ["two"] });
  });

  it("says so when T3 Code is not installed", async (t) => {
    const { say, home } = await setup(t);
    fs.rmSync(path.join(home, ".t3"), { recursive: true });
    assert.equal(await say("one"), "error: T3 Code is not installed.");
  });

  it("says so when the agent waits on a fixed choice", async (t) => {
    const { say, world, messages } = await setup(t);
    world((now) => (now.chats[0].question = true));
    assert.match(await say("one"), /waiting on a question/);
    assert.deepEqual(messages(), { Login: [] });
  });

  it("does not load when its own file is broken, so it forgets no chat", async (t) => {
    const { say, restart, file } = await setup(t);
    await say("one");
    fs.writeFileSync(file, '{"chats":');
    assert.match(await restart(), /^This file is broken\. Delete it .*: .*chats\.json$/);
    assert.equal(fs.readFileSync(file, "utf8"), '{"chats":');
    assert.match(await say("two"), /^start: This file is broken/);
  });

  it("puts no strange value on the command line", async (t) => {
    const chats = [{ id: "a", name: "A", chat: "mcp:1 & echo" }];
    const { say, pick, world, page } = await setup(t, { "chats.json": JSON.stringify({ chats }) });
    pick("A");
    assert.match(
      await say("one"),
      /^error: This file has a chat id that cannot be used: .*chats\.json$/
    );
    for (const chat of [
      "mcp:1 & echo",
      "mcp:1%22%20%26%20calc",
      "https://app.t3.codes/threads/pc/mcp%3A1%26calc",
      "%PATH%",
      "-x",
      "",
      "https://app.t3.codes/",
    ]) {
      const answer = await page({ type: "add", chat });
      assert.equal(answer, "error: This chat cannot be added.", chat);
    }
    assert.deepEqual(world().calls, []);
  });
});
