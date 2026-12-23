// Stands in for the "t3 thread" command: node fakeT3.js <world.json> thread <command> ...
// world.json is { modes, chats, calls }. The answers have the fields of the real ones that the
// plugin uses. For a chat, delivery, archived, deleted, question (waits on a fixed choice) and
// asks (waits on an answer) set the scene. A mode belongs to a command, or to all of them:
//   closed   does nothing and fails
//   unknown  the same, as when there was never a "No project" chat
//   never    does nothing, and fails after 6 s
//   lost     does it, then fails
//   late     does it, and answers after 6 s
//   renamed  does it, but "threadId" has another name in the answer
const fs = require("node:fs");

const [file, , ...args] = process.argv.slice(2);
const [command, target] = args;
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const project = flag("--project");
const text = command === "send" || command === "start" ? fs.readFileSync(0, "utf8") : "";
const world = JSON.parse(fs.readFileSync(file, "utf8"));
// In one step, since the test can read the file now. Windows refuses that while it is open.
const save = () => {
  fs.writeFileSync(`${file}.new`, JSON.stringify(world));
  for (let tries = 1; ; tries++) {
    try {
      return fs.renameSync(`${file}.new`, file);
    } catch (error) {
      if (tries === 1000) throw error;
    }
  }
};
const mode = world.modes[command] ?? world.modes.all ?? "ok";
world.calls.push(command);
save();

const answer = ({ threadId, title, projectId, providerInstanceId, model, runtimeMode }) => ({
  threadId,
  title,
  projectId,
  providerInstanceId,
  model,
  runtimeMode,
});
const chat = world.chats.find(({ threadId, deleted }) => threadId === target && !deleted);
const run = {
  start() {
    // As the real one when "No project" has no default model.
    if (!flag("--model")) throw new Error("Pass modelSelection: the project has no default model.");
    const threadId = `mcp:${world.chats.length + 1}`;
    // The newest one first, as in the real list.
    world.chats.unshift({
      threadId,
      title: flag("--title"),
      projectId: "p",
      providerInstanceId: flag("--provider"),
      model: flag("--model"),
      runtimeMode: "full-access",
      messages: [text],
    });
    return { threadId, projectId: "p", runId: "r" };
  },
  send() {
    if (!chat) throw new Error("The thread was not found.");
    if (chat.archived) throw new Error("The thread is archived and cannot receive messages.");
    if (chat.question) throw new Error("The thread is waiting on a question.");
    chat.messages.push(text);
    return { delivery: chat.delivery ?? "started" };
  },
  show() {
    if (!chat) throw new Error("The thread is no longer available.");
    const pendingRequestCount = chat.question || chat.asks ? 1 : 0;
    const thread = { ...answer(chat), archived: Boolean(chat.archived), pendingRequestCount };
    return { thread, messages: [] };
  },
  // --project is an id, or the path of "No project".
  list: () =>
    world.chats
      .filter(({ archived, deleted }) => !archived && !deleted)
      .filter(({ projectId }) => projectId === (/scratch$/.test(project) ? "p" : project))
      .map(answer),
};

function finish(error, out) {
  if (error) process.stderr.write(error);
  else process.stdout.write(out);
  process.exitCode = error ? 1 : 0;
}

if (mode === "closed") {
  finish("No running T3 Code server.");
} else if (mode === "unknown") {
  finish("No T3 Code project matches 'scratch'. Pass a project id or a path inside a project.");
} else if (mode === "never") {
  setTimeout(finish, 6000, "Could not reach the T3 Code server.");
} else {
  let error = "";
  let out = "";
  try {
    out = JSON.stringify(run[command]());
    if (text) save(); // The others change nothing, and the test can change the world now.
  } catch (cause) {
    error = cause.message;
  }
  if (mode === "renamed") out = out.replaceAll('"threadId"', '"id"');
  if (mode === "lost") error = "Could not reach the T3 Code server.";
  setTimeout(finish, mode === "late" ? 6000 : 0, error, out);
}
