const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { otherChat, setupT3Plugin: setup, until } = require("./harness/t3codePlugin");

const LINK = "https://app.t3.codes/threads/my%20pc/thread%3Ax?prompt=a/b";
const NOT_PICKED = "error: No chat is picked. Pick one in Settings > Plugins.";
const NOT_LISTED = "error: This chat is not on your list any more.";
const LOGIN = { id: "a", name: "Login", chat: "mcp:a" };
const LOGS = { id: "b", name: "Logs", chat: "mcp:b" };
const NEW_CHAT = { id: "n", name: "New chat" };
const inFile = (content) => ({ "chats.json": JSON.stringify(content) });
const asTargets = (list) => list.map(({ id, name }) => ({ id, name }));
// The same chats in T3 Code.
const inT3 = ({ chats }) =>
  chats.push(otherChat("mcp:a", { title: "Login" }), otherChat("mcp:b", { title: "Logs" }));

describe("the picked chat of the T3 Code plugin", { concurrency: 4 }, () => {
  for (const list of [[], [LOGIN], [LOGIN, LOGS]]) {
    it(`picks nothing itself from ${list.length} chats`, async (t) => {
      const { say, page, world, target, names, restart } = await setup(t, inFile({ chats: list }));
      world(inT3);
      assert.equal(target(), null);
      assert.equal(await say("one"), NOT_PICKED);
      assert.deepEqual(world().calls, []);
      await page({ type: "search" });
      await restart();
      assert.equal(target(), null, "also after a look in T3 Code and a restart");
      assert.equal(names().length, list.length);
      assert.equal(await say("two"), NOT_PICKED);
      assert.deepEqual(world().calls, ["list"]);
    });
  }

  it("a press of Next chat goes on from the picked chat, and picks none without one", async (t) => {
    const chats = inFile({ chats: [LOGIN, LOGS] });
    const { page, pick, pressNext, chosen, shown } = await setup(t, chats);
    const pill = () => [shown.at(-1).pressed, shown.at(-1).place, shown.at(-1).target?.name];
    const saysToPick = () => {
      pressNext();
      assert.equal(chosen(), undefined);
      const { pressed, target, onlyUserPicks } = shown.at(-1);
      assert.deepEqual([pressed, target, onlyUserPicks], [true, null, true]);
    };
    saysToPick();
    pick("Login");
    pressNext();
    assert.deepEqual(pill(), [true, "2/2", "Logs"]);
    pressNext();
    assert.equal(chosen(), "Login", "the first one comes after the last one");
    await page({ type: "remove", id: LOGIN.id });
    saysToPick();
    await page({ type: "remove", id: LOGS.id });
    saysToPick();
  });

  // The page is gone then. It never gets the answer.
  it("picks a new chat also when Settings closes before T3 Code answers", async (t) => {
    const { add, holdChat, pressNext, world, chosen, names, messages, say } = await setup(t);
    for (const title of ["Logs", "Shop"])
      world(({ chats }) => chats.push(otherChat(`mcp:${title}`, { title })));
    const addAfter = async (title, meanwhile) => {
      const before = world().calls.length;
      const answer = holdChat(`mcp:${title}`);
      const added = add(`mcp:${title}`);
      await until(() => world().calls.includes("show", before));
      meanwhile();
      answer();
      await added;
    };
    await addAfter("Logs", () => assert.equal(chosen(), "Login"));
    assert.equal(chosen(), "Logs");
    await addAfter("Shop", pressNext);
    assert.deepEqual(names(), ["Login", "Logs", "Shop"]);
    assert.equal(chosen(), "Login", "a press of Next chat after it counts");
    await say("one");
    assert.deepEqual(messages(), { Login: ["one"], Logs: [], Shop: [] });
  });

  // The user adds Shop, and T3 Code answers only after the step in the middle.
  const slowAdd = async (t, meanwhile) => {
    const plugin = await setup(t, inFile({ chats: [LOGIN, LOGS] }));
    plugin.world(inT3);
    plugin.world(({ chats }) => chats.push(otherChat("mcp:c", { title: "Shop" })));
    plugin.pick("Login");
    const answer = plugin.holdChat("mcp:c");
    const added = plugin.add("mcp:c");
    await until(() => plugin.world().calls.includes("show"));
    await meanwhile(plugin);
    answer();
    await added;
    return plugin;
  };

  it("a slow add is the choice after the picked chat is taken off the list", async (t) => {
    const { names, chosen, page, target, say, messages } = await slowAdd(t, async (plugin) => {
      await plugin.page({ type: "remove", id: "a" });
      assert.equal(plugin.target(), null, "not the next one of the list");
      assert.equal(await plugin.say("one"), NOT_PICKED);
    });
    assert.deepEqual([names(), chosen()], [["Logs", "Shop"], "Shop"]);
    await page({ type: "remove", id: target().id });
    assert.equal(target(), null);
    assert.equal(await say("two"), NOT_PICKED);
    assert.deepEqual(messages(), { Login: [], Logs: [], Shop: [] });
  });

  it("a click and then × leave nothing picked, also after a slow add", async (t) => {
    const { names, target, say, messages } = await slowAdd(t, async ({ pick, page }) => {
      pick("Logs");
      await page({ type: "remove", id: "b" });
    });
    assert.deepEqual([names(), target()], [["Login", "Shop"], null]);
    assert.equal(await say("one"), NOT_PICKED);
    assert.deepEqual(messages(), { Login: [], Logs: [], Shop: [] });
  });

  it("Turn off ends a slow add, and the picked chat stays after Turn on", async (t) => {
    const { names, chosen, say, messages } = await slowAdd(t, (plugin) => plugin.turnOffAndOn());
    assert.deepEqual([names(), chosen()], [["Login", "Logs"], "Login"]);
    assert.equal(await say("one"), "Sent");
    assert.deepEqual(messages(), { Login: ["one"], Logs: [], Shop: [] });
  });

  it("a chat that is taken off the list does not come back with a second add", async (t) => {
    const { add, holdChat, page, target, world, names } = await setup(t);
    world(({ chats }) => chats.push(otherChat("mcp:Logs", { title: "Logs" })));
    const answer = holdChat("mcp:Logs");
    const addNow = async () => {
      const before = world().calls.length;
      const added = add("mcp:Logs");
      await until(() => world().calls.includes("show", before));
      return { added };
    };
    const first = await addNow();
    const calls = world().calls.length;
    const second = await addNow();
    answer(calls);
    await first.added;
    assert.deepEqual(names(), ["Login", "Logs"]);
    await page({ type: "remove", id: target().id });
    answer();
    await second.added;
    assert.deepEqual(names(), ["Login"]);
    await add("mcp:Logs");
    assert.deepEqual(names(), ["Login", "Logs"], "the user can add it again");
  });

  for (const list of [
    [LOGIN, LOGS],
    [LOGIN, LOGS, { id: "c", name: "Shop", chat: "mcp:c" }],
  ]) {
    it(`picks no other one of ${list.length} when it is taken off the list`, async (t) => {
      const { say, page, pick, world, target, shown, restart } = await setup(
        t,
        inFile({ chats: list })
      );
      world(inT3);
      pick("Login");
      await page({ type: "remove", id: "b" });
      assert.equal(target().name, "Login", "another one goes, so the picked one stays");
      await page({ type: "remove", id: "a" });
      assert.equal(target(), null);
      assert.equal(shown.at(-1).target, null, "the pill and the page know it");
      assert.equal(await say("one"), NOT_PICKED);
      await restart();
      assert.equal(await say("two"), NOT_PICKED);
      assert.deepEqual(world().calls, []);
    });
  }

  it("a text for a chat that is removed goes nowhere", async (t) => {
    const { say, page, messages } = await setup(t);
    const slow = say("one", { send: "late" }, { limitMs: 15000 });
    const waiting = say("two", { send: "late" }, { limitMs: 15000 });
    await until(() => messages().Login.length);
    const { chats } = await page({ type: "remove", id: "login" });
    assert.deepEqual(chats, []);
    assert.equal(await slow, "Sent");
    assert.equal(await waiting, NOT_LISTED);
    assert.deepEqual(messages(), { Login: ["one"] });
  });
});

describe("the chats of the T3 Code plugin", { concurrency: 4 }, () => {
  it("the page gets the chats, and a chat gets its new title", async (t) => {
    const { page, world, names, chosen, file } = await setup(t);
    world(({ chats }) => {
      chats[0].title = "Release notes";
      chats.push(
        otherChat("mcp:b", { title: "Slow tests 2026-12-22 10:41:05", runtimeMode: "auto" }),
        otherChat("thread:command%3Amcp%3A1", { providerInstanceId: "helper" }),
        otherChat("mcp:c", { projectId: "another project" })
      );
    });
    const { chats, found, ...rest } = await page({ type: "search" });
    const codex = { provider: "codex", model: "gpt-6.1" };
    assert.deepEqual(found, [
      { chat: "mcp:login", name: "Release notes", ...codex, access: "full-access" },
      { chat: "mcp:b", name: "Slow tests", ...codex, access: "auto" },
    ]);
    assert.equal(chats[0].access, "full-access");
    assert.deepEqual(rest, {});
    assert.deepEqual([names(), chosen()], [["Release notes"], "Release notes"]);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).chats[0].name, "Release notes");
  });

  it("adds a chat of another project by its link, and warns its agent once", async (t) => {
    const { say, page, add, world, names, chosen, messages } = await setup(t);
    world(({ chats }) => chats.push(otherChat("thread:x", { title: "Shop", projectId: "q" })));
    const { chats } = await page({ type: "add", chat: LINK });
    assert.deepEqual([names(), chosen()], [["Login", "Shop"], "Shop"]);
    assert.equal(chats[1].model, "gpt-6.1");
    await add("mcp:login");
    assert.deepEqual([names().length, chosen()], [2, "Login"], "a second time only picks it");
    await add("thread:x");
    assert.deepEqual([names().length, chosen()], [2, "Shop"]);

    // The note would be a wrong answer to a question.
    world((now) => Object.assign(now.chats[1], { asks: true, delivery: "answered" }));
    assert.equal(await say("The blue one."), "Answered");
    world((now) => Object.assign(now.chats[1], { asks: false, delivery: "started" }));
    await say("Go on.");
    await say("Stop here.");
    const [first, second, third] = messages().Shop;
    assert.equal(first, "The blue one.");
    assert.match(second, /^Go on\.\n\n\(The messages in this chat are spoken/);
    assert.equal(third, "Stop here.");
    assert.deepEqual(messages().Login, []);
  });

  it("sends while its file cannot be saved, and saves it later", async (t) => {
    const { say, add, world, file, messages } = await setup(t);
    world(({ chats }) => chats.push(otherChat("thread:x", { title: "Shop", projectId: "q" })));
    fs.mkdirSync(`${file}.new`); // It cannot write there.
    await add(LINK);
    assert.equal(await say("one"), "Sent", "its first text, so the list changes");
    assert.equal(messages().Shop.length, 1);
    const saved = () => JSON.parse(fs.readFileSync(file, "utf8")).chats;
    assert.equal(saved().length, 1);
    fs.rmdirSync(`${file}.new`);
    await until(() => saved().length === 2);
    assert.equal(saved()[1].chat, "thread:x");
  });

  it("the page says why there is no list, and the chats stay", async (t) => {
    const { page, world, names, chosen } = await setup(t);
    world((now) => (now.modes = { all: "closed" }));
    const closed = "error: T3 Code is not running. Open it and try again.";
    assert.equal(await page({ type: "search" }), closed);
    assert.equal(await page({ type: "add", chat: "mcp:login" }), closed);
    for (const field of ["threadId", "title", "providerInstanceId", "model", "runtimeMode"]) {
      world((now) => {
        now.modes = {};
        now.chats = [otherChat("mcp:login", { [field]: undefined })];
      });
      assert.match(await page({ type: "search" }), /did not give its list/, field);
      if (field === "threadId") continue; // The fake one cannot find it.
      assert.match(await page({ type: "add", chat: "mcp:login" }), /cannot be added/, field);
    }
    assert.deepEqual([names(), chosen()], [["Login"], "Login"]);
  });

  it("an empty list is no error when there was never a No project chat", async (t) => {
    const { page, world } = await setup(t);
    world((now) => (now.modes = { list: "unknown" }));
    assert.deepEqual((await page({ type: "search" })).found, []);
  });

  it("says why a chat was not added", async (t) => {
    const { page, world, home, chosen } = await setup(t);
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
    assert.equal(chosen(), "Login");
  });
});

// Up to 0.1.79 the last place was always "New chat", and the plugin could make chats.
describe("the T3 Code plugin after an update", { concurrency: 4 }, () => {
  const account = { provider: "claudeAgent", model: "old-model" };
  const made = [
    { ...LOGIN, made: true, provider: "claudeAgent", model: "old-model", access: "full-access" },
    { ...LOGS, project: "q", needsNote: true },
  ];
  const old = inFile({ account, chats: made, next: "n" });
  const oldTargets = asTargets([...made, NEW_CHAT]);

  it("keeps the picked chat, its place and all others", async (t) => {
    const { say, world, names, chosen, file, messages } = await setup(t, old, {
      targets: oldTargets,
      chosen: "b",
    });
    world(inT3);
    assert.deepEqual([names(), chosen()], [["Login", "Logs"], "Logs"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { chats: made });
    assert.equal(await say("one"), "Sent");
    assert.match(messages().Logs[0], /^one\n\n\(The messages/);
    assert.deepEqual(messages().Login, []);
  });

  for (const [what, list, chosenId] of [
    ["New chat was picked", made, "n"],
    ["New chat was picked and one chat is left", [made[0]], "n"],
    ["New chat was the only one", [], "n"],
    ["the picked one is not on the list", [made[0]], "gone"],
  ]) {
    it(`picks nothing when ${what}`, async (t) => {
      const files = inFile({ account, chats: list, next: "n" });
      const { say, world, names, target, restart, pick } = await setup(t, files, {
        targets: asTargets([...list, NEW_CHAT]),
        chosen: chosenId,
      });
      world(inT3);
      assert.deepEqual([names(), target()], [list.map(({ name }) => name), null]);
      assert.equal(await say("one"), NOT_PICKED);
      await restart();
      assert.equal(await say("two"), NOT_PICKED);
      assert.deepEqual(world().calls, []);
      if (!list.length) return;
      pick("Login");
      assert.equal(await say("three"), "Sent");
    });
  }

  it("a text for the old New chat goes nowhere", async (t) => {
    const { say, world } = await setup(t, old, { targets: oldTargets, chosen: "n" });
    world(inT3);
    // The app has the old list until the new version has loaded, so a recording can start with it.
    assert.equal(await say("one", {}, { to: NEW_CHAT }), NOT_LISTED);
    assert.deepEqual(world().calls, []);
  });

  it("forgets a chat whose start had no answer", async (t) => {
    const lost = { id: "c", name: "Buy milk", made: true, starting: "Buy milk", at: Date.now() };
    const { say, world, names, target } = await setup(
      t,
      inFile({ account, chats: [lost, LOGIN], next: "n" }),
      { targets: asTargets([lost, LOGIN, NEW_CHAT]), chosen: "c" }
    );
    world(inT3);
    assert.deepEqual([names(), target()], [["Login"], null]);
    assert.equal(await say("one"), NOT_PICKED);
    assert.deepEqual(world().calls, []);
  });

  it("keeps the one chat of version 1, and the user picks it", async (t) => {
    const files = { "chat.json": '{"id":"mcp:a"}', "settings.json": JSON.stringify(account) };
    const { say, world, names, target, pick, restart, dataDir, messages } = await setup(t, files);
    world(inT3);
    assert.deepEqual([names(), target()], [["Voice chat"], null]);
    pick("Voice chat");
    await restart();
    assert.equal(await say("one"), "Sent");
    assert.deepEqual(messages(), { Login: ["one"], Logs: [] }, "its agent has the note already");
    for (const [file, content] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(dataDir, file), "utf8"), content);
    }
  });

  for (const content of ['{"id":', '{"starting":"Voice chat","at":1}', "null"]) {
    it(`starts empty when version 1 left ${content}`, async (t) => {
      const { say, names } = await setup(t, { "chat.json": content });
      assert.deepEqual(names(), []);
      assert.equal(await say("one"), NOT_PICKED);
    });
  }
});
