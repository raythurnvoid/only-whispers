// Sends what you say to one chat in T3 Code, in "No project".
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const isText = (value) => typeof value === "string";
// A chat id, an account or a model. Only a value that passes this may go on the command line.
const isId = (value) => isText(value) && /^\w[\w.:/@[\]-]{0,199}$/.test(value);
const windows = process.platform === "win32";
const cli = join(homedir(), ".t3", "bin", windows ? "t3.cmd" : "t3");
const noProject = join(homedir(), ".t3", "scratch");
const NOTE =
  "The messages in this chat are spoken, so a word can be wrong. " +
  "Ask me before you do something that cannot be undone.\n\n";

const LATE =
  "T3 Code did not answer in time. Your message may still arrive, so look in the chat first.";
const UNREADABLE = "T3 Code gave an answer this plugin cannot read. Look in the chat first.";

// Runs "t3 thread ...". Spoken text and names go in through stdin or not at all, never on the command line.
// ok is true only when T3 Code gave a good answer. After 15 s it stops waiting: the call can still arrive.
function t3(args, text = "") {
  return new Promise((resolve) => {
    const all = ["thread", ...args, "--json"];
    const fail = (message, late = false) => resolve({ ok: false, message, late });
    if (!existsSync(cli)) return fail("T3 Code is not installed.");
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
      if (code !== 0) return fail(error.trim() || "T3 Code gave an error.");
      try {
        resolve({ ok: true, data: JSON.parse(out) });
      } catch {
        fail(UNREADABLE);
      }
    });
  });
}

// Gives { chats }, or { message } when there is no answer or T3 Code renamed a field we need.
async function listChats() {
  const { ok, data, message } = await t3(["list", "--project", noProject]);
  const good =
    ok && Array.isArray(data) && data.every((chat) => isText(chat.threadId) && isText(chat.title));
  if (good) return { chats: data };
  // LATE and UNREADABLE say to look in the chat, but this call sends nothing.
  const reason = [LATE, UNREADABLE].includes(message) ? "" : message;
  return {
    message:
      reason || "T3 Code did not give its list of chats, so your text was not sent. Try again.",
  };
}

// True only when T3 Code itself shows it. A closed or slow T3 Code gives false.
async function isGone(id) {
  const shown = await t3(["show", id, "--messages", "0"]);
  if (shown.ok) return shown.data.thread?.archived === true;
  if (shown.late) return false;
  const { chats } = await listChats();
  return Boolean(chats) && !chats.some((chat) => chat.threadId === id);
}

export default function (app) {
  // { id } is the chat. { starting, at } means: a start was asked for, the answer is not known yet.
  const file = join(app.dataDir, "chat.json");
  const load = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  const save = (chat) => {
    writeFileSync(`${file}.new`, JSON.stringify(chat));
    renameSync(`${file}.new`, file);
  };

  // The account and model of a new chat. The plugin always names them: T3 Code may have no default,
  // and its default can move to another account by itself.
  function modelFlags() {
    let settings;
    try {
      // trim() also removes the mark (BOM) that some Windows editors write first.
      settings = JSON.parse(readFileSync(join(app.dataDir, "settings.json"), "utf8").trim());
    } catch {} // Missing or broken: the same message.
    if (!isId(settings?.provider) || !isId(settings?.model))
      throw new Error(
        "Write the account and model for new chats in data/settings.json. README.md shows how."
      );
    return ["--provider", settings.provider, "--model", settings.model];
  }
  // Fails at Turn on, not after the user has spoken. A chat that exists does not need the file.
  if (!existsSync(file)) modelFlags();

  async function startChat(text) {
    const flags = modelFlags();
    if (!existsSync(noProject)) throw new Error('Make one "No project" chat in T3 Code first.');
    // The title finds the chat again when the answer is lost.
    const title = `Voice chat ${new Date().toLocaleString("sv-SE")}`;
    save({ starting: title, at: Date.now() });
    const started = await t3(["start", noProject, "-", "--title", title, ...flags], NOTE + text);
    if (!started.ok) {
      // Only a late call can still make the chat. After any other error the next try may start again.
      if (!started.late) save({ starting: title, at: 0 });
      throw new Error(started.message);
    }
    // Without an id the mark stays, so the next dictation looks for the title.
    if (!isId(started.data.threadId)) throw new Error(UNREADABLE);
    save({ id: started.data.threadId });
    return "New chat";
  }

  async function findStartedChat({ starting, at }) {
    const { chats, message } = await listChats();
    if (!chats) throw new Error(message);
    const found = chats.find(({ title }) => title === starting);
    if (!found && Date.now() - at < 60_000)
      throw new Error("T3 Code may still be making the chat. Try again in a minute.");
    const chat = found ? { id: found.threadId } : {};
    save(chat);
    return chat;
  }

  return {
    // The app calls this once per dictation, one at a time. The answer shows on the pill.
    async onDictation({ text }) {
      let chat = load();
      if (chat.starting) chat = await findStartedChat(chat); // The answer to a start was lost.
      if (!chat.id) return startChat(text);
      if (!isId(chat.id)) throw new Error("data/chat.json has a chat id that cannot be used.");
      const sent = await t3(["send", chat.id, "-"], text);
      if (sent.ok) return { queued: "Waiting", answered: "Answered" }[sent.data.delivery] ?? "Sent";
      // After a late send the message may still arrive, so it never goes to another chat.
      if (!sent.late && (await isGone(chat.id))) return startChat(text);
      throw new Error(sent.message);
    },
  };
}
