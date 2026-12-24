const { createCipheriv, createHmac, randomBytes } = require("node:crypto");

// The first packet of a new QUIC connection (RFC 9001). Everybody can send it with a false sender
// address, because its sender needs no answer. It holds only PING and padding.
const SALT = Buffer.from("38762cf7f55934b34d179ae6a4c80cadccbb7f0a", "hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

function expand(secret, label, length) {
  const name = Buffer.from(`tls13 ${label}`);
  const info = Buffer.concat([Buffer.from([0, length, name.length]), name, Buffer.from([0, 1])]);
  return hmac(secret, info).subarray(0, length);
}

module.exports = function firstPacket() {
  const to = randomBytes(8);
  const secret = expand(hmac(SALT, to), "client in", 32);
  const content = Buffer.alloc(1162);
  content[0] = 1;
  const size = Buffer.alloc(2);
  size.writeUInt16BE(0x4000 | (4 + content.length + 16));
  const header = Buffer.concat([
    Buffer.from([0xc3, 0, 0, 0, 1, 8]),
    to,
    Buffer.from([8]),
    randomBytes(8),
    Buffer.from([0]),
    size,
    Buffer.alloc(4),
  ]);
  const key = expand(secret, "quic key", 16);
  const cipher = createCipheriv("aes-128-gcm", key, expand(secret, "quic iv", 12));
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(content), cipher.final(), cipher.getAuthTag()]);
  const mask = createCipheriv("aes-128-ecb", expand(secret, "quic hp", 16), null).update(
    body.subarray(0, 16)
  );
  header[0] ^= mask[0] & 0x0f;
  for (let i = 0; i < 4; i++) header[header.length - 4 + i] ^= mask[i + 1];
  return Buffer.concat([header, body]);
};
