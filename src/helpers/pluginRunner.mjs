// Runs one plugin in its own process and answers the app. Started by pluginHost.js.
import { pathToFileURL } from "node:url";

const [main, dataDir] = process.argv.slice(2);
// Without this, an Electron app that the plugin starts would run as plain Node.
delete process.env.ELECTRON_RUN_AS_NODE;
process.on("disconnect", () => process.exit());

// The full error goes to data/plugin.log, only its text goes to the app.
const report = (error) => {
  console.error(error);
  return String(error?.message ?? error);
};

// The places where a text can go, in the order of the switch key. chosen picks one of them, and
// null leaves it to the user when the picked one is gone.
function setTargets(targets, chosen) {
  const good =
    Array.isArray(targets) &&
    targets.every(
      ({ id, name } = {}) => id && typeof id === "string" && typeof name === "string" && name.trim()
    ) &&
    new Set(targets.map(({ id }) => id)).size === targets.length &&
    (chosen === undefined || chosen === null || targets.some(({ id }) => id === chosen));
  if (!good) {
    throw new Error(
      "setTargets needs a list of { id, name }, with each id once, and a chosen id of the list."
    );
  }
  process.send({ targets: targets.map(({ id, name }) => ({ id, name })), chosen });
}

let plugin;
try {
  const { default: activate } = await import(pathToFileURL(main));
  if (typeof activate !== "function") {
    throw new Error("The main file must have a function as its default export.");
  }
  plugin = await activate({ dataDir, setTargets });
} catch (error) {
  await new Promise((sent) => process.send({ failed: report(error) }, sent));
  process.exit(1);
}

process.on("message", async ({ id, event, data }) => {
  try {
    if (typeof plugin?.[event] !== "function") throw new Error(`The plugin has no ${event}.`);
    process.send({ id, result: await plugin[event](data) });
  } catch (error) {
    process.send({ id, error: report(error) });
  }
});
process.send({ ready: true });
