const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const PluginHost = require("./pluginHost");
const { shorten } = PluginHost;

const PLUGIN_API = 2;
const MANIFEST = "only-whispers-plugin.json";
const HOTKEY_TYPES = ["dictation", "next-target"];
const isId = (value) => typeof value === "string" && /^[a-z0-9-]{1,50}$/.test(value);
// The plugin's own data, and folders and files that git, pnpm, macOS and Windows write.
const FOLDERS_NOT_CHECKED = new Set(["data", ".git", "node_modules"]);
const FILES_NOT_CHECKED = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
// The plugins that come with the app. An update of the app changes their code, so their files are
// not checked. They are outside app.asar, like pluginRunner.mjs.
const APP_PLUGINS = new Map([
  [
    "app-t3code",
    path
      .join(__dirname, "../../examples/plugins/t3code")
      .replace(/app\.asar([/\\])/, "app.asar.unpacked$1"),
  ],
]);
const REMOVE_HOTKEYS_DELAY_MS = 500;
const SAVE_RETRY_MS = 1000;
const READ_RETRY_MS = 200;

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

async function hashFolder(folder, { main, page }) {
  const hash = crypto.createHash("sha256");
  const add = async (directory) => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(directory, entry.name);
      if (FILES_NOT_CHECKED.has(entry.name)) continue;
      // On Windows and macOS, "Data" is the data folder too.
      if (directory === folder && FOLDERS_NOT_CHECKED.has(entry.name.toLowerCase())) continue;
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
  if (page) hash.update(await fs.promises.readFile(page));
  return hash.digest("hex");
}

// Plugins are folders with code: the app's own and the ones in userData/plugins. The user turns
// each one on.
class PluginManager {
  constructor(
    userDataPath,
    {
      hotkeyManager,
      windowManager,
      confirmTurnOn,
      onHotkeysChanged,
      onFilesChanged,
      appPlugins = APP_PLUGINS,
    }
  ) {
    this.appPlugins = appPlugins;
    this.root = path.join(userDataPath, "plugins");
    this.appPluginData = path.join(userDataPath, "plugin-data");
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
    // Per plugin: hotkeys (id to key), hash of the files while it is on, changed, and the
    // targets with the id of the chosen one.
    this.state = new Map();
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      for (const [id, entry] of Object.entries(saved)) {
        this.state.set(id, { ...entry, hotkeys: new Map(Object.entries(entry.hotkeys)) });
      }
    } catch (error) {
      if (error.code !== "ENOENT") this._warn("Could not read plugins.json", error);
    }
  }

  _warn(message, error) {
    debugLogger.warn(message, { error: error.message }, "plugins");
  }

  // Another program can hold the file for a moment. That must not stop a Turn off.
  _save() {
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
    return this.appPlugins.get(id) ?? path.join(this.root, id);
  }

  _readManifest(id) {
    if (!isId(id)) throw manifestError(i18nMain.t("plugins.errors.folderName"));
    return readManifest(this._folder(id));
  }

  _createHost(id, manifest, hash) {
    const folder = this._folder(id);
    const fromApp = this.appPlugins.has(id);
    const host = new PluginHost({
      main: manifest.main,
      // An update of the app replaces the folders of its own plugins.
      dataDir: fromApp ? path.join(this.appPluginData, id) : path.join(folder, "data"),
      ended: this.ended.get(id),
      onTargets: (targets, chosen) => this._setTargets(id, targets, chosen),
      verify: async () => {
        if (fromApp) return;
        const read = () => hashFolder(folder, manifest);
        // Another program can hold a file for a moment. After that, a folder that is gone or
        // cannot be read is a change too.
        const now = await read()
          .catch(() => new Promise((r) => setTimeout(r, READ_RETRY_MS)).then(read))
          .catch(() => null);
        if (now === hash) return;
        if (this.hosts.get(id) === host) this._turnOffChanged(id);
        throw new Error(i18nMain.t("plugins.errors.filesChanged"));
      },
    });
    host.manifest = manifest;
    host.run = ++this.lastRun;
    return host;
  }

  // Startup. The app does not wait for a plugin to load.
  async restore() {
    for (const [id, saved] of this.state) {
      if (!saved.hash) continue;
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
    const entries = await fs.promises.readdir(this.root, { withFileTypes: true }).catch(() => []);
    const names = entries
      .filter((entry) => !entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => entry.name);
    const ids = [...new Set([...this.appPlugins.keys(), ...names])];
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

  // Asks the user, then loads the plugin. It is on only when it could load.
  async turnOn(id) {
    if (this.hosts.has(id) || this.turningOn.has(id)) return;
    this.turningOn.set(id, null);
    try {
      const manifest = this._readManifest(id);
      const folder = this._folder(id);
      const fromApp = this.appPlugins.has(id);
      // Before the question, so the yes is for these files.
      const hash = fromApp ? "not checked" : await hashFolder(folder, manifest);
      if (!(await this.confirmTurnOn({ name: manifest.name, folder, fromApp }))) return;
      const host = this._createHost(id, manifest, hash);
      this.turningOn.set(id, host);
      this.failed.delete(id);
      try {
        await host.start();
      } catch (error) {
        this.failed.set(id, host.error);
        this._warn(`Plugin ${id} did not load`, error);
        this.ended.set(id, host.stop());
        return;
      }
      this.hosts.set(id, host);
      Object.assign(this._entry(id), { hash, changed: undefined });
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
      const result = await this._registerHotkey(id, hotkeyId, key);
      if (!result?.success) {
        // KDE removes the old hotkey before it refuses the new one.
        const old = saved.hotkeys.get(hotkeyId);
        if (old) await this._registerHotkey(id, hotkeyId, old);
        this.onHotkeysChanged();
        return { success: false, message: result?.error };
      }
      saved.hotkeys.set(hotkeyId, key);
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
    if (chosen === undefined) chosen = saved.chosen;
    if (!isThere(chosen)) {
      // The chosen one is gone, so the one at its place is next.
      const place = (saved.targets ?? []).findIndex((target) => target.id === chosen);
      chosen = targets[Math.min(Math.max(place, 0), targets.length - 1)]?.id;
    }
    Object.assign(saved, { targets, chosen });
    this._save();
    this._showTarget(id);
  }

  // A press of a "next-target" hotkey. After the last one comes the first one.
  next({ slot }) {
    const [, id] = slot.split(":");
    const { targets = [], chosen } = this.state.get(id);
    const index = targets.findIndex((target) => target.id === chosen);
    this.choose(id, targets[(index + 1) % targets.length]?.id, { pressed: true });
  }

  choose(id, chosen, options) {
    const saved = this.state.get(id);
    if (!this.hosts.has(id) || !saved.targets?.some((target) => target.id === chosen)) return;
    saved.chosen = chosen;
    this._save();
    this._showTarget(id, options);
  }

  // The plugin's page, and the targets that it shows first. Null when there is none.
  async getPage(id) {
    const file = this.hosts.get(id)?.manifest.page;
    if (!file) return null;
    const html = await fs.promises.readFile(file, "utf8");
    const { targets = [], chosen } = this.state.get(id);
    return { html, targets, chosen };
  }

  // A message from the plugin's page. See PluginHost.page for the answer.
  async callPage(id, message) {
    return this.hosts.get(id)?.page(message) ?? null;
  }

  // Where a text of this plugin goes now, or null.
  getTarget({ slot }) {
    const { targets = [], chosen } = this.state.get(slot.split(":")[1]);
    return targets.find((target) => target.id === chosen) ?? null;
  }

  _showTarget(id, { pressed = false } = {}) {
    const host = this.hosts.get(id);
    if (!host) return; // It loads for the first time, so no recording waits for it.
    const { targets, chosen } = this.state.get(id);
    const index = targets.findIndex((target) => target.id === chosen);
    this.windowManager.sendPluginTarget({
      id,
      name: host.manifest.name,
      target: targets[index] ?? null,
      targets,
      place: `${index + 1}/${targets.length}`,
      pressed,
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
