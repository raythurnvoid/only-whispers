// CI only. Matches the Tiptap editor's DOM in T3 Code, without its plugins.
if (process.env.REAL_PASTE_TEST !== "1" || !process.env.CI) process.exit(1);
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const TextEditMonitor = require("../../src/helpers/textEditMonitor");
const report = (line) => fs.appendFileSync(process.argv[2], line + "\n");

app.commandLine.appendSwitch("force-renderer-accessibility");

async function run() {
  const win = new BrowserWindow({ width: 640, height: 320 });
  const page = win.webContents;
  const html = `Outside before
    <div id="box" class="tiptap ProseMirror" contenteditable="true" role="textbox"
         aria-multiline="true" style="white-space:pre-wrap"><p><br></p></div>
    Outside after`;
  await win.loadURL("data:text/html," + encodeURIComponent(html));
  win.focus();
  const evaluate = (code) => page.executeJavaScript(code);
  const fill = async (text) => {
    await evaluate(
      `box.innerHTML = "<p><br></p>"; box.focus(); getSelection().collapse(box.firstChild, 0)`
    );
    await page.insertText(text);
  };
  const key = async (keyCode, modifiers = []) => {
    page.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    page.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await evaluate("0"); // Wait for the renderer to process the key.
  };
  const monitor = new TextEditMonitor();
  monitor.resolveBinary = () => ({
    command: path.join(__dirname, "../../resources/bin/windows-text-monitor.exe"),
    args: [],
  });
  const read = async (name, expected, before, selected = "", after = "") => {
    const details = {};
    const { verdict, context } = await monitor.isFocusedEditable(null, 5000, {
      allowSelection: true,
      fieldContext: { before, after: before / 2 },
      details,
    });
    report(`${name} ${before} ${JSON.stringify(details)}`);
    assert.equal(verdict, "editable", name);
    if (context?.status === "unknown" && details.step === "end_caret") {
      assert.ok(!selected && name !== "control", name + " refused");
      assert.ok(details.caretCheck, "missing refusal diagnostic");
      assert.ok(
        Number.isInteger(details.hresult) ||
          (Number.isInteger(details.actual) && Number.isInteger(details.expected)),
        "missing failed call or comparison"
      );
      return;
    }
    assert.ok(context?.before?.replaceAll("\u00a0", " ") === expected, name + " before");
    assert.ok(context.selected.replaceAll("\u00a0", " ") === selected, name + " selection");
    if (selected) assert.equal(details.rangeCount, 1, name);
    // Chromium can leave a placeholder <br> after the caret in an empty paragraph.
    if (!expected && context.after) {
      const breaks = await evaluate("box.querySelectorAll('br').length");
      const lineBreak = /^(?:\r\n?|\n)$/.test(context.after);
      report(`${name} breaks=${breaks} afterLength=${context.after.length} lineBreak=${lineBreak}`);
      assert.ok(breaks === 1 && lineBreak, name + " unexpected content after caret");
    } else assert.ok(context.after.replaceAll("\u00a0", " ") === after, name + " after");
  };

  await fill("We can finish today");
  await delay(500);
  await read("control", "We can finish today", 600);
  const before = "I ragazzi ";
  await fill(before + "ha finito presto.");
  for (const selected of ["ha", "ha "]) {
    const name = `selection length=${selected.length}`;
    const matches = await evaluate(`(() => {
      const node = box.firstChild.firstChild;
      const s = getSelection();
      s.setBaseAndExtent(node, ${before.length}, node, ${before.length + selected.length});
      return document.activeElement === box && s.toString() === ${JSON.stringify(selected)};
    })()`);
    assert.ok(matches, name + " in renderer");
    const after = selected.endsWith(" ") ? "finito presto." : " finito presto.";
    await read(name, before, 600, selected, after);
    await read(name, before, 80, selected, after);
  }
  for (const method of ["backspace", "ctrl-backspace", "select-delete", "cut"]) {
    for (const prefix of ["We can ", "We can", "X ", "X", ""]) {
      const suffix = (prefix && !prefix.endsWith(" ") ? " " : "") + "finish today";
      const name = `${method} remaining=${prefix.length} space=${prefix.endsWith(" ")}`;
      await fill(prefix + suffix);
      if (method === "backspace") {
        for (let i = 0; i < suffix.length; i++) await key("Backspace");
      } else if (method === "ctrl-backspace") {
        await key("Backspace", ["control"]);
        await key("Backspace", ["control"]);
        if (
          suffix.startsWith(" ") &&
          (await evaluate(`box.textContent.length === ${prefix.length + 1}`))
        )
          await key("Backspace");
      } else {
        await evaluate(`getSelection().extend(box.firstChild.firstChild, ${prefix.length})`);
        if (method === "cut") {
          // Run the cut with a user gesture and check the result before inspecting the caret.
          assert.ok(await page.executeJavaScript("document.execCommand('cut')", true), name);
        } else await key("Delete");
      }
      const correct = await evaluate(`(() => {
        const s = getSelection();
        const r = document.createRange();
        r.selectNodeContents(box);
        r.setEnd(s.focusNode, s.focusOffset);
        return {
          focused: document.activeElement === box && box.contains(s.focusNode),
          collapsed: s.isCollapsed,
          matches: box.textContent.replaceAll("\\u00a0", " ") === ${JSON.stringify(prefix)},
          length: box.textContent.length,
          offset: r.toString().length,
        };
      })()`);
      assert.deepEqual(
        correct,
        {
          focused: true,
          collapsed: true,
          matches: true,
          length: prefix.length,
          offset: prefix.length,
        },
        name + " text or caret " + JSON.stringify(correct)
      );
      await read(name, prefix, 600);
      await read(name, prefix, 80);
    }
  }
  report("complete");
}

app
  .whenReady()
  .then(run)
  .then(
    () => app.exit(0),
    (error) => {
      report(error.stack);
      app.exit(1);
    }
  );
