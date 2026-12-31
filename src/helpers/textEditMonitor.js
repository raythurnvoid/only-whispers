const { spawn, execFile } = require("child_process");
const path = require("path");
const EventEmitter = require("events");
const fs = require("fs");
const debugLogger = require("./debugLogger");
const { fieldSteps, caretChecks } = require("./startTimingLog");

const POLL_INTERVAL_MS = 500;
const INITIAL_QUERY_DELAY_MS = 500; // Wait for paste to settle in target app
const INITIAL_QUERY_RETRIES = 4; // Retry if AXValue is empty (paste not yet processed)
const INITIAL_QUERY_RETRY_DELAY_MS = 300;
const ACTIVATE_CONFIRM_RETRIES = 6; // Poll the frontmost app until activation lands
const ACTIVATE_CONFIRM_DELAY_MS = 25;
// One dictation triggers target captures from several call sites (hotkey press,
// toggle path, recording start) within a few hundred ms; reuse the result
// across that burst. Kept short so back-to-back dictations in different apps
// still get a fresh capture.
const TARGET_CAPTURE_FRESHNESS_MS = 250;
// Must outlast the binary's retry ladder (5 attempts, 300ms apart, ~1.25s): a
// killed run's verdict is discarded, so a tighter timeout means the app below is
// never learned and every read pays the full ladder.
const SELECTED_TEXT_TIMEOUT_MS = 1600;
// `--app-context` output keys and the context field each one fills.
const APP_CONTEXT_FIELDS = {
  APP_NAME: "appName",
  BUNDLE_ID: "bundleId",
  WINDOW_TITLE: "windowTitle",
  URL_HOST: "urlHost",
};
// AXError -25212 (kAXErrorNoValue) on the focused-element read is how
// Chromium/Electron apps respond while their AX tree is dormant, making the
// native binary's 5-attempt retry (~1.2s) dead time on every read. A single
// -25212 line can also be transient (the tree may wake mid-run — the binary
// then logs "Got focused element on attempt N"), so only a run where the
// element never resolved and every attempt failed with -25212 marks the app
// as unsupported for this session.
function isPersistentAxNoValueFailure(stderr) {
  const text = stderr || "";
  if (text.includes("Got focused element")) return false;
  const attemptCodes = text.match(/\(error: -?\d+\)/g) || [];
  return attemptCodes.length > 0 && attemptCodes.every((code) => code === "(error: -25212)");
}

// Monitoring is strictly read-only: never write AXEnhancedUserInterface (or any
// AX attribute) on the target app to force its accessibility tree. Flipping that
// flag switches the whole process into screen-reader mode for its lifetime and
// blurs the focused editor in some Chromium apps (Claude Desktop, claude.ai),
// so every dictation after the first pasted into a field that no longer had
// keyboard focus. Modern Chromium builds the tree on demand when our
// reads arrive; where it doesn't, we skip auto-learn for that paste instead.

// Read the exact current selection without touching the clipboard. Prefixes
// distinguish an empty selection from an inaccessible target so selection
// editing can fail closed when Accessibility cannot inspect the focused field.
const MACOS_AX_SELECTED_TEXT_SCRIPT = (pid) =>
  `tell application "System Events"\n` +
  `\ttry\n` +
  `\t\tset targetProc to first application process whose unix id is ${pid}\n` +
  `\t\tset focAttr to value of attribute "AXFocusedUIElement" of targetProc\n` +
  `\t\tif focAttr is missing value then return "UNAVAILABLE:"\n` +
  `\t\tset selectedValue to value of attribute "AXSelectedText" of focAttr\n` +
  `\t\tif selectedValue is missing value or selectedValue is "" then return "NONE:"\n` +
  `\t\treturn "SELECTED:" & selectedValue\n` +
  `\ton error\n` +
  `\t\treturn "UNAVAILABLE:"\n` +
  `\tend try\n` +
  `end tell`;

// AppleScript to read the focused text field value from a specific app by PID.
// Using PID avoids the problem where the Electron overlay is "frontmost".
// Tries AXValue first, then falls back to AXStringForRange for apps that
// implement parameterized text attributes but not AXValue directly.
const MACOS_AX_SCRIPT_BY_PID = (pid) =>
  `tell application "System Events"\n` +
  `\tset targetProc to first application process whose unix id is ${pid}\n` +
  `\tset focAttr to value of attribute "AXFocusedUIElement" of targetProc\n` +
  `\tif focAttr is missing value then return ""\n` +
  `\ttry\n` +
  `\t\tset val to value of attribute "AXValue" of focAttr\n` +
  `\t\tif val is not missing value and val is not "" then return val\n` +
  `\tend try\n` +
  `\ttry\n` +
  `\t\tset charCount to value of attribute "AXNumberOfCharacters" of focAttr\n` +
  `\t\tif charCount is greater than 0 then\n` +
  `\t\t\treturn value of attribute "AXSelectedText" of focAttr\n` +
  `\t\tend if\n` +
  `\tend try\n` +
  `\treturn ""\n` +
  `end tell`;

// Reads the lines after the verdict: "FIELD_CONTEXT 1", "PID <n>" (Windows
// also "WINDOW <foreground hwnd>"), then "UNKNOWN" or the BEFORE/SELECTED/AFTER
// base64 parts and AT_START/AT_END.
function parseFieldContext(lines) {
  if (lines[0] !== "FIELD_CONTEXT 1") return null;
  const values = {};
  for (const line of lines.slice(1)) {
    const space = line.indexOf(" ");
    values[space === -1 ? line : line.slice(0, space)] = space === -1 ? "" : line.slice(space + 1);
  }
  const pid = Number(values.PID);
  if ("UNKNOWN" in values || !pid || !("BEFORE_B64" in values) || !("AFTER_B64" in values)) {
    return { status: "unknown" };
  }
  const text = (key) => Buffer.from(values[key] || "", "base64").toString("utf8");
  return {
    pid,
    window: values.WINDOW ? parseInt(values.WINDOW, 16) : null,
    before: text("BEFORE_B64"),
    selected: text("SELECTED_B64"),
    after: text("AFTER_B64"),
    atStart: values.AT_START === "1",
    atEnd: values.AT_END === "1",
  };
}

class TextEditMonitor extends EventEmitter {
  constructor() {
    super();
    this.process = null;
    this.currentOriginalText = null;
    this._monitorGeneration = 0;
    this.timeout = null;
    this._pollInterval = null;
    this._lastValue = null;
    this._stdoutBuffer = "";
    this.lastTargetPid = null;
    this._captureTargetPromise = null;
    this._lastCaptureAt = 0;
    this._windowBounds = null;
    // PIDs whose AX tree never yields a focused element (see
    // isPersistentAxNoValueFailure). A recycled PID only costs a detour via
    // AppleScript, which is still correct.
    this._nativeSelectionUnsupportedPids = new Set();
  }

  /**
   * macOS: capture the active app's PID via NSWorkspace before the overlay steals focus.
   * Must be called at hotkey press time, BEFORE showDictationPanel()/mainWindow.show().
   * NSWorkspace.frontmostApplication correctly identifies the key window owner,
   * ignoring panel-type windows like the only-whispers overlay.
   *
   * Resolves with the captured PID (or null). At most one lookup runs at a
   * time: concurrent calls share the in-flight lookup, so an older lookup can
   * never overwrite a newer target, and a just-captured result is reused
   * briefly so the press-time and recording-start captures of one dictation
   * cost a single osascript spawn instead of several.
   */
  captureTargetPid() {
    if (process.platform !== "darwin") return Promise.resolve(null);
    if (this._captureTargetPromise) return this._captureTargetPromise;
    if (
      this.lastTargetPid !== null &&
      Date.now() - this._lastCaptureAt < TARGET_CAPTURE_FRESHNESS_MS
    ) {
      return Promise.resolve(this.lastTargetPid);
    }
    this.lastTargetPid = null;
    this._captureTargetPromise = this._readFrontmostPid().then((pid) => {
      this._captureTargetPromise = null;
      this._lastCaptureAt = Date.now();
      this.lastTargetPid = pid;
      debugLogger.debug("[TextEditMonitor] Captured target PID", { pid });
      return pid;
    });
    return this._captureTargetPromise;
  }

  /**
   * macOS: resolve the frontmost app's PID, or null if it can't be read.
   */
  _readFrontmostPid() {
    return new Promise((resolve) => {
      if (process.platform !== "darwin") {
        resolve(null);
        return;
      }
      const script =
        'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier';
      execFile(
        "osascript",
        ["-l", "JavaScript", "-e", script],
        { timeout: 2000 },
        (err, stdout) => {
          const pid = err ? NaN : parseInt(stdout.trim(), 10);
          resolve(isNaN(pid) ? null : pid);
        }
      );
    });
  }

  /**
   * macOS: request activation of the app with the given PID, bringing all its
   * windows forward (AllWindows|IgnoringOtherApps) so one becomes key. Scans
   * runningApplications because NSRunningApplication's PID lookup returns nil under JXA.
   */
  _activateApp(pid) {
    return new Promise((resolve) => {
      const script = `
        ObjC.import("AppKit");
        const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
        for (let i = 0; i < apps.count; i++) {
          const a = apps.objectAtIndex(i);
          if (a.processIdentifier === ${pid}) { a.activateWithOptions(3); break; }
        }
      `;
      execFile("osascript", ["-l", "JavaScript", "-e", script], { timeout: 2000 }, () => resolve());
    });
  }

  /**
   * macOS: make the app frontmost before a selection edit lands (#668).
   * Resolves true once it is confirmed frontmost. If it is already frontmost we
   * do nothing: re-activating an already-active Chromium app (e.g. Claude
   * Desktop) drops its field's first responder, and skipping also avoids a
   * needless activation round-trip. Otherwise we activate and poll until the OS
   * reports it frontmost, the macOS analogue of `xdotool windowactivate --sync`.
   */
  async activatePid(pid) {
    if (process.platform !== "darwin" || !pid) return false;
    if ((await this._readFrontmostPid()) === pid) return true;

    await this._activateApp(pid);
    for (let i = 0; i < ACTIVATE_CONFIRM_RETRIES; i++) {
      await new Promise((resolve) => setTimeout(resolve, ACTIVATE_CONFIRM_DELAY_MS));
      if ((await this._readFrontmostPid()) === pid) {
        debugLogger.debug("[TextEditMonitor] Activated target PID", { pid });
        return true;
      }
    }
    debugLogger.debug("[TextEditMonitor] Target did not become frontmost", { pid });
    return false;
  }

  getSelectedText(pid, timeoutMs = SELECTED_TEXT_TIMEOUT_MS) {
    return new Promise((resolve) => {
      if (process.platform !== "darwin" || !pid) {
        resolve({ state: "unavailable" });
        return;
      }

      const resolved = this.resolveBinary();
      if (resolved && !this._nativeSelectionUnsupportedPids.has(pid)) {
        execFile(
          resolved.command,
          [...resolved.args, "--selected-text", String(pid)],
          { timeout: timeoutMs },
          (error, stdout, stderr) => {
            const output = stdout.replace(/\n$/, "");
            if (output === "EDITABLE_NONE:") {
              resolve({ state: "none", editable: true });
              return;
            }
            if (output === "NONE:") {
              resolve({ state: "none" });
              return;
            }
            // The focused element resolved but is the bare window — the
            // dormant-Chromium signature. The selection state is unreadable,
            // not empty; the caller's synthetic-copy fallback can still read it.
            if (output === "UNKNOWN:") {
              resolve({ state: "unknown" });
              return;
            }
            if (output.startsWith("SELECTED_B64:")) {
              try {
                resolve({
                  state: "selected",
                  text: Buffer.from(output.slice("SELECTED_B64:".length), "base64").toString(
                    "utf8"
                  ),
                });
                return;
              } catch (decodeError) {
                debugLogger.debug("[TextEditMonitor] Failed to decode native selected text", {
                  error: decodeError.message,
                });
              }
            }
            if (output.startsWith("SELECTED:")) {
              resolve({ state: "selected", text: output.slice("SELECTED:".length) });
              return;
            }

            // A timeout-killed child never finished the retry ladder — the
            // tree could have woken on a later attempt — so only a completed
            // run's verdict counts (the untimed monitor path also teaches).
            if (!error?.killed && isPersistentAxNoValueFailure(stderr || error?.message || "")) {
              this._nativeSelectionUnsupportedPids.add(pid);
            }
            debugLogger.debug(
              "[TextEditMonitor] Native selected-text read unavailable; trying AppleScript",
              {
                pid,
                error: error?.message || null,
                stderr: stderr?.trim() || null,
                nativeSkippedNextTime: this._nativeSelectionUnsupportedPids.has(pid),
              }
            );
            this._getSelectedTextViaAppleScript(pid, timeoutMs, resolve);
          }
        );
        return;
      }

      this._getSelectedTextViaAppleScript(pid, timeoutMs, resolve);
    });
  }

  _getSelectedTextViaAppleScript(pid, timeoutMs, resolve) {
    execFile(
      "osascript",
      ["-e", MACOS_AX_SELECTED_TEXT_SCRIPT(pid)],
      { timeout: timeoutMs },
      (err, stdout) => {
        if (err) {
          resolve({ state: "unavailable" });
          return;
        }

        // The AppleScript never reports an editable caret (only the native
        // binary emits EDITABLE_NONE:), so this fallback can read selections
        // but never produce a caret delivery target — panel-first by design.
        const output = stdout.replace(/\n$/, "");
        if (output === "NONE:") {
          resolve({ state: "none" });
        } else if (output.startsWith("SELECTED:")) {
          resolve({ state: "selected", text: output.slice("SELECTED:".length) });
        } else {
          resolve({ state: "unavailable" });
        }
      }
    );
  }

  // Resolves "editable" | "not_editable" | "unknown". "unknown" means
  // accessibility cannot see the focused field at all: the macOS
  // dormant-Chromium signature, or NO_ELEMENT (a Linux app without AT-SPI, or a
  // failed Windows UIA read). The default timeout reuses SELECTED_TEXT_TIMEOUT_MS
  // because a dormant tree's verdict only arrives after the same retry ladder.
  // With fieldContext ({ before, after } in characters, needs allowSelection)
  // it resolves { verdict, context } instead: context is { pid, window,
  // before, selected, after, atStart, atEnd }, { status: "unknown" }, or null when the
  // binary printed no FIELD_CONTEXT line (an older binary). Never logs the text.
  // After contextTimeoutMs an "editable" no longer waits for its context.
  async isFocusedEditable(
    target,
    timeoutMs = SELECTED_TEXT_TIMEOUT_MS,
    { allowSelection = false, fieldContext = null, details, contextTimeoutMs = timeoutMs } = {}
  ) {
    const withContext = allowSelection && !!fieldContext;
    const result = (verdict, context = null) => (withContext ? { verdict, context } : verdict);
    const resolved = this.resolveBinary();
    if (!resolved) return result("not_editable");

    let args;
    if (process.platform === "darwin") {
      const pid = target?.kind === "mac-pid" ? target.pid : this.lastTargetPid;
      if (!pid) return result("not_editable");
      args = [...resolved.args, "--editable-target", String(pid)];
    } else if (process.platform === "linux") {
      // The probe answers only for the target process's active window, so a
      // target whose process can't be resolved is never a caret.
      if (!target?.pid) return result("not_editable");
      args = [...resolved.args, "--probe-editable", String(target.pid)];
    } else {
      args = [...resolved.args, "--probe-editable"];
    }
    // An older binary ignores it and refuses a selection.
    if (allowSelection) args.push("--allow-selection");
    // Always after the probe flags, so an older binary ignores it and still
    // prints only its verdict (it never falls into watch mode).
    if (withContext) {
      args.push("--field-context", String(fieldContext.before), String(fieldContext.after));
    }

    // The verdict is the first output line. A stale binary that predates the
    // probe flag falls into monitor mode instead: it blocks reading stdin,
    // then emits its monitor output and keeps running — closing stdin and
    // resolving on that first line keeps the stale case a fast "not editable"
    // rather than a hang until the timeout.
    const toVerdict = (line) =>
      line === "EDITABLE"
        ? "editable"
        : line === "UNKNOWN" || line === "NO_ELEMENT"
          ? "unknown"
          : "not_editable";
    return new Promise((resolve) => {
      const child = spawn(resolved.command, args, { stdio: ["pipe", "pipe", "ignore"] });
      let buffered = "";
      let settled = false;
      const settle = (verdict, context, reason) => {
        if (settled) return;
        settled = true;
        if (details) {
          const steps = buffered.matchAll(/^STEP ([a-z_]+)\r?$/gm);
          const step = Array.from(steps).at(-1)?.[1];
          details.step = fieldSteps.includes(step) ? step : context ? "context" : "probe";
          details.reason = reason ?? (context?.status === "unknown" ? "unavailable" : verdict);
          const ranges = buffered.match(/^RANGES (\d+) (\d)\r?$/m);
          if (ranges) {
            details.rangeCount = Number(ranges[1]);
            details.usedCaret = ranges[2] === "1";
          }
          const bounds = buffered.match(/^BOUNDS (-?\d+) (-?\d+)\r?$/m);
          if (bounds) {
            details.startCompare = Number(bounds[1]);
            details.endCompare = Number(bounds[2]);
          }
          if (details.step === "end_caret") {
            const check = Array.from(buffered.matchAll(/^CARET ([a-z_]+)\r?$/gm)).at(-1);
            if (check && caretChecks.includes(check[1])) details.caretCheck = check[1];
            const refused = buffered.match(/^REFUSED (-?\d+) (-?\d+)\r?$/m);
            if (refused) {
              details.actual = Number(refused[1]);
              details.expected = Number(refused[2]);
            }
          }
          const error = buffered.match(/^HRESULT (-?\d+)\r?$/m);
          if (error) details.hresult = Number(error[1]);
        }
        // Without the text, the paste check still needs the window of the field.
        const fieldWindow = buffered.match(/^WINDOW (\S+)\r?\n/m);
        if (context?.status && fieldWindow) context.window = parseInt(fieldWindow[1], 16);
        clearTimeout(timer);
        clearTimeout(contextTimer);
        try {
          child.kill();
        } catch {}
        resolve(result(verdict, context));
      };
      const finish = () => {
        const lines = buffered.split(/\r?\n/).map((line) => line.trim());
        if (details && !buffered.includes("\n")) return settle("unknown", null, "exit");
        settle(toVerdict(lines[0]), withContext ? parseFieldContext(lines.slice(1)) : null);
      };
      const settleWithoutContext = () => {
        if (/^EDITABLE\r?\n/.test(buffered)) settle("editable", { status: "unknown" }, "timeout");
      };
      const contextTimer = setTimeout(settleWithoutContext, contextTimeoutMs);
      const timer = setTimeout(() => {
        settleWithoutContext();
        settle(details ? "unknown" : "not_editable", null, "timeout");
      }, timeoutMs);
      child.stdin.on("error", () => {});
      child.stdin.end();
      child.stdout.on("data", (data) => {
        buffered += data.toString();
        const newline = buffered.indexOf("\n");
        if (newline === -1) return;
        const first = buffered.slice(0, newline).trim();
        if (details && first !== "NOT_EDITABLE" && toVerdict(first) === "not_editable") {
          return settle("unknown", null, first ? "malformed" : "exit");
        }
        // The context lines follow an EDITABLE verdict only, so wait for exit.
        if (!withContext || first !== "EDITABLE")
          settle(toVerdict(first), null, first === "NO_ELEMENT" ? "no_element" : undefined);
      });
      child.on("error", () => settle(details ? "unknown" : "not_editable", null, "spawn"));
      child.on("close", finish);
    });
  }

  /**
   * macOS: the target app's largest on-screen window rect, used to decide which
   * display the user is working on. Resolves to null when the app has no
   * ordinary window (or off macOS), leaving the caller to fall back to the
   * cursor. Cached over the same press-time burst as captureTargetPid, so the
   * dictation panel and the screen-context capture share one spawn.
   */
  async getTargetWindowBounds(pid, timeoutMs = 700) {
    if (process.platform !== "darwin" || !pid) return null;
    if (
      this._windowBounds?.pid === pid &&
      Date.now() - this._windowBounds.at < TARGET_CAPTURE_FRESHNESS_MS
    ) {
      return this._windowBounds.bounds;
    }

    const resolved = this.resolveBinary();
    if (!resolved) return null;

    const bounds = await new Promise((resolve) => {
      execFile(
        resolved.command,
        [...resolved.args, "--window-bounds", String(pid)],
        { timeout: timeoutMs },
        (error, stdout) => {
          const match = stdout?.match(/^BOUNDS:(-?\d+),(-?\d+),(\d+),(\d+)$/m);
          if (!match) {
            resolve(null);
            return;
          }
          resolve({
            x: Number(match[1]),
            y: Number(match[2]),
            width: Number(match[3]),
            height: Number(match[4]),
          });
        }
      );
    });

    this._windowBounds = { pid, bounds, at: Date.now() };
    return bounds;
  }

  /**
   * macOS: the target app's name and bundle id, its focused window's title and,
   * for a browser page, the URL's host. Feeds the Tone & Style classifier; any
   * part the helper can't read is missing, and nothing read resolves to null.
   * The name comes first, so a run killed while accessibility hangs still
   * names the app.
   */
  async getAppContext(pid, timeoutMs = 1000) {
    if (process.platform !== "darwin" || !pid) return null;
    const resolved = this.resolveBinary();
    if (!resolved) return null;

    return new Promise((resolve) => {
      execFile(
        resolved.command,
        [...resolved.args, "--app-context", String(pid)],
        { timeout: timeoutMs },
        (_error, stdout) => {
          const context = {};
          for (const line of (stdout || "").split("\n")) {
            const match = line.match(/^([A-Z_]+?)(_B64)?:(.*)$/);
            const field = match && APP_CONTEXT_FIELDS[match[1]];
            if (!field) continue;
            const value = match[2] ? this._decodeBase64Payload(match[3]) : match[3];
            if (value) context[field] = value;
          }
          resolve(Object.keys(context).length ? context : null);
        }
      );
    });
  }

  /**
   * Start monitoring the focused text field for edits after a paste.
   * Kills any existing monitor before starting a new one.
   * @param {string} originalText - The transcribed text that was pasted
   * @param {number} timeoutMs - How long to monitor (default 30s)
   */
  startMonitoring(originalText, timeoutMs = 30000, options = {}) {
    this.stopMonitoring();
    this.currentOriginalText = originalText;

    if (process.platform === "darwin") {
      const resolved = this.resolveBinary();
      if (resolved) {
        this._startMacOSNative(originalText, timeoutMs, options.targetPid, resolved);
        return;
      }
      this._startMacOSPolling(originalText, timeoutMs, options.targetPid);
      return;
    }

    const resolved = this.resolveBinary();
    if (!resolved) {
      debugLogger.debug("[TextEditMonitor] No binary found for platform", {
        platform: process.platform,
      });
      this.currentOriginalText = null;
      return;
    }

    const { command, args } = resolved;
    debugLogger.debug("[TextEditMonitor] Resolved binary", { command, args });

    // For native binaries, verify executable permission
    if (command !== "python3") {
      try {
        fs.accessSync(command, fs.constants.X_OK);
      } catch {
        debugLogger.debug("[TextEditMonitor] Binary not executable", { command });
        this.currentOriginalText = null;
        return;
      }
    }

    debugLogger.debug("[TextEditMonitor] Spawning monitor", {
      pastedChars: originalText.length,
    });

    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.process = child;
    // Send original text via stdin
    this.process.stdin.write(originalText + "\n");
    this.process.stdin.end();

    this._stdoutBuffer = "";
    this.process.stdout.setEncoding("utf8");
    this.process.stdout.on("data", (chunk) => {
      if (this.process !== child) return;
      this._handleProcessStdoutChunk(chunk);
    });

    this.process.stderr.setEncoding("utf8");
    this.process.stderr.resume();

    this.process.on("error", (err) => {
      if (this.process !== child) return;
      debugLogger.debug("[TextEditMonitor] Process error", { error: err.message });
      this.process = null;
    });

    this.process.on("exit", (code, signal) => {
      if (this.process !== child) return;
      debugLogger.debug("[TextEditMonitor] Process exited", { code, signal });
      this.process = null;
    });

    // Safety net timeout (binary also self-exits after its own timeout)
    this.timeout = setTimeout(() => this.stopMonitoring(), timeoutMs);
  }

  stopMonitoring() {
    this._monitorGeneration++;
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }
    if (this._pollInterval) {
      clearInterval(this._pollInterval);
      this._pollInterval = null;
    }
    this._lastValue = null;
    this._stdoutBuffer = "";
    if (this.process) {
      try {
        this.process.kill();
      } catch {
        // ignore
      }
      this.process = null;
    }
    this.currentOriginalText = null;
  }

  _handleProcessStdoutChunk(chunk) {
    this._stdoutBuffer += chunk;
    const lines = this._stdoutBuffer.split(/\r?\n/);
    this._stdoutBuffer = lines.pop() || "";

    for (const rawLine of lines) {
      if (!rawLine) continue;
      this._handleProcessLine(rawLine);
    }
  }

  _decodeBase64Payload(encoded) {
    try {
      return Buffer.from(encoded, "base64").toString("utf8");
    } catch (error) {
      debugLogger.debug("[TextEditMonitor] Failed to decode base64 payload", {
        error: error.message,
      });
      return null;
    }
  }

  _emitTextEdited(newFieldValue) {
    if (typeof newFieldValue !== "string" || this.currentOriginalText === null) {
      return;
    }

    debugLogger.debug("[TextEditMonitor] Text changed", {
      fieldChars: newFieldValue.length,
    });
    this.emit("text-edited", {
      originalText: this.currentOriginalText,
      newFieldValue,
    });
  }

  _handleProcessLine(line) {
    if (line.startsWith("CHANGED_B64:")) {
      const decoded = this._decodeBase64Payload(line.slice("CHANGED_B64:".length));
      if (decoded !== null) {
        this._emitTextEdited(decoded);
      }
      return;
    }

    if (line.startsWith("CHANGED:")) {
      this._emitTextEdited(line.slice("CHANGED:".length));
      return;
    }

    if (line === "NO_ELEMENT" || line === "NO_VALUE") {
      debugLogger.debug("[TextEditMonitor] No target element", { status: line });
      this.stopMonitoring();
    }
  }

  /**
   * macOS: use the native Swift AXObserver binary for event-based text monitoring.
   * Falls back to osascript polling if the binary fails to start.
   */
  async _startMacOSNative(originalText, timeoutMs, targetPid, resolved) {
    if (!targetPid) {
      debugLogger.debug("[TextEditMonitor] macOS native: no target PID");
      this.stopMonitoring();
      return;
    }

    // The native monitor for these apps always burns its retries and ends in
    // NO_ELEMENT -> stopMonitoring; skip the doomed child process entirely.
    if (this._nativeSelectionUnsupportedPids.has(targetPid)) {
      debugLogger.debug(
        "[TextEditMonitor] macOS native: AX reads unsupported for target this session, skipping monitor",
        { targetPid }
      );
      this.stopMonitoring();
      return;
    }

    debugLogger.debug("[TextEditMonitor] macOS native: starting", {
      targetPid,
      pastedChars: originalText.length,
    });

    const generation = this._monitorGeneration;
    await new Promise((r) => setTimeout(r, INITIAL_QUERY_DELAY_MS));
    if (generation !== this._monitorGeneration) return;

    const { command, args } = resolved;

    try {
      fs.accessSync(command, fs.constants.X_OK);
    } catch {
      debugLogger.debug(
        "[TextEditMonitor] macOS native: binary not executable, falling back to polling",
        { command }
      );
      this._startMacOSPolling(originalText, timeoutMs, targetPid);
      return;
    }

    // Per-child verdict state, so overlapping monitor runs can never cache
    // each other's target.
    const axRun = { stderr: "", noElement: false };
    const child = spawn(command, [...args, String(targetPid)], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.process = child;
    this.process.stdin.write(originalText + "\n");
    this.process.stdin.end();

    this._stdoutBuffer = "";
    this.process.stdout.setEncoding("utf8");
    this.process.stdout.on("data", (chunk) => {
      if (this.process !== child) return;
      if (chunk.includes("NO_ELEMENT")) axRun.noElement = true;
      this._handleProcessStdoutChunk(chunk);
    });

    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (data) => {
      axRun.stderr += data;
    });

    this.process.on("error", (err) => {
      if (this.process !== child) return;
      debugLogger.debug("[TextEditMonitor] macOS native: process error, falling back to polling", {
        error: err.message,
      });
      this.process = null;
      if (this.currentOriginalText === null) return;
      this._startMacOSPolling(originalText, timeoutMs, targetPid);
    });

    this.process.on("exit", (code, signal) => {
      if (this.process !== child) return;
      debugLogger.debug("[TextEditMonitor] Process exited", { code, signal });
      this.process = null;
    });

    // "close" fires after both stdio streams have flushed. The monitor child
    // runs the full retry ladder with no exec timeout, so NO_ELEMENT after a
    // uniform -25212 run is a terminal verdict — teach the cache so plain
    // dictation stops spawning doomed monitors.
    this.process.on("close", () => {
      if (axRun.noElement && isPersistentAxNoValueFailure(axRun.stderr)) {
        this._nativeSelectionUnsupportedPids.add(targetPid);
      }
    });

    this.timeout = setTimeout(() => this.stopMonitoring(), timeoutMs);
  }

  /**
   * macOS: query the focused text field value via osascript for a specific app PID.
   * Returns the field value string, or null on error.
   */
  _queryMacOSValue(pid) {
    return new Promise((resolve) => {
      const script = MACOS_AX_SCRIPT_BY_PID(pid);
      execFile("osascript", ["-e", script], { timeout: 3000 }, (err, stdout) => {
        if (err) {
          resolve(null);
        } else {
          resolve(stdout.replace(/\n$/, ""));
        }
      });
    });
  }

  /**
   * macOS: poll the focused text field for changes using osascript.
   * Uses Apple-signed osascript binary which inherits accessibility trust.
   * @param {string} originalText - The pasted text
   * @param {number} timeoutMs - Monitoring timeout
   * @param {number|null} targetPid - PID of the app that received the paste
   */
  _startMacOSPolling(originalText, timeoutMs, targetPid) {
    if (!targetPid) {
      debugLogger.debug("[TextEditMonitor] macOS: no target PID");
      this.stopMonitoring();
      return;
    }

    debugLogger.debug("[TextEditMonitor] macOS: starting osascript polling", {
      targetPid,
      pastedChars: originalText.length,
    });

    // Delay before querying to let the paste keystroke be processed.
    const generation = this._monitorGeneration;
    setTimeout(
      () => this._queryInitialValue(targetPid, timeoutMs, generation),
      INITIAL_QUERY_DELAY_MS
    );
  }

  /**
   * Query the initial AXValue with retries. The target app may not have processed
   * the pasted text yet, so an empty value is retried a few times before giving up.
   */
  async _queryInitialValue(targetPid, timeoutMs, generation, attempt = 1) {
    // Guard against stopMonitoring() being called while we waited
    if (generation !== this._monitorGeneration) return;

    const initialValue = await this._queryMacOSValue(targetPid);
    if (generation !== this._monitorGeneration) return;

    if (initialValue === null) {
      debugLogger.debug("[TextEditMonitor] macOS: no focused element");
      this.stopMonitoring();
      return;
    }

    if (!initialValue) {
      if (attempt < INITIAL_QUERY_RETRIES) {
        debugLogger.debug("[TextEditMonitor] macOS: AXValue empty, retrying", {
          attempt,
          maxRetries: INITIAL_QUERY_RETRIES,
        });
        setTimeout(
          () => this._queryInitialValue(targetPid, timeoutMs, generation, attempt + 1),
          INITIAL_QUERY_RETRY_DELAY_MS
        );
        return;
      }
      debugLogger.debug("[TextEditMonitor] macOS: no text value after retries");
      this.stopMonitoring();
      return;
    }

    this._lastValue = initialValue;
    debugLogger.debug("[TextEditMonitor] macOS: initial value", {
      fieldChars: initialValue.length,
      attempt,
    });

    this._pollInterval = setInterval(async () => {
      const currentValue = await this._queryMacOSValue(targetPid);
      // Guard against stopMonitoring() being called during the query
      if (generation !== this._monitorGeneration) return;

      if (currentValue === null) {
        debugLogger.debug("[TextEditMonitor] macOS: lost focused element");
        this.stopMonitoring();
        return;
      }

      if (currentValue !== this._lastValue) {
        this._lastValue = currentValue;
        this._emitTextEdited(currentValue);
      }
    }, POLL_INTERVAL_MS);

    this.timeout = setTimeout(() => this.stopMonitoring(), timeoutMs);
  }

  /**
   * Resolve the platform-specific binary.
   * Returns { command, args } or null if unavailable.
   */
  resolveBinary() {
    const platform = process.platform;

    if (platform === "linux") {
      const nativePath = this._findFile("linux-text-monitor");
      if (nativePath) return { command: nativePath, args: [] };
      const scriptPath = this._findFile("linux-text-monitor.py");
      return scriptPath ? { command: "python3", args: [scriptPath] } : null;
    }

    if (platform === "win32") {
      const binaryPath = this._findFile("windows-text-monitor.exe");
      return binaryPath ? { command: binaryPath, args: [] } : null;
    }

    if (platform === "darwin") {
      const nativePath = this._findFile("macos-text-monitor");
      if (nativePath) return { command: nativePath, args: [] }; // PID added at spawn time
      return null;
    }

    return null;
  }

  _findFile(fileName) {
    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", fileName),
      path.join(__dirname, "..", "..", "resources", fileName),
    ]);

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, fileName),
        path.join(process.resourcesPath, "bin", fileName),
        path.join(process.resourcesPath, "resources", fileName),
        path.join(process.resourcesPath, "resources", "bin", fileName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", fileName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", "bin", fileName),
      ].forEach((c) => candidates.add(c));
    }

    for (const candidate of candidates) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }

    return null;
  }
}

module.exports = TextEditMonitor;
