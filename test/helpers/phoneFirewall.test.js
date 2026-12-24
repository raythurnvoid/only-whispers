const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPhoneFirewall } = require("../../src/helpers/phoneFirewall");

const PROGRAM = "C:\\Users\\Zoë O'Neil & Co\\100% (new) $env;=,+[1]\\only-whispers.exe";
// As reg.exe writes them. Windows keeps the path as it was given, netsh adds the rest.
const line = (rule) => `    {11111111-2222-4333-8444-555555555555}    REG_SZ    v2.33|${rule}|`;
const OURS = `Action=Allow|Active=TRUE|Dir=In|Protocol=17|Profile=Private|Profile=Public|LPort2_10=42158-42167|RA4=LocalSubnet|RA6=LocalSubnet|App=${PROGRAM}|Name=Only Whispers phone`;
const BLOCK = `Action=Block|Active=TRUE|Dir=In|Protocol=17|Profile=Public|App=${PROGRAM}|Name=only-whispers.exe|Desc=only-whispers.exe|Defer=User`;

function find(rules, options) {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, args]);
    if (rules instanceof Error) throw rules;
    return { stdout: `\r\n${rules.map(line).join("\r\n")}\r\n\r\nEnd of search.\r\n` };
  };
  const firewall = createPhoneFirewall({ run, program: PROGRAM, platform: "win32", ...options });
  return firewall.findProblem().then((problem) => ({ problem, calls }));
}

test("our rule counts only for exactly this program", async () => {
  const { problem, calls } = await find([OURS]);
  assert.equal(problem, null);
  assert.match(calls[0][0], /\\System32\\reg\.exe$/);
  assert.equal(calls[0][1].at(-1), "only-whispers.exe");
  for (const [rules, expected] of [
    [[OURS.replace(PROGRAM, PROGRAM.toLowerCase())], null],
    [[OURS.replace("ë", "\ufffd")], null], // the code page of reg.exe
    [[OURS.replace("ë", "Ã«")], null],
    [[], "firewall"],
    [[OURS.replace("100%", "200%")], "firewall"],
    [[OURS.replace("App=C:", "App=D:")], "firewall"],
    [[OURS.replace("only-whispers.exe|", "only-whispers.exe.old|")], "firewall"],
    [[OURS.replace("Active=TRUE", "Active=FALSE")], "firewall"],
    [[OURS.replace("Only Whispers phone", "Only Whispers phone test")], "firewall"],
    // An old rule from a question of Windows.
    [[BLOCK.replace("Block", "Allow")], "firewall"],
  ]) {
    assert.equal((await find(rules)).problem, expected, rules[0]);
  }
});

test("a rule against this program is found, also next to ours", async () => {
  for (const [rules, expected] of [
    [[BLOCK], "blocked"],
    [[OURS, BLOCK], "blocked"],
    [[OURS, BLOCK.replace("Protocol=17|", "")], "blocked"], // all protocols
    [[OURS, BLOCK.replace("Protocol=17", "Protocol=6")], null], // only TCP
    [[OURS, BLOCK.replace("Active=TRUE", "Active=FALSE")], null],
    [[OURS, BLOCK.replace("Dir=In", "Dir=Out")], null],
    [[OURS, BLOCK.replace("App=C:", "App=D:")], null],
  ]) {
    assert.equal((await find(rules)).problem, expected, rules.at(-1));
  }
});

test("no rule for this name is not an error, but a check that fails is one", async () => {
  // reg.exe ends with 1 for both.
  const none = Object.assign(new Error("exit 1"), { code: 1, stderr: "", stdout: "0 matches" });
  assert.equal((await find(none)).problem, "firewall");
  const refused = Object.assign(new Error("exit 1"), { code: 1, stderr: "ERROR: Access denied." });
  await assert.rejects(find(refused));
  const slow = Object.assign(new Error("killed"), { code: null, killed: true, stderr: "" });
  await assert.rejects(find(slow));
});

test("Mac and Linux need no rule", async () => {
  for (const platform of ["darwin", "linux"]) {
    assert.deepEqual(await find([], { platform }), { problem: null, calls: [] });
  }
});

test("this PC can read its rules", { skip: process.platform !== "win32" }, async () => {
  const program = "C:\\only-whispers-test\\no-such-program.exe";
  assert.equal(await createPhoneFirewall({ program }).findProblem(), "firewall");
});

// The real PowerShell line, but it starts Node without an administrator, and Node writes down what
// it got. netsh itself never runs in a test.
test(
  "the administrator command keeps every letter of the path",
  { skip: process.platform !== "win32" },
  async (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "phone-firewall-"));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const out = path.join(folder, "args.json");
    const script = path.join(folder, "write.js");
    fs.writeFileSync(
      script,
      `require("fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(1))); process.exit(7);`
    );
    const calls = [];
    const run = async (file, args, { env }) => {
      calls.push([file, env.PHONE_NETSH, args.at(-1)]);
      execFileSync(file, [...args.slice(0, -1), args.at(-1).replace("-Verb RunAs ", "")], {
        windowsHide: true,
        stdio: "ignore",
        env: {
          ...env,
          PHONE_NETSH: process.execPath,
          NODE_OPTIONS: `--require "${script.replaceAll("\\", "/")}"`,
        },
      });
    };
    await assert.rejects(createPhoneFirewall({ run, program: PROGRAM }).allow(), { status: 7 });
    const [[powershell, netsh, line]] = calls;
    assert.match(powershell, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    assert.match(netsh, /\\System32\\netsh\.exe$/);
    assert.match(line, / -Verb RunAs /);
    const [first, ...rest] = JSON.parse(fs.readFileSync(out, "utf8"));
    // Node makes a full path of its first argument.
    assert.deepEqual(
      [path.basename(first), ...rest],
      [
        ..."advfirewall firewall add rule".split(" "),
        "name=Only Whispers phone",
        "dir=in",
        "action=allow",
        `program=${PROGRAM}`,
        "protocol=UDP",
        "localport=42158-42167",
        "remoteip=localsubnet",
        "profile=private,public",
        "enable=yes",
      ]
    );
  }
);
