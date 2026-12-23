const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { otherChat, setupT3Plugin: setup } = require("./harness/t3codePlugin");

// Four at a time: each case has its own folder and processes.
describe("the T3 Code plugin", { concurrency: 4 }, () => {
  it("sends to one chat, also when it is busy or asks something", async (t) => {
    const { say, world, chatCount, timesSent } = await setup(t);
    assert.equal(await say("one"), "Sent");
    assert.equal(await say("two"), "Sent");
    world((now) => (now.chats[0].delivery = "queued"));
    assert.equal(await say("three"), "Waiting");
    world((now) => (now.chats[0].delivery = "answered"));
    assert.equal(await say("four"), "Answered");
    assert.equal(chatCount(), 1);
    for (const text of ["one", "two", "three", "four"]) assert.equal(timesSent(text), 1, text);
  });

  // T3 Code did this without internet: texts waited behind an agent that hung. After its turn failed,
  // the next text started at once.
  it("stays in the chat when texts wait and the next one starts at once", async (t) => {
    const { say, world, chatCount, timesSent } = await setup(t);
    await say("one");
    world((now) => (now.chats[0].delivery = "queued"));
    assert.equal(await say("two"), "Waiting");
    assert.equal(await say("three"), "Waiting");
    world((now) => (now.chats[0].delivery = "started"));
    assert.equal(await say("four"), "Sent");
    assert.equal(chatCount(), 1);
    assert.deepEqual(world().calls, ["start", "send", "send", "send"], "it sends nothing again");
    for (const text of ["one", "two", "three", "four"]) assert.equal(timesSent(text), 1, text);
  });

  it("warns the agent once, and sends each text as it is", async (t) => {
    const { say, world } = await setup(t);
    const text = 'Say "a & b" %PATH% $HOME `x`\nÜber 日本語 🎉';
    await say(text);
    await say(text);
    const [first, second] = world().chats[0].messages;
    // At the end, because T3 Code names the folder of the chat after its first line.
    assert.ok(first.startsWith(`${text}\n\n(The messages in this chat are spoken`));
    assert.equal(second, text);
  });

  it("keeps the chat after a restart of the app", async (t) => {
    const { say, restart, chatCount } = await setup(t);
    await say("one");
    await restart();
    assert.equal(await say("two"), "Sent");
    assert.equal(chatCount(), 1);
  });

  for (const state of ["archived", "deleted"]) {
    it(`makes one new chat in its place when its own chat is ${state}`, async (t) => {
      const { say, world, chatCount, timesSent, names } = await setup(t);
      await say("one");
      world((now) => (now.chats[0][state] = true));
      assert.equal(await say("two"), "New chat");
      assert.equal(await say("three"), "Sent");
      assert.equal(chatCount(), 2);
      assert.equal(timesSent("two"), 1);
      assert.deepEqual(names(), ["two", "New chat"]);
    });
  }

  it("makes no new chat while T3 Code is closed", async (t) => {
    const { say, world, chatCount, timesSent } = await setup(t);
    await say("one");
    assert.equal(
      await say("two", { all: "closed" }),
      "error: T3 Code is not running. Open it and try again."
    );
    assert.equal(world().calls.filter((call) => call === "start").length, 1, "it did not try");
    assert.equal(await say("three"), "Sent");
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 0);
  });

  it("starts at once when T3 Code was closed at the first use", async (t) => {
    const { say, chatCount } = await setup(t);
    assert.match(await say("one", { all: "closed" }), /^error/);
    assert.equal(chatCount(), 0);
    assert.equal(await say("two"), "Sent");
    assert.equal(chatCount(), 1);
  });

  it("says so when T3 Code is not installed", async (t) => {
    for (const files of [undefined, {}]) {
      const { say, home } = await setup(t, files); // With an account, and without one.
      fs.rmSync(path.join(home, ".t3"), { recursive: true });
      assert.equal(await say("one"), "error: T3 Code is not installed.");
    }
  });

  it("says so when there is no No project chat", async (t) => {
    const { say, home, world } = await setup(t);
    fs.rmSync(path.join(home, ".t3/scratch"), { recursive: true });
    assert.match(await say("one"), /^error: Make one "No project" chat/);
    assert.deepEqual(world().calls, []);
  });

  it("makes no new chat when the agent waits on a fixed choice", async (t) => {
    const { say, world, chatCount } = await setup(t);
    await say("one");
    world((now) => (now.chats[0].question = true));
    assert.match(await say("two"), /waiting on a question/);
    assert.equal(chatCount(), 1);
  });

  it("does not load when its own file is broken, so it forgets no chat", async (t) => {
    const { say, restart, file } = await setup(t);
    await say("one");
    fs.writeFileSync(file, '{"chats":');
    assert.match(await restart(), /^This file is broken\. Delete it .*: .*chats\.json$/);
    assert.equal(fs.readFileSync(file, "utf8"), '{"chats":');
  });

  it("starts a chat with the account that the user picked", async (t) => {
    const { say, world } = await setup(t);
    await say("one");
    const { providerInstanceId, model } = world().chats[0];
    assert.deepEqual([providerInstanceId, model], ["claudeAgent", "test-model"]);
  });

  it("asks for an account before a new chat, and goes on with the other ones", async (t) => {
    const chats = [{ id: "a", name: "A", chat: "mcp:a" }];
    const { say, world, pick, names } = await setup(t, {
      "chats.json": JSON.stringify({ account: null, chats, next: "n" }),
    });
    world((now) => now.chats.push(otherChat("mcp:a")));
    pick("New chat");
    assert.match(await say("one"), /^error: Pick an account for new chats/);
    assert.deepEqual(names(), ["A", "New chat"]);
    assert.deepEqual(world().calls, []);
    pick("A");
    assert.equal(await say("two"), "Sent");
  });

  it("puts no strange value on the command line", async (t) => {
    const chats = [{ id: "a", name: "A", chat: "mcp:1 & echo" }];
    const { say, world, page } = await setup(t, {
      "chats.json": JSON.stringify({ account: null, chats, next: "n" }),
    });
    assert.match(
      await say("one"),
      /^error: This file has a chat id that cannot be used: .*chats\.json$/
    );
    for (const model of ['a" & echo x & "', "%PATH%", "-model", "a b", "a\nb", undefined]) {
      const answer = await page({ type: "account", provider: "claudeAgent", model });
      assert.equal(answer, "error: This account cannot be used.", model);
    }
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

  it("reads the list also when another chat has a % in its id", async (t) => {
    const { say, world } = await setup(t);
    await say("one");
    world(({ chats }) => {
      chats[0].deleted = true;
      chats.push(otherChat("thread:command%3Amcp%3A1"));
    });
    assert.equal(await say("two"), "New chat");
  });
});
