// Loaded only inside the test worker. Pause at a real SQLite boundary.
const { workerData } = require("node:worker_threads");
const Database = require("better-sqlite3");
const { paused, boundary } = workerData;
const transaction = Database.prototype.transaction;
Database.prototype.transaction = function (fn) {
  if (boundary === "writing" && !this.inTransaction) {
    const db = this;
    return transaction.call(this, function (...args) {
      if (!db.inTransaction) throw new Error("expected the SQLite writer");
      pause();
      return fn.apply(this, args);
    });
  }
  if (boundary === "busy" && !this.inTransaction) {
    const timeout = this.pragma("busy_timeout", { simple: true });
    this.pragma("busy_timeout = 0");
    try {
      this.exec("BEGIN IMMEDIATE; ROLLBACK");
      throw new Error("expected another writer");
    } catch (error) {
      if (error.code !== "SQLITE_BUSY") throw error;
    } finally {
      this.pragma("busy_timeout = " + timeout);
    }
    pause();
  }
  return transaction.call(this, fn);
};
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (sql) {
  if (boundary === "inserted" && sql === "SELECT database_id FROM library_versions") {
    const count = (table) =>
      prepare
        .call(this, "SELECT count(*) FROM " + table)
        .pluck()
        .get();
    if (count("custom_dictionary") !== 2 || count("library_receipts") !== 1)
      throw new Error("missing uncommitted changes");
    pause();
  }
  return prepare.call(this, sql);
};

function pause() {
  Atomics.store(paused, 0, 1);
  Atomics.notify(paused, 0);
  if (workerData.holdMs) {
    // Let this hold expire even if a broken desktop save blocks the event loop.
    Atomics.wait(paused, 1, 0, workerData.holdMs);
    return;
  }
  if (Atomics.wait(paused, 0, 1, 5000) === "timed-out") throw new Error("test did not release");
}
