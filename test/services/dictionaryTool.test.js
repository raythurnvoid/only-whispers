const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/services/tools/dictionaryTool.ts");

function harness(words) {
  const calls = [];
  return {
    calls,
    actions: {
      getDictionary: () => words,
      updateDictionary: async (changes) => {
        calls.push(changes);
        return true;
      },
    },
  };
}

test("adds new words and removes existing ones case-insensitively in one call", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["only-whispers", "Parakeat"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ add: [" Parakeet ", "Orukeet"], remove: ["parakeat"] });

  assert.deepEqual(calls, [{ add: ["Parakeet", "Orukeet"], remove: ["Parakeat"] }]);
  assert.deepEqual(result, {
    success: true,
    data: {
      added: ["Parakeet", "Orukeet"],
      removed: ["Parakeat"],
      alreadyPresent: [],
      notFound: [],
    },
    displayText: 'Added "Parakeet", "Orukeet"; Removed "Parakeat"',
  });
});

test("a capitalization change sends both spellings together", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["Mint"]);
  const tool = createUpdateDictionaryTool(actions);
  await tool.execute({ add: ["MINT"], remove: ["mint"] });
  assert.deepEqual(calls, [{ add: ["MINT"], remove: ["Mint"] }]);
});

test("a rejected Dictionary write never reports success", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions } = harness([]);
  actions.updateDictionary = async () => false;
  const result = await createUpdateDictionaryTool(actions).execute({ add: ["Mint"] });
  assert.equal(result.success, false);
  assert.equal(result.data, null);
});

test("words already present are reported instead of re-added", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["only-whispers"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ add: ["only-whispers"] });

  assert.equal(calls.length, 0);
  assert.equal(result.success, false);
  assert.equal(result.displayText, 'Already in the dictionary: "only-whispers"');
});

test("removing a word that is not there fails without writing", async () => {
  const { createUpdateDictionaryTool } = await load();
  const { actions, calls } = harness(["only-whispers"]);
  const tool = createUpdateDictionaryTool(actions);

  const result = await tool.execute({ remove: ["Whisper"] });

  assert.equal(calls.length, 0);
  assert.deepEqual(result, {
    success: false,
    data: null,
    displayText: 'Not in the dictionary: "Whisper"',
  });
});

test("the tool is a write tool", async () => {
  const { createUpdateDictionaryTool } = await load();
  const tool = createUpdateDictionaryTool(harness([]).actions);
  assert.equal(tool.name, "update_dictionary");
  assert.equal(tool.readOnly, false);
});
