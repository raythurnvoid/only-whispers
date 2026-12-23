// Sends what you say to your chats in T3 Code.
// You can start your own plugin from a copy of this folder: see README.md. All rules are in the
// guide: https://github.com/raythurnvoid/only-whispers/blob/main/docs/plugins.md
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const isText = (value) => typeof value === "string";
// A chat id, an account or a model. Only a value that passes this may go on the command line.
const isId = (value) => isText(value) && /^\w[\w.:/@[\]-]{0,199}$/.test(value);
const windows = process.platform === "win32";
const cli = join(homedir(), ".t3", "bin", windows ? "t3.cmd" : "t3");
const noProject = join(homedir(), ".t3", "scratch");
// Goes at the end of the first text of a chat.
const NOTE =
  "\n\n(The messages in this chat are spoken, so a word can be wrong. " +
  "Ask me before you do something that cannot be undone.)";

const CLOSED = "T3 Code is not running. Open it and try again.";
const NOT_INSTALLED = "T3 Code is not installed.";
const NO_PROJECT = 'Make one "No project" chat in T3 Code first.';
const LATE =
  "T3 Code did not answer in time. Your message may still arrive, so look in the chat first.";
const UNREADABLE = "T3 Code gave an answer this plugin cannot read. Look in the chat first.";

// Runs "t3 thread ...". Spoken text goes in through stdin, never on the command line. Only the
// first words are also there, as the title of a new chat. See firstWords.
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
      if (/No T3 Code project matches/.test(error)) return fail(NO_PROJECT);
      if (code !== 0) return fail(error.trim() || "T3 Code gave an error.");
      try {
        resolve({ ok: true, data: JSON.parse(out) });
      } catch {
        fail(UNREADABLE);
      }
    });
  });
}

// What the page shows about a chat needs more fields than finding it.
const TO_FIND = ["threadId", "title"];
const TO_SHOW = [...TO_FIND, "projectId", "providerInstanceId", "model", "runtimeMode"];
const has = (fields, chat) => fields.every((field) => isText(chat?.[field]));

// The chats of a project, the newest one first. Gives { chats }, or { message } when there is no
// answer or T3 Code renamed a field we need.
async function listChats(project = noProject, fields = TO_FIND) {
  const { ok, data, message } = await t3(["list", "--project", project]);
  if (ok && Array.isArray(data) && data.every((chat) => has(fields, chat))) return { chats: data };
  // LATE and UNREADABLE say to look in the chat, but this call sends nothing.
  const reason = [LATE, UNREADABLE].includes(message) ? "" : message;
  return { message: reason || "T3 Code did not give its list of chats. Try again." };
}

// True only when T3 Code itself shows it. A closed or slow T3 Code gives false.
async function isGone({ chat, project }) {
  const shown = await t3(["show", chat, "--messages", "0"]);
  if (shown.ok) return shown.data.thread?.archived === true;
  if (shown.late) return false;
  const { chats } = await listChats(project);
  return Boolean(chats) && !chats.some(({ threadId }) => threadId === chat);
}

// The name of a new chat. It goes on the command line, so only plain letters, digits and spaces stay.
function firstWords(text) {
  const plain = text
    .slice(0, 500)
    .replaceAll("ß", "ss")
    .normalize("NFKD")
    .replace(/[\p{M}'’]/gu, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  const words = plain.length > 40 ? plain.slice(0, 41).replace(/ [^ ]*$/, "") : plain;
  return words.slice(0, 40) || "Voice chat";
}

// What the list and the page show of a chat in T3 Code. The time in the title only finds it again.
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

// The first version of this plugin had one chat, in these two files.
function readFirstVersion(dataDir) {
  const read = (file) => {
    try {
      // trim() also removes the mark (BOM) that some Windows editors write first.
      return JSON.parse(readFileSync(file, "utf8").trim());
    } catch {
      return null;
    }
  };
  const [account, chat] = ["settings.json", "chat.json"].map(
    (name) => read(join(dataDir, name)) ?? {}
  );
  const { id, starting, at } = chat;
  return {
    account: isId(account.provider) && isId(account.model) ? account : null,
    chats:
      id || starting
        ? [{ id: randomUUID(), name: "Voice chat", made: true, chat: id, starting, at }]
        : [],
  };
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
  // What chats.json in the data folder has:
  // account  { provider, model } for new chats. The user picks it, so a chat never starts on a
  //          wrong account: T3 Code may have no default, and its default can move by itself.
  // chats    The list. id is our own, chat is the id in T3 Code. made: by this plugin.
  //          starting and at: a start with this title was asked for, the answer is not known yet.
  //          needsNote: the agent does not know yet that the texts are spoken.
  // next     The id that the next new chat gets.
  const file = join(app.dataDir, "chats.json");
  const data = existsSync(file)
    ? readList(file)
    : { ...readFirstVersion(app.dataDir), next: randomUUID() };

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
  // pick is the id of the chat to go to now.
  function save(pick) {
    write();
    app.setTargets([...data.chats, { id: data.next, name: "New chat" }], pick);
  }
  save();

  function checkNewChat() {
    if (!existsSync(cli)) throw new Error(NOT_INSTALLED);
    if (!data.account) throw new Error("Pick an account for new chats in Settings > Plugins.");
    if (!existsSync(noProject)) throw new Error(NO_PROJECT);
  }

  async function startChat(entry, text) {
    checkNewChat();
    const { provider, model } = data.account;
    const name = firstWords(text);
    // The time makes the title find this chat again when the answer is lost.
    const title = `${name} ${new Date().toLocaleString("sv-SE")}`;
    Object.assign(entry, { name, provider, model, access: undefined, chat: undefined });
    Object.assign(entry, { starting: title, at: Date.now() });
    save();
    const flags = ["--title", title, "--provider", provider, "--model", model];
    const started = await t3(["start", noProject, "-", ...flags], text + NOTE);
    if (!started.ok) {
      // Only a late call can still make the chat. After any other error the next try may start again.
      if (!started.late) {
        entry.at = 0;
        save();
      }
      throw new Error(started.message);
    }
    // Without an id the mark stays, so the next text looks for the title.
    if (!isId(started.data.threadId)) throw new Error(UNREADABLE);
    Object.assign(entry, { chat: started.data.threadId, starting: undefined, at: undefined });
    save();
  }

  // The answer to the start of this chat was lost.
  async function findStartedChat(entry) {
    const { chats, message } = await listChats();
    if (entry.chat) return; // The user added it on the page in the meantime.
    if (!chats) throw new Error(`${message} Your text was not sent.`);
    const found = chats.find(({ title }) => title === entry.starting);
    if (!found && Date.now() - entry.at < 60_000)
      throw new Error("T3 Code may still be making the chat. Try again in a minute.");
    Object.assign(entry, { chat: found?.threadId, starting: undefined, at: undefined });
    save();
  }

  async function addChat(value) {
    const id = readChatId(value);
    const shown = id ? await t3(["show", id, "--messages", "0"]) : {};
    if (shown.late) throw new Error("T3 Code did not answer in time. Try again.");
    // T3 Code says this about a chat that it does not have.
    if (shown.message && !/no longer available/.test(shown.message)) throw new Error(shown.message);
    const thread = shown.data?.thread;
    if (!has(TO_SHOW, thread) || !isId(thread.projectId) || thread.archived)
      throw new Error("This chat cannot be added.");
    let entry = data.chats.find(({ chat, starting }) => chat === id || starting === thread.title);
    if (!entry) {
      entry = { id: randomUUID(), project: thread.projectId, needsNote: true };
      data.chats.push(entry);
    }
    Object.assign(entry, { chat: id, starting: undefined, at: undefined });
    Object.assign(entry, details(thread));
    save(entry.id);
  }

  // Gives what the page can offer, and takes over new titles from T3 Code.
  async function search() {
    const { chats, message } = await listChats(noProject, TO_SHOW);
    if (!chats) throw new Error(message);
    for (const entry of data.chats) {
      const found = chats.find(({ threadId }) => threadId === entry.chat);
      if (found) Object.assign(entry, details(found));
    }
    save();
    // T3 Code does not take a message for the chats of helper agents. Their ids have a %.
    const found = chats.filter(({ threadId }) => isId(threadId));
    const accounts = new Map(
      found.map(({ providerInstanceId: provider, model }) => [
        `${provider}/${model}`,
        { provider, model },
      ])
    );
    return {
      accounts: [...accounts.values()],
      found: found.map((chat) => ({ chat: chat.threadId, ...details(chat) })),
    };
  }

  return {
    // The app calls this once per dictation, one at a time. The answer shows on the pill.
    async onDictation({ text, target }) {
      let entry = data.chats.find(({ id }) => id === target);
      if (target === data.next) {
        checkNewChat();
        // Before the start, so the next text to "New chat" makes another chat, also when T3 Code is slow.
        entry = { id: target, made: true };
        data.chats.push(entry);
        data.next = randomUUID();
      }
      if (!entry) throw new Error("This chat is not on your list any more.");
      if (entry.starting) await findStartedChat(entry);
      if (!entry.chat) {
        await startChat(entry, text);
        return "Sent";
      }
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
      // After a late send the message may still arrive, so it never goes to another chat.
      if (!sent.late && (await isGone(entry))) {
        if (!entry.made) throw new Error("This chat is gone. Pick another one.");
        await startChat(entry, text);
        return "New chat";
      }
      throw new Error(sent.message);
    },

    // The page asks. Each answer has the account and the list, for the page to show.
    async onPage({ type, chat, id, provider, model }) {
      let more;
      if (type === "search") more = await search();
      if (type === "add") await addChat(chat);
      if (type === "remove") {
        data.chats = data.chats.filter((entry) => entry.id !== id);
        save();
      }
      if (type === "account") {
        if (!isId(provider) || !isId(model)) throw new Error("This account cannot be used.");
        data.account = { provider, model };
        save();
      }
      return { account: data.account, chats: data.chats, ...more };
    },
  };
}
