const { fork } = require("child_process");
const fs = require("fs");
const path = require("path");
const { killProcessGroup } = require("../utils/process");
const { i18nMain } = require("./i18nMain");

const LOAD_LIMIT_MS = 10000;
const CALL_LIMIT_MS = 60000;
const PAGE_LIMIT_MS = 30000;
const RUNNER = path
  .join(__dirname, "pluginRunner.mjs")
  .replace(/app\.asar([/\\])/, "app.asar.unpacked$1");

// What a program needs from the system. Never pass process.env on: it holds the user's API keys.
const ENV_NAMES = [
  ...["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"],
  ...["USERPROFILE", "USERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA"],
  ...["ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"],
  ...["PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"],
  ...["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"],
  ...["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"],
  ...["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"],
  ...["XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP"],
];

function pluginEnv() {
  const env = { ELECTRON_RUN_AS_NODE: "1" };
  for (const name of ENV_NAMES) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

// One line of text from a plugin, short enough for the UI.
function shorten(value, length) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, 1000).replace(/\s+/g, " ").trim();
  return [...text].slice(0, length).join("");
}

function withLimit(promise, limitMs, message) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), limitMs);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Runs one plugin that is on: at most one process, and its dictations one at a time.
class PluginHost {
  // verify runs before each start of the process and throws when it must not start.
  // ended is the end of the last process of this plugin, from before a Turn off.
  // onTargets gets what the plugin gives to setTargets.
  constructor({
    main,
    dataDir,
    verify,
    onTargets,
    ended = Promise.resolve(),
    loadLimitMs,
    callLimitMs,
    pageLimitMs,
  }) {
    this.main = main;
    this.dataDir = dataDir;
    this.verify = verify;
    this.onTargets = onTargets;
    this.ended = ended;
    this.loadLimitMs = loadLimitMs ?? LOAD_LIMIT_MS;
    this.callLimitMs = callLimitMs ?? CALL_LIMIT_MS;
    this.pageLimitMs = pageLimitMs ?? PAGE_LIMIT_MS;
    this.queue = Promise.resolve();
    this.calls = new Map();
    this.lastCallId = 0;
    this.child = null;
    this.loading = null;
    this.error = ""; // Why the last start failed.
    this.off = false;
  }

  // Gives the loaded process. After a failed start or a crash, the next call starts a new one.
  start() {
    if (!this.loading) {
      const loading = this._load();
      this.loading = loading;
      const end = () => {
        if (this.loading === loading) this.loading = null;
      };
      loading.then(
        (child) => {
          this.error = "";
          child.once("exit", end);
        },
        (error) => {
          this.error = shorten(error.message, 200);
          end();
        }
      );
    }
    return this.loading;
  }

  async _load() {
    // Two processes of one plugin must never write the same files.
    await withLimit(this.ended, this.loadLimitMs, i18nMain.t("plugins.errors.stillRuns"));
    await this.verify();
    if (this.off) throw new Error("The plugin is off.");

    fs.mkdirSync(this.dataDir, { recursive: true });
    const log = fs.openSync(path.join(this.dataDir, "plugin.log"), "w");
    const child = fork(RUNNER, [this.main, this.dataDir], {
      cwd: this.dataDir,
      env: pluginEnv(),
      execArgv: [],
      // Its own group on macOS and Linux, so its programs can be stopped with it.
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", log, log, "ipc"],
    });
    fs.closeSync(log);
    this.child = child;
    this.ended = new Promise((resolve) => {
      const end = () => {
        // Programs that it started can go on after a crash. Windows ends them itself, but not
        // the ones behind a shell.
        if (process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {} // None is left.
        }
        if (this.child === child) {
          this.child = null;
          for (const finish of this.calls.values()) finish({ code: "stopped" });
        }
        resolve();
      };
      child.once("exit", end);
      child.on("error", () => child.pid || end());
    });

    const loaded = new Promise((resolve, reject) => {
      child.on("message", (message) => {
        if (message?.ready) resolve();
        else if (message?.failed !== undefined) reject(new Error(message.failed));
        else if (message?.targets) this.onTargets(message.targets, message.chosen);
        else this.calls.get(message?.id)?.(message);
      });
      const file = path.join(this.dataDir, "plugin.log");
      child.once("exit", () => reject(new Error(i18nMain.t("plugins.errors.ended", { file }))));
      child.on("error", reject);
    });
    try {
      await withLimit(loaded, this.loadLimitMs, i18nMain.t("plugins.errors.slow"));
    } catch (error) {
      this._kill(child);
      throw error;
    }
    return child;
  }

  _kill(child) {
    // First, so an answer that the process still gives while it ends does not count.
    for (const finish of this.calls.values()) finish({ code: "stopped" });
    this.loading = null; // The next start is a new process. It waits for the end of this one.
    killProcessGroup(child, "SIGKILL");
  }

  // Dictations go one at a time, in the order they were said. Never rejects.
  // { text } is the answer of the plugin. { code } says why there is none:
  //   error    the plugin gave the error in message
  //   start    it could not start, so the text was not sent
  //   off      it is off, so the text was not sent
  //   stopped  its process ended during the call, so the text may have arrived
  dictate(data) {
    const turn = this.queue.then(() => this._dictate(data));
    this.queue = turn;
    return turn;
  }

  async _dictate(data) {
    if (this.off) return { code: "off" };
    let child;
    try {
      child = await this.start();
    } catch (error) {
      return this.off ? { code: "off" } : { code: "start", message: shorten(error.message, 200) };
    }
    if (this.off) return { code: "off" };
    const stop = () => this._kill(child);
    const { code, result, error } = await this._call(
      child,
      "onDictation",
      data,
      this.callLimitMs,
      stop
    );
    if (code) return { code };
    if (error !== undefined) return { code: "error", message: shorten(error, 200) };
    return { text: shorten(result, 40) };
  }

  // A message from the plugin's page, also while a text is being sent. Gives { result } or
  // { error }. A page call that hangs does not end the process, so it never cuts a text.
  async page(message) {
    let child;
    try {
      child = await this.start();
    } catch (error) {
      return { error: shorten(error.message, 200) };
    }
    const stop = (finish) => finish({ code: "late" });
    const { code, result, error } = await this._call(
      child,
      "onPage",
      message,
      this.pageLimitMs,
      stop
    );
    if (code) return { error: i18nMain.t("plugins.errors.noAnswer") };
    return error !== undefined ? { error: shorten(error, 200) } : { result };
  }

  // Gives the answer of the plugin, or { code } when there is none.
  _call(child, event, data, limitMs, onLimit) {
    return new Promise((resolve) => {
      const id = ++this.lastCallId;
      const finish = (answer) => {
        clearTimeout(timer);
        this.calls.delete(id);
        resolve(answer);
      };
      const timer = setTimeout(onLimit, limitMs, finish);
      this.calls.set(id, finish);
      child.send({ id, event, data }, () => {}); // If this fails, the process ends too.
    });
  }

  // Turn off and quit. The running call ends as "stopped", the waiting ones as "off".
  stop() {
    this.off = true;
    if (this.child) this._kill(this.child);
    return this.ended;
  }
}

module.exports = PluginHost;
module.exports.shorten = shorten;
module.exports.pluginEnv = pluginEnv;
