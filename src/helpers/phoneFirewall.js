// Windows lets a phone in only with a firewall rule. Everybody can read the rules, but only an
// administrator can add one.
const { execFile } = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");

// The uninstaller deletes it by this name (resources/nsis/installer.nsh).
const RULE = "Only Whispers phone";
const RULES =
  "HKLM\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules";
const CHECK_MS = 10_000;
// The path of the app comes from the environment, so its letters are never read as code.
const ADD =
  "$netsh = Start-Process $env:PHONE_NETSH $env:PHONE_NETSH_ARGS -Verb RunAs -WindowStyle Hidden " +
  "-Wait -PassThru -ErrorAction Stop; exit $netsh.ExitCode";

function createPhoneFirewall({
  run = promisify(execFile),
  program = process.execPath,
  platform = process.platform,
} = {}) {
  const system = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  // reg.exe writes other letters than a-z in the code page of the PC.
  const app = program.replace(/[$()+.?[\\\]^{|}*]/g, "\\$&").replace(/[^\x20-\x7e]+/g, "[^|]+");
  const isProgram = new RegExp(`\\|App=${app}\\|`, "i");

  return {
    // null: a phone can connect. "firewall": our rule is missing. "blocked": Windows has a rule
    // against this program, and such a rule wins over ours.
    async findProblem() {
      if (platform !== "win32") return null;
      const { stdout } = await run(
        path.win32.join(system, "reg.exe"),
        ["query", RULES, "/d", "/f", path.win32.basename(program)],
        { windowsHide: true, timeout: CHECK_MS }
      ).catch((error) => {
        // No rule has the name of this program.
        if (error.code === 1 && !error.stderr) return { stdout: "" };
        throw error;
      });
      const rules = stdout
        .split(/\r?\n/)
        .filter((rule) => isProgram.test(rule) && /\|Active=TRUE\|Dir=In\|/.test(rule));
      const isTcp = (rule) => rule.includes("|Protocol=6|");
      if (rules.some((rule) => rule.includes("|Action=Block|") && !isTcp(rule))) return "blocked";
      return rules.some((rule) => rule.includes(`|Name=${RULE}|`)) ? null : "firewall";
    },

    // Windows asks the user. Ports: see phoneReceiver.js.
    async allow() {
      const args =
        `advfirewall firewall add rule name="${RULE}" dir=in action=allow program="${program}" ` +
        "protocol=UDP localport=42158-42167 remoteip=localsubnet profile=private,public enable=yes";
      await run(
        path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", ADD],
        {
          windowsHide: true,
          env: {
            ...process.env,
            PHONE_NETSH: path.win32.join(system, "netsh.exe"),
            PHONE_NETSH_ARGS: args,
          },
        }
      );
    },
  };
}

module.exports = { createPhoneFirewall };
