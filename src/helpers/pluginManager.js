const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const PluginHost = require("./pluginHost");
const { shorten } = PluginHost;

const PLUGIN_API = 3;
const MANIFEST = "only-whispers-plugin.json";
const HOTKEY_TYPES = ["dictation", "next-target"];
const isId = (value) => typeof value === "string" && /^[a-z0-9-]{1,50}$/.test(value);
// The plugin's own data, and folders and files that git, pnpm, macOS and Windows write.
const FOLDERS_NOT_CHECKED = new Set(["data", ".git", "node_modules"]);
const FILES_NOT_CHECKED = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
// The plugin that comes with the app. The app writes it to the plugins folder, and there it is a
// plugin like any other. It is outside app.asar, like pluginRunner.mjs.
const APP_PLUGIN = path
  .join(__dirname, "../../examples/plugins/t3code")
  .replace(/app\.asar([/\\])/, "app.asar.unpacked$1");
const APP_PLUGIN_ID = "t3code";
// Up to version 0.1.65 it ran from the app's own folder, with this id.
const OLD_APP_PLUGIN_ID = "app-t3code";
const REMOVE_HOTKEYS_DELAY_MS = 500;
const SAVE_RETRY_MS = 1000;
const READ_RETRY_MS = 200;
const RENAME_TRIES = 10;

const slotName = (id, hotkeyId) => `plugin:${id}:${hotkeyId}`;

function manifestError(message, code = "manifest") {
  return Object.assign(new Error(message), { code });
}

function readManifest(folder) {
  let manifest;
  try {
    // trim() also removes the mark (BOM) that some Windows editors write first.
    manifest = JSON.parse(fs.readFileSync(path.join(folder, MANIFEST), "utf8").trim());
  } catch (error) {
    throw manifestError(`${MANIFEST}: ${error.message}`);
  }
  const { api, name, description, main, page, hotkeys = [] } = manifest ?? {};
  if (!Number.isInteger(api) || api < 1) throw manifestError(i18nMain.t("plugins.errors.api"));
  // First, because a newer manifest can have other fields.
  if (api > PLUGIN_API) throw manifestError(`"api" is ${api}.`, "newer");
  // The Turn on dialog shows the name, so it cannot have line breaks or hidden characters.
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 30 ||
    /\p{C}|\p{Zl}|\p{Zp}/u.test(name)
  ) {
    throw manifestError(i18nMain.t("plugins.errors.name"));
  }
  const findFile = (field, value) => {
    const file = typeof value === "string" ? path.resolve(folder, value) : "";
    if (
      !file.startsWith(folder + path.sep) ||
      !fs.statSync(file, { throwIfNoEntry: false })?.isFile()
    ) {
      throw manifestError(i18nMain.t("plugins.errors.file", { field }));
    }
    return file;
  };
  const mainFile = findFile("main", main);
  const pageFile = page === undefined ? null : findFile("page", page);
  const ids = new Set();
  const good =
    Array.isArray(hotkeys) &&
    hotkeys.every(
      (hotkey) =>
        isId(hotkey?.id) &&
        !ids.has(hotkey.id) &&
        ids.add(hotkey.id) &&
        typeof hotkey.title === "string" &&
        hotkey.title.trim() &&
        HOTKEY_TYPES.includes(hotkey.type)
    );
  if (!good) {
    throw manifestError(i18nMain.t("plugins.errors.hotkeys"));
  }
  return {
    api,
    name: name.trim(),
    description: shorten(description, 80),
    main: mainFile,
    page: pageFile,
    hotkeys: hotkeys.map(({ id, title, type }) => ({
      id,
      title: title.trim().slice(0, 60),
      type,
    })),
  };
}

const isNotChecked = (name) =>
  // On Windows and macOS, "Data" is the data folder too.
  FOLDERS_NOT_CHECKED.has(name.toLowerCase()) || FILES_NOT_CHECKED.has(name);

async function hashFolder(folder, { main, page }, pageBytes) {
  const hash = crypto.createHash("sha256");
  const add = async (directory) => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(directory, entry.name);
      if (FILES_NOT_CHECKED.has(entry.name)) continue;
      if (directory === folder && isNotChecked(entry.name)) continue;
      if (entry.isDirectory()) {
        await add(file);
        continue;
      }
      const content = entry.isSymbolicLink()
        ? await fs.promises.readlink(file)
        : await fs.promises.readFile(file);
      hash.update(JSON.stringify([path.relative(folder, file), content.length])).update(content);
    }
  };
  await add(folder);
  // They can be behind a link or in a folder that is not checked.
  hash.update(await fs.promises.readFile(main));
  if (page) hash.update(pageBytes ?? (await fs.promises.readFile(page)));
  return hash.digest("hex");
}

const hashPlugin = async (folder) => hashFolder(folder, readManifest(folder));

// Another program, for example a virus scanner, can hold a new file for a moment.
async function rename(from, to) {
  for (let tries = 1; ; tries++) {
    try {
      return await fs.promises.rename(from, to);
    } catch (error) {
      if (tries === RENAME_TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
    }
  }
}

// Leaves what is there already.
async function moveNotChecked(from, to) {
  for (const name of await fs.promises.readdir(from)) {
    if (!isNotChecked(name) || fs.existsSync(path.join(to, name))) continue;
    await rename(path.join(from, name), path.join(to, name));
  }
}

// The new and the old version of a folder during replaceFiles. The list skips names with a dot.
const besideFolder = (folder) =>
  ["new", "old"].map((version) =>
    path.join(path.dirname(folder), `.${path.basename(folder)}.update-${version}`)
  );

// Puts new files in the folder and keeps the user's data there. The folder is always whole: it has
// the old version or the new one. written is the hash of the old one.
async function replaceFiles(folder, source, written) {
  const [next, last] = besideFolder(folder);
  try {
    await fs.promises.cp(source, next, { recursive: true });
    await rename(folder, last);
    if ((await hashPlugin(last)) !== written) throw new Error("The user changed it just now.");
    await moveNotChecked(last, next);
    await rename(next, folder);
  } catch (error) {
    await cleanUp(folder);
    throw error;
  }
  await cleanUp(folder).catch(() => {}); // The next start tries again.
}

// Also undoes a replaceFiles that an error or the end of the app cut.
async function cleanUp(folder) {
  const [next, last] = besideFolder(folder);
  if (fs.existsSync(last) && !fs.existsSync(folder)) {
    if (fs.existsSync(next)) await moveNotChecked(next, last);
    await rename(last, folder);
  }
  for (const rest of [next, last]) {
    // The user can make the folder again before the app starts. It gets the data too.
    if (fs.existsSync(rest) && fs.existsSync(folder)) await moveNotChecked(rest, folder);
    await fs.promises.rm(rest, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Up to 0.1.79 the list of the app's plugin also had "New chat", and chats that T3 Code never made.
// Gives only the targets that are a chat in T3 Code, as the new version does.
function keepRealChats(dataDir, targets) {
  try {
    const { chats } = JSON.parse(fs.readFileSync(path.join(dataDir, "chats.json"), "utf8"));
    return targets.filter((target) => chats.some(({ id, chat }) => chat && id === target.id));
  } catch {
    return []; // No recording starts before the new version gives its list, in a moment.
  }
}

// Plugins are folders with code in userData/plugins. The user turns each one on.
class PluginManager {
  constructor(
    userDataPath,
    {
      hotkeyManager,
      windowManager,
      confirmTurnOn,
      onHotkeysChanged,
      onFilesChanged,
      appPlugin = APP_PLUGIN,
    }
  ) {
    this.appPlugin = appPlugin;
    this.root = path.join(userDataPath, "plugins");
    this.oldAppPluginData = path.join(userDataPath, "plugin-data", OLD_APP_PLUGIN_ID);
    this.stateFile = path.join(userDataPath, "plugins.json");
    this.hotkeyManager = hotkeyManager;
    this.windowManager = windowManager;
    this.confirmTurnOn = confirmTurnOn;
    this.onHotkeysChanged = onHotkeysChanged;
    this.onFilesChanged = onFilesChanged;
    this.hosts = new Map(); // The plugins that are on.
    this.ended = new Map(); // The end of the last process of a plugin that was turned off.
    this.failed = new Map(); // Why the last Turn on did not work.
    this.turningOn = new Map(); // The host while it loads.
    this.lastRun = 0;
    this.lastPick = 0;
    // Per plugin: hotkeys (id to key), hash of the files while it is on, changed, the targets
    // with the id of the chosen one, onlyUserPicks: the plugin gave null as the choice, and
    // written: the hash of the files that the app wrote.
    this.state = new Map();
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      for (const [id, entry] of Object.entries(saved)) {
        this.state.set(id, { ...entry, hotkeys: new Map(Object.entries(entry.hotkeys)) });
      }
    } catch (error) {
      if (error.code !== "ENOENT") this._warn("Could not read plugins.json", error);
      // Another program holds the file. A broken file has no code.
      this.isStateHeld = Boolean(error.code) && error.code !== "ENOENT";
    }
  }

  _warn(message, error) {
    debugLogger.warn(message, { error: error.message }, "plugins");
  }

  // Another program can hold the file for a moment. That must not stop a Turn off.
  _save() {
    // This would replace the state of all plugins. The next start has it again.
    if (this.isStateHeld) {
      if (!this.isSaveSkipped) {
        debugLogger.warn("Plugin changes are not saved until the next start", {}, "plugins");
      }
      this.isSaveSkipped = true;
      return;
    }
    clearTimeout(this.saveRetry);
    const entries = [...this.state].map(([id, entry]) => [
      id,
      { ...entry, hotkeys: Object.fromEntries(entry.hotkeys) },
    ]);
    const content = JSON.stringify(Object.fromEntries(entries), null, 2);
    try {
      fs.writeFileSync(`${this.stateFile}.new`, content);
      fs.renameSync(`${this.stateFile}.new`, this.stateFile);
      this.saveRetry = null;
    } catch (error) {
      if (!this.saveRetry) this._warn("Could not save plugins.json", error);
      this.saveRetry = setTimeout(() => this._save(), SAVE_RETRY_MS).unref();
    }
  }

  // A plugin can set its targets before it was ever on.
  _entry(id) {
    if (!this.state.has(id)) this.state.set(id, { hotkeys: new Map() });
    return this.state.get(id);
  }

  _folder(id) {
    return path.join(this.root, id);
  }

  _readManifest(id) {
    if (!isId(id)) throw manifestError(i18nMain.t("plugins.errors.folderName"));
    return readManifest(this._folder(id));
  }

  _createHost(id, manifest, hash) {
    const folder = this._folder(id);
    const host = new PluginHost({
      main: manifest.main,
      dataDir: path.join(folder, "data"),
      ended: this.ended.get(id),
      onTargets: (targets, chosen) => this._setTargets(id, targets, chosen),
      verify: async () => {
        const read = () => hashFolder(folder, manifest);
        // Another program can hold a file for a moment. After that, a folder that is gone or
        // cannot be read is a change too.
        const now = await read()
          .catch(() => new Promise((r) => setTimeout(r, READ_RETRY_MS)).then(read))
          .catch(() => null);
        // After a quit, the next start checks the files again.
        if (now === hash || host.off) return;
        if (this.hosts.get(id) === host) this._turnOffChanged(id);
        throw new Error(i18nMain.t("plugins.errors.filesChanged"));
      },
    });
    host.manifest = manifest;
    host.run = ++this.lastRun;
    host.pick = 0; // The number of the last pick.
    return host;
  }

  // Writes the app's plugin when its folder is missing. After an update of the app, it gets the
  // new files, but only when it still has the ones that the app wrote.
  async _writeAppPlugin() {
    // Without the state, the app's own folder looks like one of the user.
    if (this.isStateHeld) return;
    const hash = await hashPlugin(this.appPlugin);
    const own = this.state.get(APP_PLUGIN_ID);
    const old = this.state.get(OLD_APP_PLUGIN_ID);
    // plugins.json was lost: a folder with exactly the app's files is the app's one.
    if (!own && !old && !fs.existsSync(this.oldAppPluginData)) {
      const now = await hashPlugin(this._folder(APP_PLUGIN_ID)).catch(() => null);
      if (now === hash) {
        this._entry(APP_PLUGIN_ID).written = hash;
        return this._save();
      }
    }
    const isUsers = fs.existsSync(this._folder(APP_PLUGIN_ID)) && !own?.written;
    // The user has an own plugin with this name, so the app's one gets its old id. Both work.
    const id = old?.written || isUsers ? OLD_APP_PLUGIN_ID : APP_PLUGIN_ID;
    const folder = this._folder(id);
    await cleanUp(folder);

    if (fs.existsSync(folder)) {
      const saved = this.state.get(id);
      // The user's own folder, or a link to one.
      if (!saved?.written || !fs.lstatSync(folder).isDirectory()) return;
      const now = await hashPlugin(folder).catch(() => null);
      if (now !== hash) {
        if (now !== saved.written) return; // The user changed it.
        await replaceFiles(folder, this.appPlugin, now);
      }
      if (saved.written !== hash) {
        if (saved.hash === saved.written) saved.hash = hash; // It stays on.
        saved.written = hash;
        this._save();
      }
    } else {
      const [next] = besideFolder(folder);
      const isMove = fs.existsSync(this.oldAppPluginData);
      await fs.promises.cp(this.appPlugin, next, { recursive: true });
      if (isMove) {
        await fs.promises.cp(this.oldAppPluginData, path.join(next, "data"), { recursive: true });
      }
      const saved = (own?.written ? own : old) ?? this._entry(id);
      if (saved === old) this.state.delete(OLD_APP_PLUGIN_ID);
      this.state.set(id, saved);
      // Version 0.1.65 did not check the files. A move that was cut has the new hash already.
      const isOn = isMove && saved.hash === (saved.written ?? "not checked");
      Object.assign(saved, { hash: isOn ? hash : undefined, changed: undefined, written: hash });
      this._save();
      // The folder comes last: without it, the next start does all of this again.
      if (this.saveRetry) throw new Error("plugins.json is not saved");
      await rename(next, folder);
    }
    // Not when 0.1.65 ran again after the move: then it has new data.
    if (id === OLD_APP_PLUGIN_ID || !this.state.has(OLD_APP_PLUGIN_ID)) {
      await fs.promises.rm(this.oldAppPluginData, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  // Startup. The app does not wait for a plugin to load.
  async restore() {
    this.writing = this._writeAppPlugin().catch((error) =>
      this._warn("Could not write the T3 Code plugin", error)
    );
    await this.writing;
    for (const [id, saved] of this.state) {
      if (!saved.hash) continue;
      // The app's plugin could not be written. It stays on for the next start.
      if ((saved.written || id === OLD_APP_PLUGIN_ID) && !fs.existsSync(this._folder(id))) continue;
      // The first start after 0.1.79. The choice stays, and it counts at once if it is a real chat.
      if (saved.hash === saved.written && !saved.onlyUserPicks) {
        saved.targets = keepRealChats(path.join(this._folder(id), "data"), saved.targets);
        saved.onlyUserPicks = true;
      }
      try {
        this.hosts.set(id, this._createHost(id, this._readManifest(id), saved.hash));
      } catch {
        this._turnOffChanged(id);
      }
    }
    if (!this.hosts.size) return;
    // The user can pick the key of a plugin for the normal hotkey while the plugin could not
    // get it. GNOME and KDE set the normal hotkey after this, so the plugin would take the key.
    const normalKey = await this.hotkeyManager.getSavedDictationHotkey();
    for (const id of [...this.hosts.keys()]) {
      const { hotkeys } = this.state.get(id);
      for (const [hotkeyId, key] of hotkeys) if (key === normalKey) hotkeys.delete(hotkeyId);
      // The start can turn it off, so the hotkeys come first.
      await this._registerHotkeys(id, { restoring: true });
      void this._start(id);
    }
  }

  // Loads the plugin in the background, so it is ready when the text is.
  _start(id) {
    return this.hosts
      .get(id)
      ?.start()
      .catch((error) => this._warn(`Plugin ${id} did not load`, error));
  }

  async _registerHotkeys(id, options) {
    const { hotkeys } = this.state.get(id);
    for (const [hotkeyId, key] of hotkeys) {
      const result = await this._registerHotkey(id, hotkeyId, key, options);
      if (!result || result.success) continue;
      this.hotkeyManager.notifyRestoreFailures(key, result);
      // Another hotkey of the app has it now. A start does not look at the other hotkeys,
      // so this key could win there.
      if (result.conflictSlot && !options?.restoring) {
        hotkeys.delete(hotkeyId);
        this._save();
      }
    }
    this.onHotkeysChanged();
  }

  async _registerHotkey(id, hotkeyId, key, options) {
    const host = this.hosts.get(id);
    if (!host) return null; // It was turned off in the meantime.
    const { manifest, run } = host;
    const hotkey = manifest.hotkeys.find((entry) => entry.id === hotkeyId);
    if (!hotkey) return null; // A new version of the plugin has no such hotkey.
    // This goes with each recording that the hotkey starts, up to send().
    const { title, type } = hotkey;
    const plugin = { slot: slotName(id, hotkeyId), run, name: manifest.name, title, type };
    return this.hotkeyManager.registerSlot(
      plugin.slot,
      key,
      this.windowManager.createPluginHotkeyCallback(plugin),
      { atomic: true, plugin, ...options }
    );
  }

  // The rows in Settings. Also finds changed files, so an author sees them at once.
  async list() {
    await this.writing;
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const ids = entries
      .filter((entry) => !entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
    // The user removed or renamed the folder of a plugin that is on.
    for (const id of this.hosts.keys()) if (!ids.includes(id)) this._turnOffChanged(id);
    return Promise.all(ids.map((id) => this._row(id)));
  }

  async _row(id) {
    await this.hosts
      .get(id)
      ?.verify()
      .catch(() => {});
    const host = this.hosts.get(id);
    const saved = this.state.get(id);
    if (host) {
      return {
        id,
        name: host.manifest.name,
        description: host.manifest.description,
        on: true,
        hotkeys: host.manifest.hotkeys.map((hotkey) => ({
          ...hotkey,
          key: saved.hotkeys.get(hotkey.id) ?? "",
          isPressOnly:
            this.hotkeyManager.isUsingNativeShortcut() &&
            !this.hotkeyManager.isPluginKeyHeldByDesktop(slotName(id, hotkey.id)),
        })),
        page: Boolean(host.manifest.page),
        problem: host.error ? { code: "failed", detail: host.error } : null,
      };
    }
    const row = {
      id,
      name: id,
      description: "",
      on: false,
      hotkeys: [],
      page: false,
      problem: null,
    };
    try {
      const { name, description } = this._readManifest(id);
      Object.assign(row, { name, description });
      if (this.failed.has(id)) row.problem = { code: "failed", detail: this.failed.get(id) };
      else if (saved?.changed) row.problem = { code: "changed" };
    } catch (error) {
      row.problem = { code: error.code, detail: error.message };
    }
    return row;
  }

  // Asks the user, but not about the files that the app wrote. Then it loads the plugin, which is
  // on only when it could load.
  async turnOn(id) {
    if (this.hosts.has(id) || this.turningOn.has(id)) return;
    this.turningOn.set(id, null);
    try {
      const manifest = this._readManifest(id);
      const folder = this._folder(id);
      // Before the question, so the yes is for these files.
      const hash = await hashFolder(folder, manifest);
      const fromApp = hash === this.state.get(id)?.written;
      if (!fromApp && !(await this.confirmTurnOn({ name: manifest.name, folder }))) return;
      const host = this._createHost(id, manifest, hash);
      this.turningOn.set(id, host);
      this.failed.delete(id);
      const oldTargets = this.state.get(id)?.targets;
      try {
        await host.start();
      } catch (error) {
        this.failed.set(id, host.error);
        this._warn(`Plugin ${id} did not load`, error);
        this.ended.set(id, host.stop());
        return;
      }
      this.hosts.set(id, host);
      const saved = this._entry(id);
      Object.assign(saved, { hash, changed: undefined });
      // Changed code can give no list any more, and then there is nothing to pick.
      if (saved.targets === oldTargets) saved.onlyUserPicks = undefined;
      this._save();
      await this._registerHotkeys(id);
    } finally {
      this.turningOn.delete(id);
    }
  }

  // Ends the texts of this plugin: the one being sent and the ones that wait.
  turnOff(id, changed = false) {
    const saved = this.state.get(id);
    if (!saved?.hash) return;
    const host = this.hosts.get(id);
    this.hosts.delete(id);
    Object.assign(saved, { hash: undefined, changed: changed || undefined });
    this._save();
    if (host) this.ended.set(id, host.stop());
    this._removeHotkeysLater(id);
  }

  _turnOffChanged(id) {
    const name = this.hosts.get(id)?.manifest.name ?? id;
    // A folder that the user removed needs no message.
    const exists = fs.existsSync(this._folder(id));
    this.turnOff(id, exists);
    if (exists) this.onFilesChanged(name);
  }

  // A running recording must still see its key go up. It can also start right now: the press
  // that finds changed files comes some milliseconds before its recording.
  _removeHotkeysLater(id) {
    setTimeout(() => this._removeHotkeys(id), REMOVE_HOTKEYS_DELAY_MS).unref();
  }

  _removeHotkeys(id) {
    if (this.hosts.has(id)) return; // It was turned on again.
    if (this.windowManager.isDictationActive()) return this._removeHotkeysLater(id);
    for (const hotkeyId of this.state.get(id).hotkeys.keys()) {
      this.hotkeyManager.unregisterSlot(slotName(id, hotkeyId));
    }
    this.onHotkeysChanged();
  }

  // An empty key removes the hotkey.
  async setHotkey(id, hotkeyId, key) {
    const saved = this.state.get(id);
    if (!this.hosts.has(id)) return { success: false };
    if (!key) {
      const removed = await this.hotkeyManager.unregisterSlot(slotName(id, hotkeyId));
      if (removed === false) return { success: false };
      saved.hotkeys.delete(hotkeyId);
    } else {
      // GNOME can wait for the user here, and Turn off must find the new key then.
      const old = saved.hotkeys.get(hotkeyId);
      saved.hotkeys.set(hotkeyId, key);
      const result = await this._registerHotkey(id, hotkeyId, key);
      if (!result?.success) {
        if (old) {
          saved.hotkeys.set(hotkeyId, old);
          // KDE removes the old hotkey before it refuses the new one.
          await this._registerHotkey(id, hotkeyId, old);
        } else saved.hotkeys.delete(hotkeyId);
        this._save();
        this.onHotkeysChanged();
        return { success: false, message: result?.error };
      }
    }
    this._save();
    this.onHotkeysChanged();
    return { success: true };
  }

  // The app holds the targets, so a switch works also while the plugin loads or sends a text.
  _setTargets(id, list, chosen) {
    const saved = this._entry(id);
    const targets = list.map((target) => ({ id: target.id, name: shorten(target.name, 80) }));
    const isThere = (wanted) => targets.some((target) => target.id === wanted);
    const onlyUserPicks = chosen === null || undefined;
    chosen ??= saved.chosen;
    if (!isThere(chosen)) {
      // The chosen one is gone, so the one at its place is next. With null, nothing is chosen.
      const place = (saved.targets ?? []).findIndex((target) => target.id === chosen);
      chosen = onlyUserPicks
        ? undefined
        : targets[Math.min(Math.max(place, 0), targets.length - 1)]?.id;
    }
    Object.assign(saved, { targets, chosen, onlyUserPicks });
    this._save();
    this._showTarget(id);
  }

  // True when only the user picks and nothing is picked. No recording starts then, and the pill
  // says where to pick, once per press.
  askForPick({ slot }, isRepeat) {
    const id = slot.split(":")[1];
    if (!this.state.get(id).onlyUserPicks || this.getTarget({ slot })) return false;
    if (isRepeat) return true;
    void this._start(id); // When its last start failed, it can still give a list with the choice.
    this._showTarget(id, { pressed: true });
    return true;
  }

  // A press of a "next-target" hotkey: one on from the target of the recording that runs, or from
  // the chosen one. After the last one comes the first one.
  next({ slot }, recordingTarget) {
    const [, id] = slot.split(":");
    const { targets, chosen } = this.state.get(id);
    if (!targets || this.askForPick({ slot })) return;
    if (!targets.length) return this._showTarget(id, { pressed: true });
    const index = targets.findIndex((target) => target.id === (recordingTarget?.id ?? chosen));
    this.choose(id, targets[(index + 1) % targets.length].id, { pressed: true });
  }

  // The picks have numbers, since the last one of the user counts and not the last one to arrive.
  choose(id, chosen, { pick = ++this.lastPick, pressed } = {}) {
    const saved = this.state.get(id);
    const host = this.hosts.get(id);
    if (!host || pick < host.pick || !saved.targets?.some(({ id }) => id === chosen)) return;
    host.pick = pick;
    saved.chosen = chosen;
    this._save();
    this._showTarget(id, { pressed });
  }

  // The plugin's page, and the targets that it shows first. Null when there is none.
  async getPage(id) {
    const manifest = this.hosts.get(id)?.manifest;
    if (!manifest?.page) return null;
    const bytes = await fs.promises.readFile(manifest.page);
    const saved = this.state.get(id);
    // Only the app's unchanged page can draw its list over the rows next to it.
    const fromApp =
      saved.written &&
      saved.hash === saved.written &&
      (await hashFolder(this._folder(id), manifest, bytes)) === saved.written;
    const { targets = [], chosen } = saved;
    return { html: bytes.toString("utf8"), targets, chosen, ...(fromApp && { fromApp: true }) };
  }

  // A message from the plugin's page. See PluginHost.page for the answer. It can pick a target for
  // the user, who can have closed Settings or picked another one since. Before api 3, a "pick" was
  // only data for the page.
  async callPage(id, message) {
    const host = this.hosts.get(id);
    const pick = ++this.lastPick;
    const answer = await host?.page(message);
    if (host?.manifest.api >= 3 && answer?.result?.pick) {
      this.choose(id, answer.result.pick, { pick });
    }
    return answer ?? null;
  }

  // Where a text of this plugin goes now. Null when nothing is chosen, undefined without a list.
  getTarget({ slot }) {
    const { targets, chosen } = this.state.get(slot.split(":")[1]);
    return targets && (targets.find((target) => target.id === chosen) ?? null);
  }

  _showTarget(id, { pressed = false } = {}) {
    const host = this.hosts.get(id);
    if (!host) return; // It loads for the first time, so no recording waits for it.
    const { targets, chosen, onlyUserPicks } = this.state.get(id);
    const index = targets.findIndex((target) => target.id === chosen);
    this.windowManager.sendPluginTarget({
      id,
      name: host.manifest.name,
      target: targets[index] ?? null,
      targets,
      place: `${index + 1}/${targets.length}`,
      pressed,
      onlyUserPicks: Boolean(onlyUserPicks),
    });
  }

  // A press of the plugin's hotkey: after a crash, the process starts while the user speaks.
  warm({ slot }) {
    void this._start(slot.split(":")[1]);
  }

  // One finished dictation. See PluginHost.dictate for the answer. A Turn off since the
  // hotkey was pressed ends this text too, also when the plugin is on again.
  async send({ slot, run, target }, text) {
    const [, id, hotkey] = slot.split(":");
    const host = this.hosts.get(id);
    return host?.run === run ? host.dictate({ hotkey, text, target: target?.id }) : { code: "off" };
  }

  stopAll() {
    if (this.saveRetry) this._save();
    const hosts = [...this.hosts.values(), ...this.turningOn.values()];
    return Promise.all(hosts.map((host) => host?.stop()));
  }
}

module.exports = PluginManager;
