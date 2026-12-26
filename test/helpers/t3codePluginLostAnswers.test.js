const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { otherChat, setupT3Plugin: setup, until } = require("./harness/t3codePlugin");

// The rule in each case: no message sent twice, and none to another chat.
describe("the T3 Code plugin without a clear answer", { concurrency: 4 }, () => {
  it("does not send a late message twice", async (t) => {
    const { say, messages } = await setup(t);
    assert.match(await say("one", { send: "late" }), /did not answer in time/);
    await until(() => messages().Login.length);
    assert.equal(await say("two"), "Sent");
    assert.deepEqual(messages(), { Login: ["one", "two"] });
  });

  it("does not send a late message to another chat, also when its chat is archived", async (t) => {
    const { say, world, chosen, messages } = await setup(t);
    world(({ chats }) => chats.unshift(otherChat("mcp:x")));
    const sending = say("one", { send: "late" });
    await until(() => messages().Login.length);
    world(({ chats }) => (chats[1].archived = true));
    assert.match(await sending, /did not answer in time/);
    assert.equal(chosen(), "Login");
    assert.deepEqual(messages(), { Other: [], Login: ["one"] });
  });

  it("does not send again when the answer to a send is lost", async (t) => {
    const { say, world, messages } = await setup(t);
    assert.equal(await say("one", { send: "lost" }), "error: Could not reach the T3 Code server.");
    assert.deepEqual(messages(), { Login: ["one"] });
    assert.deepEqual(world().calls, ["send"]);
  });

  it("sends a text whose app was closed during the send only once", async (t) => {
    const { say, restart, messages } = await setup(t);
    const stopped = say("one", { send: "late" }, { limitMs: 15000 });
    await until(() => messages().Login.length);
    await restart();
    assert.match(await stopped, /^stopped/);
    assert.equal(await say("two"), "Sent");
    assert.deepEqual(messages(), { Login: ["one", "two"] });
  });
});
