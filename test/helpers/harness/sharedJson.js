const fs = require("node:fs");

// A JSON file that two programs use at the same time. Neither sees a half written one.
// Windows refuses a step while the other program is at the file, so try again.
const untilAllowed = (step) => {
  for (let tries = 1; ; tries++) {
    try {
      return step();
    } catch (error) {
      if (tries === 1000) throw error;
    }
  }
};

module.exports = {
  read: (file) => JSON.parse(untilAllowed(() => fs.readFileSync(file, "utf8"))),
  write(file, value) {
    const next = `${file}.${process.pid}`;
    fs.writeFileSync(next, JSON.stringify(value));
    untilAllowed(() => fs.renameSync(next, file));
  },
};
