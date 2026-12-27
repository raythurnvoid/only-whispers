const { parentPort, workerData } = require("node:worker_threads");
const Database = require("better-sqlite3");

const { validHandle } = require("./phoneLibraryStoreSchema");

function search(db, { query, cursor, anchor, d, databaseId }) {
  const versions = db
    .prepare("SELECT database_id, CAST(d AS TEXT) AS d FROM library_versions")
    .get();
  if (versions.database_id !== databaseId || versions.d !== d) return { error: "stale" };

  const folded = query.trim().toLowerCase();
  const match = `deleted_at IS NULL AND ${validHandle("client_dict_id")} AND instr(coalesce(folded,foldWord(word)), ?) > 0`;
  const found =
    anchor &&
    db
      .prepare(
        `SELECT id FROM custom_dictionary
    WHERE client_dict_id = ? AND ${match}`
      )
      .pluck()
      .get(anchor, folded);

  // Seek past at most 256 candidates per slice, including deleted rows and nonmatches.
  const deadline = performance.now() + 1000;
  function scan(back, start, count) {
    const order = back ? "DESC" : "ASC";
    const op = back ? "<" : ">";
    const bounds = db.prepare(
      `SELECT id FROM custom_dictionary WHERE id ${op} ? ORDER BY id ${order} LIMIT 256`
    );
    const page = db.prepare(`SELECT id, client_dict_id AS wordHandle, substr(word,1,181) AS preview
      FROM custom_dictionary WHERE id ${op} ? AND id ${back ? ">=" : "<="} ? AND ${match}
      ORDER BY id ${order} LIMIT ?`);
    let position = start;
    const rows = [];
    do {
      const keys = bounds.all(position);
      if (!keys.length) break;
      const end = keys.at(-1).id;
      rows.push(...page.all(position, end, folded, count + 1 - rows.length));
      if (rows.length > count) {
        rows.pop();
        return { rows, more: rows.at(-1).id };
      }
      if (keys.length < 256) break;
      position = end;
      if (performance.now() >= deadline) return { rows, more: position };
    } while (true);
    return { rows, more: null };
  }

  const back = !!cursor?.back;
  const { rows, more } = scan(back, cursor?.position ?? (found ? found - 1 : 0), 30);
  if (back) rows.reverse();
  const prior = found && scan(true, found, 1);
  const before = cursor || prior?.rows.length || prior?.more != null;
  const items = rows.map(({ wordHandle, preview }) => {
    const chars = Array.from(preview);
    const more = chars.length > 180;
    return { wordHandle, spelling: chars.slice(0, 180).join(""), more, ...(more && { part: 0 }) };
  });
  return {
    items,
    d,
    next: back ? rows.at(-1)?.id : more,
    previous: back ? more : before ? rows[0]?.id : null,
  };
}

try {
  const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
  let page;
  try {
    db.function("foldWord", (word) => word.toLowerCase());
    page = db.transaction(() => search(db, workerData))();
  } finally {
    db.close();
  }
  parentPort.postMessage(page);
} catch {
  parentPort.postMessage({ error: "failed" });
}
