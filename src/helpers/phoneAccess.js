const { randomBytes } = require("node:crypto");

const generation = () => randomBytes(16).toString("hex");
const validGeneration = (value) => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

function loadPhone(phone) {
  const known = validGeneration(phone.pairing) && validGeneration(phone.generation);
  return {
    id: phone.id,
    name: phone.name,
    addedAt: phone.addedAt,
    pairing: known ? phone.pairing : generation(),
    generation: known ? phone.generation : generation(),
    ...(phone.pending && { pending: true }),
  };
}

module.exports = { generation, loadPhone };
