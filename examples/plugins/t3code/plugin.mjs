// Sends what you say to your chats in T3 Code.
// You can start your own plugin from a copy of this folder: see README.md. All rules are in the
// guide: https://github.com/raythurnvoid/only-whispers/blob/main/docs/plugins.md
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const isText = (value) => typeof value === "string";
// The id of a chat in T3 Code. Only a value that passes this may go on the command line.
const isId = (value) => isText(value) && /^\w[\w.:/@[\]-]{0,199}$/.test(value);
const windows = process.platform === "win32";
const cli = join(homedir(), ".t3", "bin", windows ? "t3.cmd" : "t3");
const noProject = join(homedir(), ".t3", "scratch");
// Goes at the end of the first text that a chat gets from here.
const NOTE =
  "\n\n(The messages in this chat are spoken, so a word can be wrong. " +
  "Ask me before you do something that cannot be undone.)";

const CLOSED = "T3 Code is not running. Open it and try again.";
const NOT_INSTALLED = "T3 Code is not installed.";
const LATE =
  "T3 Code did not answer in time. Your message may still arrive, so look in the chat first.";
const UNREADABLE = "T3 Code gave an answer this plugin cannot read. Look in the chat first.";

// Runs "t3 thread ...". Spoken text goes in through stdin, never on the command line.
// ok is true only when T3 Code gave a good answer. After 15 s it stops waiting: the call can still arrive.
function t3(args, text = "") {
  return new Promise((resolve) => {
    const all = ["thread", ...args, "--json"];
    const fail = (message, late = false) => resolve({ ok: false, message, late });
    if (!existsSync(cli)) return fail(NOT_INSTALLED);
    // Every value is in quotes. These characters still mean something to cmd.exe there.
    if (windows && [cli, ...all].some((arg) => /["%\r\n]/.test(arg)))
      return fail("This value cannot be sent to T3 Code.");
    const child = windows
      ? spawn(`"${cli}" ${all.map((arg) => `"${arg}"`).join(" ")}`, {
          shell: true,
          windowsHide: true,
        })
      : spawn(cli, all);
    let out = "";
    let error = "";
    const timer = setTimeout(() => fail(LATE, true), 15_000);
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (error += data));
    child.stdin.on("error", () => {}); // It can end before it reads.
    child.stdin.end(text);
    child.on("error", (cause) => fail(cause.message));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (/No running T3 Code/.test(error)) return fail(CLOSED);
      if (code !== 0) return fail(error.trim() || "T3 Code gave an error.");
      try {
        resolve({ ok: true, data: JSON.parse(out) });
      } catch {
        fail(UNREADABLE);
      }
    });
  });
}

// False when T3 Code renamed a field that we need.
const isChat = (chat) =>
  ["threadId", "title", "providerInstanceId", "model", "runtimeMode"].every((field) =>
    isText(chat?.[field])
  );

// The chats in "No project", the newest one first. The t3 command lists the chats of one project and
// cannot list the projects, so the user adds a chat of another project by its link.
async function listChats() {
  const { ok, data, message } = await t3(["list", "--project", noProject]);
  if (ok && Array.isArray(data) && data.every(isChat)) return data;
  // There was never a chat in "No project".
  if (/No T3 Code project matches/.test(message)) return [];
  // LATE and UNREADABLE say to look in the chat, but this call sends nothing.
  const reason = [LATE, UNREADABLE].includes(message) ? "" : message;
  throw new Error(reason || "T3 Code did not give its list of chats. Try again.");
}

// What the list and the page show of a chat in T3 Code. Older versions of this plugin put a time
// at the end of the titles of their chats.
const details = ({ title, providerInstanceId, model, runtimeMode }) => ({
  name: title.replace(/ \d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, "").trim() || "Chat",
  provider: providerInstanceId,
  model,
  access: runtimeMode,
});

// The id of a chat, or of the link that "Copy link" in T3 Code gives.
function readChatId(value) {
  try {
    const id = decodeURIComponent(value.trim().split(/[?#]/)[0].split("/").at(-1));
    return isId(id) ? id : null;
  } catch {
    return null;
  }
}

// The first version of this plugin had one chat, in chat.json.
function readFirstVersion(dataDir) {
  try {
    const { id } = JSON.parse(readFileSync(join(dataDir, "chat.json"), "utf8"));
    return { chats: [{ id: randomUUID(), name: "Voice chat", chat: id }] };
  } catch {
    return { chats: [] };
  }
}

function readList(file) {
  const content = readFileSync(file, "utf8");
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(`This file is broken. Delete it to start with an empty list: ${file}`);
  }
}

// The app calls this each time the plugin starts. The object at the end has what it calls later:
// onDictation for each text, and onPage for each message of page.html.
export default function (app) {
  // chats.json in the data folder has the list of chats. In each one, id is our own, and chat is
  // the id in T3 Code. needsNote: the agent does not know yet that the texts are spoken.
  const file = join(app.dataDir, "chats.json");
  const { chats } = existsSync(file) ? readList(file) : readFirstVersion(app.dataDir);
  // Older versions could also start a chat. One without an id never got an answer from T3 Code.
  const data = { chats: chats.filter(({ chat }) => chat) };

  // Another program can hold the file for a moment. That must not stop a text, or make one that
  // arrived look lost, so this tries again.
  let retry;
  function write() {
    clearTimeout(retry);
    try {
      writeFileSync(`${file}.new`, JSON.stringify(data));
      renameSync(`${file}.new`, file);
      retry = undefined;
    } catch (error) {
      if (!retry) console.error("Could not save chats.json", error);
      retry = setTimeout(write, 1000);
    }
  }

  // Saves the list and gives it to the app, for the pill, the "Next chat" hotkey and the page.
  // With null, the picked chat stays, and the app picks no other one when it is gone. Without a
  // picked chat, the app starts no recording. So words go only to a chat that the user picked.
  function save() {
    write();
    app.setTargets(data.chats, null);
  }
  save();

  // The chats that the user took off the list. An add of one of them can still wait for T3 Code.
  const removed = new Set();

  async function addChat(value) {
    const id = readChatId(value);
    removed.delete(id);
    const shown = id ? await t3(["show", id, "--messages", "0"]) : {};
    if (shown.late) throw new Error("T3 Code did not answer in time. Try again.");
    // T3 Code says this about a chat that it does not have.
    if (shown.message && !/no longer available/.test(shown.message)) throw new Error(shown.message);
    const thread = shown.data?.thread;
    if (!isChat(thread) || thread.archived) throw new Error("This chat cannot be added.");
    if (removed.has(id)) return; // The user took it off the list since.
    let entry = data.chats.find(({ chat }) => chat === id);
    if (!entry) {
      entry = { id: randomUUID(), chat: id, needsNote: true };
      data.chats.push(entry);
    }
    Object.assign(entry, details(thread));
    save();
    return entry.id;
  }

  // Gives the chats that the page can offer, and takes over new titles from T3 Code.
  async function search() {
    const chats = await listChats();
    for (const entry of data.chats) {
      const found = chats.find(({ threadId }) => threadId === entry.chat);
      if (found) Object.assign(entry, details(found));
    }
    save();
    // T3 Code does not take a message for the chats of helper agents. Their ids have a %.
    const found = chats.filter(({ threadId }) => isId(threadId));
    return { found: found.map((chat) => ({ chat: chat.threadId, ...details(chat) })) };
  }

  return {
    // The app calls this once per dictation, one at a time. The answer shows on the pill.
    async onDictation({ text, target }) {
      if (!target) throw new Error("No chat is picked. Pick one in Settings > Plugins.");
      const entry = data.chats.find(({ id }) => id === target);
      if (!entry) throw new Error("This chat is not on your list any more.");
      if (!isId(entry.chat))
        throw new Error(`This file has a chat id that cannot be used: ${file}`);

      let message = text;
      if (entry.needsNote) {
        // With the note, the text would be a bad answer to a question of the agent.
        const { data: shown } = await t3(["show", entry.chat, "--messages", "0"]);
        if (shown?.thread?.pendingRequestCount === 0) message += NOTE;
      }
      const sent = await t3(["send", entry.chat, "-"], message);
      if (sent.ok) {
        if (message !== text) {
          entry.needsNote = undefined;
          save();
        }
        return { queued: "Waiting", answered: "Answered" }[sent.data.delivery] ?? "Sent";
      }
      // The text never goes to another chat.
      if (/thread (was not found|\S+ is (archived|no longer available))/i.test(sent.message))
        throw new Error("This chat was deleted or archived in T3 Code. Pick another one.");
      throw new Error(sent.message);
    },

    // The page asks. Each answer has the list, for the page to show. With pick, the app picks that
    // chat, but not when the user picked another one since.
    async onPage({ type, chat, id }) {
      let more;
      if (type === "search") more = await search();
      if (type === "add") more = { pick: await addChat(chat) };
      if (type === "remove") {
        removed.add(data.chats.find((entry) => entry.id === id)?.chat);
        data.chats = data.chats.filter((entry) => entry.id !== id);
        save();
      }
      return { chats: data.chats, ...more };
    },
  };
}
