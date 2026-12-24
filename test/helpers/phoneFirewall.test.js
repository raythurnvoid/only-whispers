const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const { createPhoneFirewall } = require("../../src/helpers/phoneFirewall");

const PROGRAM = "C:\\Users\\Zoë O'Neil & Co\\100% (new) $env;=,+[1]\\only-whispers.exe";
// As reg.exe writes them. Windows keeps the path as it was given, netsh adds the rest.
const line = (rule) => `    {11111111-2222-4333-8444-555555555555}    REG_SZ    v2.33|${rule}|`;
const OURS = `Action=Allow|Active=TRUE|Dir=In|Protocol=17|Profile=Private|Profile=Public|LPort2_10=42158-42167|RA4=LocalSubnet|RA6=LocalSubnet|App=${PROGRAM}|Name=Only Whispers phone`;
const BLOCK = `Action=Block|Active=TRUE|Dir=In|Protocol=17|Profile=Public|App=${PROGRAM}|Name=only-whispers.exe|Desc=only-whispers.exe|Defer=User`;

const adapter = (address, mac = "a0:b1:c2:d3:e4:f5") => ({ family: "IPv4", address, mac });

// types: the networks of now. 0 is Public, 1 Private and 2 Domain.
function find(rules, { types = [], isOpen = false, ...options } = {}) {
  const calls = [];
  const run = async (file, args, { env }) => {
    calls.push([file, args, env?.PHONE_NEAR]);
    if (file.endsWith("powershell.exe")) {
      if (types instanceof Error) throw types;
      return { stdout: types.map((type) => `${type}\r\n`).join("") };
    }
    if (rules instanceof Error) throw rules;
    return { stdout: `\r\n${rules.map(line).join("\r\n")}\r\n\r\nEnd of search.\r\n` };
  };
  const firewall = createPhoneFirewall({
    run,
    program: PROGRAM,
    platform: "win32",
    networkInterfaces: () => ({ wifi: [adapter("192.0.2.5")] }),
    ...options,
  });
  return firewall.findProblem(isOpen).then((problem) => ({ problem, calls }));
}

test("our rule counts only for exactly this program", async () => {
  const { problem, calls } = await find([OURS]);
  assert.equal(problem, null);
  assert.match(calls[0][0], /\\System32\\reg\.exe$/);
  assert.equal(calls[0][1].at(-1), "only-whispers.exe");
  assert.equal(calls.length, 1, "it fits every home network, so the type is not read");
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
  ]) {
    assert.equal((await find(rules)).problem, expected, rules[0]);
  }
});

// The rule that Windows makes after a Yes to its own question.
const PUBLIC = BLOCK.replace("Block", "Allow");
const PRIVATE = PUBLIC.replace("Profile=Public", "Profile=Private");

test("another rule counts while it fits the type of every network", async () => {
  for (const [rules, types, expected] of [
    [[PUBLIC], [0], null],
    [[PUBLIC], [1], "firewall"],
    [[PUBLIC], [2], "firewall"],
    [[PUBLIC], [0, 1], "firewall"],
    [[PRIVATE], [1], null],
    [[PRIVATE], [0], "firewall"],
    [[PUBLIC, PRIVATE], [0, 1], null],
    [[PUBLIC, PRIVATE], [2], "firewall"],
    [[PUBLIC.replace("Profile=Public|", "")], [0, 1, 2], null], // every type
    [[PUBLIC, BLOCK], [0], "blocked"],
    [[PUBLIC, BLOCK.replace("Profile=Public", "Profile=Private")], [0], "blocked"],
  ]) {
    assert.equal((await find(rules, { types })).problem, expected, `${rules} ${types}`);
  }
});

test("without a network, open ports stay open, and closed ones need a rule for every home", async () => {
  for (const networkInterfaces of [undefined, () => ({})]) {
    const options = { types: [], ...(networkInterfaces && { networkInterfaces }) };
    assert.equal((await find([PUBLIC], { ...options, isOpen: true })).problem, null);
    assert.equal((await find([PUBLIC], options)).problem, "firewall");
    assert.equal((await find([PUBLIC, PRIVATE], options)).problem, null);
  }
});

test("only the networks where a phone can be count, never a VPN", async () => {
  const networkInterfaces = () => ({
    "Wi-Fi": [adapter("192.0.2.5"), { ...adapter("fe80::1"), family: "IPv6" }],
    "Ethernet 2": [adapter("198.51.100.7", "02:11:22:33:44:55")],
    NordLynx: [adapter("10.9.0.2", "00:00:00:00:00:00")],
    TAP: [adapter("10.8.0.6", "00:FF:11:22:33:44")],
    Loopback: [{ ...adapter("127.0.0.1", "00:00:00:00:00:00"), internal: true }],
  });
  const { calls } = await find([PUBLIC], { types: [0, 0], networkInterfaces });
  assert.equal(calls.at(-1)[2], "192.0.2.5 198.51.100.7");
  const vpn = () => ({ NordLynx: networkInterfaces().NordLynx });
  assert.equal((await find([PUBLIC], { networkInterfaces: vpn })).calls.length, 1);
});

test("a rule with a limit does not count, also with one that is not known", async () => {
  for (const [from, to] of [
    ["Protocol=17", "Protocol=6"],
    ["Active=TRUE", "Active=FALSE"],
    ["Dir=In", "Dir=Out"],
    ["App=C:", "App=D:"],
    ["App=", "LPort=5353|App="],
    ["App=", "LPort2_10=1000-2000|App="],
    ["App=", "RPort=42158|App="],
    ["App=", "RA4=10.0.0.5|App="],
    ["App=", "LA4=10.0.0.5|App="],
    ["App=", "IF={11111111-2222-4333-8444-555555555555}|App="],
    ["App=", "Svc=Dnscache|App="],
    ["App=", "New=1|App="],
  ]) {
    const { problem } = await find([PUBLIC.replace(from, to)], { types: [0] });
    assert.equal(problem, "firewall", to);
  }
});

test("a type that can't be read is an error, not a missing rule", async () => {
  await assert.rejects(find([PUBLIC], { types: new Error("too slow") }), /too slow/);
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

test("this PC can read its networks", { skip: process.platform !== "win32" }, async () => {
  const types = [];
  const run = async (file, args, options) => {
    if (file.endsWith("reg.exe")) return { stdout: line(PUBLIC) };
    const result = await promisify(execFile)(file, args, options);
    if (file.endsWith("powershell.exe")) types.push(result.stdout);
    return result;
  };
  const firewall = createPhoneFirewall({ run, program: PROGRAM });
  await firewall.findProblem();
  assert.match(types[0] ?? "", /^([012]\s+)*$/);
  // An address that this PC does not have.
  const networkInterfaces = () => ({ other: [adapter("192.0.2.77")] });
  const other = createPhoneFirewall({ run, program: PROGRAM, networkInterfaces });
  assert.equal(await other.isInNetwork(), false);
  assert.equal(types.at(-1), "");
  assert.equal(await firewall.readNetworkEvent(), await firewall.readNetworkEvent());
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
