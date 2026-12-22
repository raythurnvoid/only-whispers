const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { otherChat, setupT3Plugin: setup, until } = require("./harness/t3codePlugin");

// The rule in each case: never a second chat, and no message sent twice.
describe("the T3 Code plugin without a clear answer", { concurrency: 4 }, () => {
  it("does not send a late message twice", async (t) => {
    const { say, chatCount, timesSent } = await setup(t);
    await say("one");
    assert.match(await say("two", { send: "late" }), /did not answer in time/);
    await until(() => timesSent("two") > 0);
    assert.equal(await say("three"), "Sent");
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 1);
  });

  it("does not send a late message to a new chat, also when the old one is archived", async (t) => {
    const { say, world, chatCount, timesSent } = await setup(t);
    await say("one");
    const sending = say("two", { send: "late" });
    await until(() => timesSent("two") > 0);
    world(({ chats }) => (chats[0].archived = true));
    assert.match(await sending, /did not answer in time/);
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 1);
  });

  it("says that a text was not sent when the list of chats is late", async (t) => {
    const { say, timesSent } = await setup(t);
    await say("one", { start: "late" });
    assert.equal(
      await say("two", { list: "never" }),
      "error: T3 Code did not give its list of chats. Try again. Your text was not sent."
    );
    assert.equal(timesSent("two"), 0);
  });

  it("does not send again when the answer to a send is lost", async (t) => {
    const { say, chatCount, timesSent } = await setup(t);
    await say("one");
    assert.match(await say("two", { send: "lost" }), /^error/);
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("two"), 1);
  });

  it("makes no new chat when T3 Code is slow", async (t) => {
    const { say, chatCount, timesSent } = await setup(t);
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
      chats.push(otherChat("mcp:other"));
    });
    for (const mode of ["closed", "renamed"]) {
      assert.match(await say("two", { list: mode }), /^error: The thread was not found/);
      assert.equal(chatCount(), 2, mode);
    }
  });

  for (const [mode, message] of [
    ["lost", /Could not reach/],
    ["late", /did not answer in time/],
  ]) {
    it(`finds the chat again when the answer to its start is ${mode}`, async (t) => {
      const { say, world, chatCount, timesSent } = await setup(t);
      assert.match(await say("one", { start: mode }), message);
      await until(() => chatCount() > 0);
      // T3 Code gives the newest chat first. This one is not from the plugin.
      world(({ chats }) => chats.unshift(otherChat("mcp:x")));
      assert.equal(await say("two"), "Sent");
      assert.deepEqual(world().chats[0].messages, []);
      assert.equal(chatCount(), 2);
      assert.equal(timesSent("one"), 1);
      assert.equal(timesSent("two"), 1);
    });
  }

  it("waits a minute before it starts again after a start without an answer", async (t) => {
    const { say, restart, chatCount, file } = await setup(t);
    assert.match(await say("one", { start: "never" }), /did not answer in time/);
    assert.match(await say("two"), /Try again in a minute/);
    assert.equal(chatCount(), 0);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    saved.chats[0].at -= 60_000;
    fs.writeFileSync(file, JSON.stringify(saved));
    await restart();
    assert.equal(await say("three"), "Sent");
    assert.equal(chatCount(), 1);
  });

  it("says each time that T3 Code is closed, and starts the chat when it is open", async (t) => {
    const { say, chatCount } = await setup(t);
    for (const text of ["one", "two", "three"]) {
      assert.match(await say(text, { all: "closed" }), /^error: T3 Code is not running/, text);
    }
    assert.equal(await say("four"), "Sent");
    assert.equal(chatCount(), 1);
  });

  it("finds the chat again when the plugin stopped during the start", async (t) => {
    const { say, restart, chatCount } = await setup(t);
    const stopped = say("one", { start: "late" }, 15000);
    await until(() => chatCount() > 0);
    await restart();
    assert.match(await stopped, /^stopped/);
    assert.equal(await say("two"), "Sent");
    assert.equal(chatCount(), 1);
  });

  it("never makes a second chat when T3 Code renames the chat id", async (t) => {
    const { say, chatCount, timesSent } = await setup(t);
    assert.match(await say("one", { all: "renamed" }), /cannot read/);
    assert.match(await say("two", { all: "renamed" }), /Your text was not sent/);
    assert.equal(chatCount(), 1);
    assert.equal(await say("three", { start: "renamed" }), "Sent", "found by its title");
    assert.equal(chatCount(), 1);
    assert.equal(timesSent("three"), 1);
  });
});
