// Use the very same predicates in the partial indexes, point reads and change triggers.
function visible(view, p = "") {
  const live = `${p}deleted_at IS NULL`;
  if (view === "desktop") return `${live} AND ${p}phone_state IN ('ready','restricted','private')`;
  const normal = `${p}phone_state = 'ready' AND ${p}status IN ('completed','failed')`;
  const restricted = `${p}phone_state = 'restricted' AND ${p}status IN ('completed','failed','discarded')`;
  return `${live} AND ${validHandle(p + "client_transcription_id")} AND (${
    view === "expanded" ? `(${normal}) OR (${restricted})` : normal
  })`;
}

function validHandle(key) {
  return `length(CAST(${key} AS BLOB)) BETWEEN 1 AND 256 AND
    ${key} NOT GLOB '*[^a-zA-Z0-9._-]*' AND instr(${key}, char(0)) = 0`;
}

const views = ["desktop", "ordinary", "sound", "expanded"];

function changed(columns) {
  return columns
    .split(" ")
    .map((name) => `OLD.${name} IS NOT NEW.${name}`)
    .join(" OR ");
}

function increment(view, event) {
  const before = visible(view, "OLD.");
  const after = visible(view, "NEW.");
  if (event === "insert") return `CASE WHEN ${after} THEN 1 ELSE 0 END`;
  if (event === "delete") return `CASE WHEN ${before} THEN 1 ELSE 0 END`;

  const fields = [changed("client_transcription_id timestamp status")];
  if (view === "desktop") {
    fields.push(changed("text raw_text error_code error_message provider model phone_state"));
  } else {
    fields.push(
      `(NEW.status != 'discarded' AND OLD.text IS NOT NEW.text)`,
      `(NEW.status = 'completed' AND OLD.raw_text IS NOT NEW.raw_text)`,
      `(NEW.status = 'failed' AND OLD.error_code IS NOT NEW.error_code)`
    );
  }
  if (view !== "ordinary") {
    fields.push(
      "OLD.has_audio IS NOT NEW.has_audio",
      "(NEW.has_audio = 1 AND OLD.audio_duration_ms IS NOT NEW.audio_duration_ms)",
      `(NEW.has_audio = 1 AND NEW.status != 'discarded' AND (${changed("reference_text stt_raw_text")}))`
    );
  }
  return `CASE WHEN coalesce((${before}),0) != coalesce((${after}),0)
    OR ((${after}) AND (${fields.join(" OR ")})) THEN 1 ELSE 0 END`;
}

function installLibrary(db) {
  db.function("foldWord", (word) => word.toLowerCase());
  db.transaction(() => {
    if (!db.pragma("table_info(transcriptions)").some((col) => col.name === "phone_state")) {
      db.exec(`
        ALTER TABLE transcriptions ADD COLUMN phone_state TEXT DEFAULT 'ready';
        UPDATE transcriptions SET phone_state = 'restricted' WHERE status = 'discarded';
        ALTER TABLE transcriptions ADD COLUMN sort_at TEXT GENERATED ALWAYS AS (coalesce(timestamp,'')) VIRTUAL;
        ${views.map((v) => `ALTER TABLE transcriptions ADD COLUMN ${v}_rev INTEGER NOT NULL DEFAULT 1;`).join("\n")}
        DROP TRIGGER IF EXISTS clear_transcription_review;
        ALTER TABLE custom_dictionary ADD COLUMN folded TEXT;
        ALTER TABLE custom_dictionary ADD COLUMN word_rev INTEGER NOT NULL DEFAULT 1;
        UPDATE custom_dictionary SET folded = foldWord(word);
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS library_versions (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        database_id TEXT NOT NULL, initialized INTEGER NOT NULL DEFAULT 0,
        d INTEGER NOT NULL DEFAULT 1,
        ${views.map((v) => `${v} INTEGER NOT NULL DEFAULT 1`).join(", ")}
      );
      INSERT OR IGNORE INTO library_versions (singleton, database_id) VALUES (1, lower(hex(randomblob(16))));
      CREATE TABLE IF NOT EXISTS library_receipts (
        peer TEXT NOT NULL, operation TEXT NOT NULL, scope TEXT NOT NULL, action TEXT NOT NULL,
        target TEXT, expires INTEGER NOT NULL, PRIMARY KEY (peer, operation)
      );
      CREATE INDEX IF NOT EXISTS home_ordinary ON transcriptions(sort_at DESC, id DESC)
        WHERE ${visible("ordinary")};
      CREATE INDEX IF NOT EXISTS home_expanded ON transcriptions(sort_at DESC, id DESC)
        WHERE ${visible("expanded")};
      CREATE INDEX IF NOT EXISTS home_desktop ON transcriptions(timestamp DESC, id DESC)
        WHERE ${visible("desktop")};
      CREATE INDEX IF NOT EXISTS word_match ON custom_dictionary(folded, (deleted_at IS NULL) DESC, id);

      CREATE TRIGGER IF NOT EXISTS restrict_discarded AFTER INSERT ON transcriptions
        WHEN NEW.status = 'discarded' AND NEW.phone_state = 'ready'
        BEGIN UPDATE transcriptions SET phone_state = 'restricted' WHERE id = NEW.id; END;

      CREATE TRIGGER IF NOT EXISTS keep_restriction BEFORE UPDATE OF phone_state ON transcriptions
        WHEN OLD.phone_state IS NOT NEW.phone_state AND (
          OLD.phone_state IS NULL OR OLD.phone_state NOT IN ('ready','restricted','pending')
          OR (OLD.phone_state = 'restricted' AND NEW.phone_state != 'private'))
        BEGIN SELECT RAISE(ABORT, 'restricted'); END;

      CREATE TRIGGER IF NOT EXISTS dictionary_insert AFTER INSERT ON custom_dictionary
        WHEN NEW.deleted_at IS NULL
        BEGIN UPDATE library_versions SET d = d + 1; END;
      CREATE TRIGGER IF NOT EXISTS dictionary_delete AFTER DELETE ON custom_dictionary
        WHEN OLD.deleted_at IS NULL
        BEGIN UPDATE library_versions SET d = d + 1; END;
      CREATE TRIGGER IF NOT EXISTS dictionary_change
        AFTER UPDATE OF word, source, deleted_at, client_dict_id ON custom_dictionary
        WHEN ${changed("word source deleted_at client_dict_id")}
        BEGIN
          UPDATE library_versions SET d = d + 1 WHERE OLD.deleted_at IS NULL OR NEW.deleted_at IS NULL;
          UPDATE custom_dictionary SET word_rev = word_rev + 1,
            folded = CASE WHEN OLD.word IS NOT NEW.word AND OLD.folded IS NEW.folded THEN NULL ELSE NEW.folded END
            WHERE id = NEW.id;
        END;
    `);

    for (const event of ["insert", "delete", "update"]) {
      // Keep review cleanup and versioning together. A lost clip changes only the sound views.
      const update = event === "update";
      const name = update ? "clear_transcription_review" : `history_${event}`;
      const counters = views.map((v) => `${v} = ${v} + ${increment(v, event)}`);
      const revisions = views.map((v) => `${v}_rev = ${v}_rev + ${increment(v, event)}`);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON transcriptions
        ${
          update
            ? `WHEN OLD.desktop_rev = NEW.desktop_rev AND (
          ${changed("phone_state status text raw_text timestamp deleted_at client_transcription_id error_code error_message has_audio audio_duration_ms provider model reference_text stt_raw_text")})`
            : ""
        }
        BEGIN
          UPDATE library_versions SET ${counters.join(", ")};
          ${
            update
              ? `
            UPDATE transcriptions SET ${revisions.join(", ")} WHERE id = NEW.id;
            UPDATE transcriptions SET reference_text = NULL, stt_raw_text = NULL,
              stt_provider = NULL, stt_model = NULL, stt_latency_ms = NULL, stt_app_version = NULL
              WHERE id = NEW.id AND (NEW.deleted_at IS NOT NULL OR (OLD.has_audio = 1 AND NEW.has_audio = 0));
          `
              : ""
          }
        END;
      `);
    }
  })();
}

module.exports = { installLibrary, visible, validHandle };
