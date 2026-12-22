const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setupT3Plugin: setup } = require("./harness/t3codePlugin");

// Four at a time: each case has its own folder and processes.
describe("the T3 Code plugin", { concurrency: 4 }, () => {
  it("sends to one chat, also when it is busy or asks something", async (t) => {
    const { say, world, chatCount, timesSent } = await setup(t);
    assert.equal(await say("one"), "New chat");
    assert.equal(await say("two"), "Sent");
    world((now) => (now.chats[0].delivery = "queued"));
    assert.equal(await say("three"), "Waiting");
    world((now) => (now.chats[0].delivery = "answered"));
    assert.equal(await say("four"), "Answered");
    assert.equal(chatCount(), 1);
    for (const text of ["one", "two", "three", "four"]) assert.equal(timesSent(text), 1, text);
  });

  // As seen in T3 Code without internet: the agent hangs, then its turn fails, and T3 Code keeps the
  // texts that wait. The next text starts a new turn in the same chat.
  it("stays in the chat when the agent hangs and then fails", async (t) => {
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
    assert.match(first, /^The messages in this chat are spoken/);
    assert.ok(first.endsWith(`\n\n${text}`));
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
    it(`makes one new chat when the chat is ${state}`, async (t) => {
      const { say, world, chatCount, timesSent } = await setup(t);
      await say("one");
      world((now) => (now.chats[0][state] = true));
      assert.equal(await say("two"), "New chat");
      assert.equal(await say("three"), "Sent");
      assert.equal(chatCount(), 2);
      assert.equal(timesSent("two"), 1);
    });
  }

  it("makes no new chat while T3 Code is closed", async (t) => {
    const { say, world, chatCount, timesSent } = await setup(t);
    await say("one");
    assert.equal(await say("two", { all: "closed" }), "error: No running T3 Code server.");
    assert.equal(world().calls.filter((call) => call === "start").length, 1, "it did not try");
    assert.equal(await say("three"), "Sent");
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 0);
  });

  it("starts at once when T3 Code was closed at the first use", async (t) => {
    const { say, chatCount } = await setup(t);
    assert.match(await say("one", { all: "closed" }), /^error/);
    assert.equal(chatCount(), 0);
    assert.equal(await say("two"), "New chat");
    assert.equal(chatCount(), 1);
  });

  it("says so when T3 Code is not installed", async (t) => {
    const { say, home } = await setup(t);
    fs.rmSync(path.join(home, ".t3/bin"), { recursive: true });
    assert.equal(await say("one"), "error: T3 Code is not installed.");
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

  it("makes no new chat when its own file is broken", async (t) => {
    const { say, chatCount, chatFile } = await setup(t);
    await say("one");
    fs.writeFileSync(chatFile, '{"id":');
    assert.match(await say("two"), /^error/);
    assert.equal(chatCount(), 1);
  });

  it("starts a chat with the account and model from settings.json", async (t) => {
    const { say, world, settingsFile } = await setup(t);
    // Some Windows editors write this mark first.
    fs.writeFileSync(settingsFile, "\uFEFF" + fs.readFileSync(settingsFile, "utf8"));
    await say("one");
    assert.equal(world().chats[0].account, "claudeAgent/test-model");
  });

  it("does not load without settings.json", async (t) => {
    const { say, restart, settingsFile, world } = await setup(t);
    fs.rmSync(settingsFile);
    assert.match(await say("one"), /data\/settings\.json/, "removed while it runs");
    assert.match(await restart(), /data\/settings\.json/);
    assert.deepEqual(world().calls, []);
  });

  it("goes on with its chat when settings.json breaks", async (t) => {
    const { say, world, restart, settingsFile, chatCount } = await setup(t);
    await say("one");
    fs.writeFileSync(settingsFile, '{"provider":');
    assert.equal(await restart(), "loaded");
    assert.equal(await say("two"), "Sent");
    world((now) => (now.chats[0].archived = true));
    assert.match(await say("three"), /data\/settings\.json/);
    assert.equal(chatCount(), 1);
  });

  it("puts no strange value on the command line", async (t) => {
    const { say, world, restart, settingsFile, chatFile } = await setup(t);
    fs.writeFileSync(chatFile, JSON.stringify({ id: "mcp:1 & echo" }));
    assert.match(await say("one"), /data\/chat\.json/);
    fs.rmSync(chatFile);
    for (const model of ['a" & echo x & "', "%PATH%", "-model", "a b", "a\nb"]) {
      fs.writeFileSync(settingsFile, JSON.stringify({ provider: "claudeAgent", model }));
      assert.match(await restart(), /data\/settings\.json/, model);
    }
    assert.deepEqual(world().calls, []);
  });

  it("reads the list also when another chat has a % in its id", async (t) => {
    const { say, world } = await setup(t);
    await say("one");
    world(({ chats }) => {
      chats[0].deleted = true;
      chats.push({ threadId: "thread:command%3Amcp%3A1", title: "Other", messages: [] });
    });
    assert.equal(await say("two"), "New chat");
  });
});
