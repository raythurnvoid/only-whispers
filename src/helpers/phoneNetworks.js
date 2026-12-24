const os = require("node:os");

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

module.exports = { nearNetworks, nearAddresses };
