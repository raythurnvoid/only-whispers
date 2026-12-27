// Windows lets a phone in only with a firewall rule. Everybody can read the rules, but only an
// administrator can add one.
const { execFile } = require("node:child_process");
const path = require("node:path");
const { promisify } = require("node:util");
const { nearAddresses, tailscaleAddress } = require("./phoneNetworks");

// The uninstaller deletes it by this name (resources/nsis/installer.nsh).
const RULE = "Only Whispers phone";
const RULES =
  "HKLM\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules";
const CHECK_MS = 10_000;
// A rule with only these words lets every port and every device in. Any other word can be a limit.
const NO_LIMIT =
  /^(Action=Allow|Active=TRUE|Dir=In|Protocol=17|(Profile|App|Name|Desc|EmbedCtxt|Defer|Edge)=.*)$/;
// The types of the networks with the addresses in PHONE_NEAR, as Windows counts them. The network of
// WSL has no type, so it does not count.
const TYPES = ["Public", "Private", "Domain"];
// When the current Wi-Fi has no rule, check Tailscale's own rule for its
// adapter. Never add a rule or open the nearby ports on the strength of it.
const CHECK_TAILSCALE =
  "$ErrorActionPreference = 'Stop'; " +
  "$profile = (Get-NetConnectionProfile -InterfaceAlias Tailscale).NetworkCategory; " +
  "if ($profile -eq 'DomainAuthenticated') { $profile = 'Domain' }; " +
  "Get-NetFirewallRule -PolicyStore ActiveStore -DisplayName Tailscale-In | Where-Object { " +
  "$_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and " +
  "($_.Profile -eq 'Any' -or $_.Profile.ToString().Split(', ') -contains [string]$profile) } | " +
  "Get-NetFirewallAddressFilter | ForEach-Object { " +
  "if ($_.LocalAddress -contains $env:PHONE_VPN) { 'allowed' } }";
const READ_TYPES =
  "$near = foreach ($i in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) { " +
  "$ip = $i.GetIPProperties(); if ($ip.UnicastAddresses | Where-Object { " +
  "$env:PHONE_NEAR.Split(' ') -contains $_.Address }) " +
  "{ $ip.GetIPv4Properties().Index } }; " +
  "Get-CimInstance -ErrorAction Stop -Namespace root/StandardCimv2 MSFT_NetConnectionProfile | " +
  "Where-Object InterfaceIndex -In $near | ForEach-Object { [int]$_.NetworkCategory }";
// The path of the app comes from the environment, so its letters are never read as code.
const ADD =
  "$netsh = Start-Process $env:PHONE_NETSH $env:PHONE_NETSH_ARGS -Verb RunAs -WindowStyle Hidden " +
  "-Wait -PassThru -ErrorAction Stop; exit $netsh.ExitCode";

function createPhoneFirewall({
  run = promisify(execFile),
  program = process.execPath,
  platform = process.platform,
  networkInterfaces,
} = {}) {
  const system = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const runPowerShell = (line, options) =>
    run(
      path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", line],
      { windowsHide: true, ...options }
    );
  async function readTypes() {
    const PHONE_NEAR = nearAddresses(networkInterfaces).join(" ");
    if (!PHONE_NEAR) return [];
    const env = { ...process.env, PHONE_NEAR };
    const { stdout } = await runPowerShell(READ_TYPES, { timeout: CHECK_MS, env });
    return stdout.match(/\d/g) ?? [];
  }
  // reg.exe writes other letters than a-z in the code page of the PC.
  const app = program.replace(/[$()+.?[\\\]^{|}*]/g, "\\$&").replace(/[^\x20-\x7e]+/g, "[^|]+");
  const isProgram = new RegExp(`\\|App=${app}\\|`, "i");

  return {
    tailscaleAddress: () => tailscaleAddress(networkInterfaces, platform),

    async allowsTailscale(ip) {
      const { stdout } = await runPowerShell(CHECK_TAILSCALE, {
        timeout: CHECK_MS,
        env: { ...process.env, PHONE_VPN: ip },
      });
      return stdout.split(/\r?\n/).includes("allowed");
    },

    // null: a phone can connect. "firewall": no rule lets it in. "blocked": Windows has a rule
    // against this program, and such a rule wins over every other one. isOpen: the ports are open.
    async findProblem(isOpen) {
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
      if (rules.some((rule) => rule.includes(`|Name=${RULE}|`))) return null;
      // Another rule is enough when it fits every network of now. For example the one that Windows
      // makes after its own question. It is often only for one type of network.
      const open = rules.filter((rule) =>
        rule
          .split("|")
          .slice(1, -1)
          .every((word) => NO_LIMIT.test(word))
      );
      if (!open.length) return "firewall";
      let types = await readTypes();
      // Nobody knows the type of the next network. Only ports that are open already may stay open.
      if (!types.length && !isOpen) types = ["0", "1"];
      const fits = (type) =>
        open.some((rule) => !rule.includes("|Profile=") || rule.includes(`|Profile=${type}|`));
      return types.every((type) => fits(TYPES[type])) ? null : "firewall";
    },

    // False without a network where a phone can be.
    async isInNetwork() {
      return (await readTypes()).length > 0;
    },

    // The newest line in the network log of Windows. A connect, also after sleep, and a new type of
    // the network each write one. It has the name of the network, so never log it.
    async readNetworkEvent() {
      if (platform !== "win32") return "";
      const { stdout } = await run(
        path.win32.join(system, "wevtutil.exe"),
        ["qe", "Microsoft-Windows-NetworkProfile/Operational", "/c:1", "/rd:true"],
        { windowsHide: true, timeout: CHECK_MS }
      );
      return stdout;
    },

    // Windows asks the user. Ports: see phoneReceiver.js.
    async allow() {
      const args =
        `advfirewall firewall add rule name="${RULE}" dir=in action=allow program="${program}" ` +
        "protocol=UDP localport=42158-42167 remoteip=localsubnet profile=private,public enable=yes";
      await runPowerShell(ADD, {
        env: {
          ...process.env,
          PHONE_NETSH: path.win32.join(system, "netsh.exe"),
          PHONE_NETSH_ARGS: args,
        },
      });
    },
  };
}

module.exports = { createPhoneFirewall };
