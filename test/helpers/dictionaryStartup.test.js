const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");

for (const [label, original, cache, expected] of [
  ["keeps newer words in SQLite", ["Blue", "Gold"], ["Blue"], ["Blue", "Gold"]],
  ["imports a legacy list once", [], ["Blue", "Gold"], ["Blue", "Gold"]],
  ["keeps an empty list", [], [], []],
  ["keeps SQLite with an empty cache", ["Mint"], [], ["Mint"]],
]) {
  test(`Dictionary startup ${label}`, (t) => {
    const db = createDb(t);
    if (!db) return;
    if (original.length) db.setDictionary(original);
    const saved = db.library.initializeDictionary(cache);
    assert.deepEqual(saved.words, expected);
    assert.deepEqual(db.library.initializeDictionary(["Late"]), saved);
    assert.deepEqual(db.getDictionary(), expected);
  });
}
