// Made-up Kiita and Qwen programs for the tests of a graphics driver reset, which takes
// all programs off the card. The file "card" in their folder stands for the card: a program
// that started before its last change dies with its next work, as the real ones do. Until
// then nothing shows it, and Qwen still answers its health check. The file "hold" says how
// many ms the work takes, or it is empty and the work never ends. With a file "loads", Kiita
// never gets ready. The file "work" has each job, and each end that was not a kill.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const [, , kind, folder, card, ...args] = process.argv;
const write = (line) => fs.appendFileSync(path.join(folder, "work"), `${kind} ${line}\n`);
const work = (line, done) => {
  const hold = path.join(folder, "hold");
  const ms = fs.existsSync(hold) ? fs.readFileSync(hold, "utf8") : "0";
  write(line);
  const finish = () => {
    if (fs.readFileSync(path.join(folder, "card"), "utf8") === card) return done();
    setTimeout(() => process.exit(3), 50);
  };
  if (ms === "0") finish();
  else return setTimeout(finish, Number(ms) || 1e9);
};

if (kind === "kiita" && fs.existsSync(path.join(folder, "loads"))) {
  write("loads");
  setInterval(() => {}, 1000);
} else if (kind === "kiita") {
  let input = Buffer.alloc(0);
  let openJobs = 0;
  let ended = false;
  const endIfDone = () => {
    if (!ended || openJobs) return;
    write("ended");
    process.exit();
  };
  process.stdout.write("READY\n");
  process.stdin.on("end", () => {
    ended = true;
    endIfDone();
  });
  process.stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 8) {
      const samples = input.readUInt32LE();
      const terms = input.readUInt32LE(4) & 0x7fffffff;
      const isDraft = input.readUInt32LE(4) !== terms;
      const end = 8 + terms + samples * 4;
      if (input.length < end) return;
      const isSilent = input.subarray(8 + terms, end).every((byte) => !byte);
      const list = JSON.stringify(input.toString("utf8", 8, 8 + terms));
      input = input.subarray(end);
      openJobs++;
      work(`${isDraft ? "draft" : "final"} ${samples} ${list}`, () => {
        openJobs--;
        process.stdout.write(`OUT ${isSilent ? "" : Buffer.from("text").toString("hex")}\n`);
        endIfDone();
      });
    }
  });
} else {
  const server = http.createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${process.env.LLAMA_API_KEY}`) {
      response.writeHead(401).end();
    } else if (request.method === "GET") {
      response.end(JSON.stringify({ data: [{ id: args[args.indexOf("-m") + 1] }] }));
    } else {
      request
        .on("data", () => {})
        .on("end", () => {
          const job = work("request", () => {
            const message = { content: "text" };
            response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message }] }));
          });
          // The real one looks only once a second if a request has ended, and then finishes the
          // step that it reads.
          response.on("close", () => {
            if (response.writableEnded) return;
            setTimeout(() => {
              clearTimeout(job);
              write("dropped");
            }, 2000);
          });
        });
    }
  });
  server.listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");
}
