const os = require("node:os");
const { isIPv4 } = require("node:net");

// A VPN adapter has no MAC address, or one of the TAP driver (00:ff). Its network is full of
// strangers, and no phone is in it.
const VPN_MAC = /^00:(00:00:00:00:00|ff:.*)$/i;

// The IPv4 networks of this PC where a phone can be, and the PC itself (internal).
const nearNetworks = (networkInterfaces = os.networkInterfaces) =>
  Object.values(networkInterfaces())
    .flat()
    .filter(({ family, internal, mac }) => family === "IPv4" && (internal || !VPN_MAC.test(mac)));

// The addresses of this PC in them.
const nearAddresses = (networkInterfaces) =>
  nearNetworks(networkInterfaces)
    .filter(({ internal }) => !internal)
    .map(({ address }) => address);

// Other networks use this range too. It is never enough to admit a phone.
function sharedAddress(address) {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split(".").map(Number);
  return a === 100 && b >= 64 && b < 128;
}

function tailscaleAddress(networkInterfaces = os.networkInterfaces, platform = process.platform) {
  if (platform !== "win32") return null;
  const addresses = networkInterfaces().Tailscale?.filter(
    (item) =>
      item.family === "IPv4" &&
      !item.internal &&
      item.mac === "00:00:00:00:00:00" &&
      sharedAddress(item.address)
  );
  return addresses?.length === 1 ? addresses[0].address : null;
}

// iroh gives the destination IP separately from the sender. Never take a VPN
// packet as nearby, even when a physical adapter uses the same range.
function phoneRoute(from, to, own, only, isNear) {
  if (sharedAddress(from) || sharedAddress(to) || only) {
    return own && to === own && (!only || only === own) && sharedAddress(from) && from !== own
      ? "tailscale"
      : null;
  }
  return isNear(from) ? "local" : null;
}

module.exports = { nearNetworks, nearAddresses, sharedAddress, tailscaleAddress, phoneRoute };
