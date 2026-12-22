const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { setupT3Plugin: setup } = require("./harness/t3codePlugin");

const SHORT = { limitMs: 3000 }; // For the cases where T3 Code does not answer in time.

// The rule in each case: never a second chat, and no message sent twice.
describe("the T3 Code plugin without a clear answer", { concurrency: 4 }, () => {
  it("does not send a late message twice", async (t) => {
    const { say, chatCount, timesSent } = await setup(t, SHORT);
    await say("one");
    assert.match(await say("two", { send: "late" }), /did not answer in time/);
    assert.equal(await say("three"), "Sent");
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 1);
  });

  it("does not send again when the answer to a send is lost", async (t) => {
    const { say, chatCount, timesSent } = await setup(t);
    await say("one");
    assert.match(await say("two", { send: "lost" }), /^error/);
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 1);
  });

  it("makes no new chat when T3 Code is slow", async (t) => {
    const { say, chatCount, timesSent } = await setup(t, SHORT);
    await say("one");
    assert.match(await say("two", { send: "closed", show: "never" }), /^error/);
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 0);
  });

  it("makes no new chat when it cannot see that the old one is gone", async (t) => {
    const { say, world, chatCount } = await setup(t);
    await say("one");
    world(({ chats }) => {
      chats[0].deleted = true;
      chats.push({ threadId: "mcp:other", title: "Other", messages: [] });
    });
    for (const mode of ["closed", "renamed"]) {
      assert.match(await say("two", { list: mode }), /^error: The thread was not found/);
      assert.equal(chatCount(), 2, mode);
    }
  });

  for (const [mode, options, message] of [
    ["lost", {}, /Could not reach/],
    ["late", SHORT, /did not answer in time/],
  ]) {
    it(`finds the chat again when the answer to its start is ${mode}`, async (t) => {
      const { say, chatCount, timesSent } = await setup(t, options);
      assert.match(await say("one", { start: mode }), message);
      assert.equal(await say("two"), "Sent");
      assert.equal(chatCount(), 1);
      assert.equal(timesSent("one"), 1);
      assert.equal(timesSent("two"), 1);
    });
  }

  it("waits a minute before it starts again after a start without an answer", async (t) => {
    const { say, chatCount, chatFile } = await setup(t, SHORT);
    assert.match(await say("one", { start: "never" }), /did not answer in time/);
    assert.match(await say("two"), /Try again in a minute/);
    assert.equal(chatCount(), 0);
    const chat = JSON.parse(fs.readFileSync(chatFile, "utf8"));
    fs.writeFileSync(chatFile, JSON.stringify({ ...chat, at: chat.at - 60_000 }));
    assert.equal(await say("three"), "New chat");
    assert.equal(chatCount(), 1);
  });

  it("finds the chat again when the plugin stopped during the start", async (t) => {
    const { say, restart, chatCount } = await setup(t);
    const stopped = say("one", { start: "late" });
    while (chatCount() === 0) await new Promise((resolve) => setTimeout(resolve, 50));
    await restart();
    assert.match(await stopped, /^stopped/);
    assert.equal(await say("two"), "Sent");
    assert.equal(chatCount(), 1);
  });

  it("never makes a second chat when T3 Code renames the chat id", async (t) => {
    const { say, chatCount, timesSent } = await setup(t);
    assert.match(await say("one", { all: "renamed" }), /cannot read/);
    assert.match(await say("two", { all: "renamed" }), /did not give its list of chats/);
    assert.equal(chatCount(), 1);
    assert.equal(await say("three", { start: "renamed" }), "Sent", "found by its title");
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("three"), 1);
  });
});
