// Made-up Kiita and Qwen programs for the tests of a graphics driver reset, which takes
// all programs off the card. The file "card" in their folder stands for the card: a program
// that started before its last change dies with its next work, as the real ones do. Until
// then nothing shows it, and Qwen still answers its health check. With a file "hold", a
// program never finishes its work.
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const [, , kind, folder, card, ...args] = process.argv;
const work = (line) => {
  const isHeld = fs.existsSync(path.join(folder, "hold"));
  fs.appendFileSync(path.join(folder, "work"), `${kind} ${line}\n`);
  if (isHeld) return false;
  if (fs.readFileSync(path.join(folder, "card"), "utf8") === card) return true;
  setTimeout(() => process.exit(3), 50);
  return false;
};

if (kind === "kiita") {
  let input = Buffer.alloc(0);
  process.stdout.write("READY\n");
  process.stdin.on("end", () => process.exit());
  process.stdin.on("data", (chunk) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 8) {
      const samples = input.readUInt32LE();
      const terms = input.readUInt32LE(4) & 0x7fffffff;
      const isDraft = input.readUInt32LE(4) !== terms;
      const end = 8 + terms + samples * 4;
      if (input.length < end) return;
      const isSilent = input.subarray(8 + terms, end).every((byte) => !byte);
      if (
        !work(
          `${isDraft ? "draft" : "final"} ${samples} ${JSON.stringify(input.toString("utf8", 8, 8 + terms))}`
        )
      )
        return;
      process.stdout.write(`OUT ${isSilent ? "" : Buffer.from("text").toString("hex")}\n`);
      input = input.subarray(end);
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
          if (work("request")) response.end(JSON.stringify({ choices: [{ message: {} }] }));
        });
    }
  });
  server.listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1");
}
