const fs = require("fs");
const http = require("http");
const path = require("path");
const { createInterface } = require("readline");
const { setTimeout: sleep } = require("timers/promises");
const { LocalCleanup, MODEL, REVISION, CHECKSUM } = require("./localCleanup");
const {
  programPath,
  hasCudaFiles,
  newConnection,
  readAnswer,
  request,
  refusal,
  connect,
  prove,
  shareModel,
} = require("./modelkettle");

// Gemma in modelkettle, which loads it once for all apps of the user. The prompts, limits and
// checks are those of our own runner. Without the service, our own runner does the work.
const NAME = `unsloth/gemma-4-E2B-it-GGUF@${REVISION}/${MODEL}#sha256:${CHECKSUM}`;
const START_MS = 20000;
// The service gives up after 10 minutes. Leave time for its last line.
const LOAD_MS = 610000;
// How long a quit waits until the service has unloaded the model.
const UNLOAD_MS = 3000;
// During an update the service can be gone for some seconds.
const GONE_WAITS = [0, 10000, 10000, 10000];

// A state that passes by itself. Then our own runner must not load a second copy.
function problemOf({ status, code }) {
  if (code === "card_full") return "memory";
  if (status === 429 || code === "cuda_in_use" || code === "vulkan_in_use") return "busy";
}

const auth = ({ key }) => ({ authorization: `Bearer ${key}` });

async function unload({ request: held, service, id }) {
  const agent = newConnection();
  const signal = AbortSignal.timeout(UNLOAD_MS);
  try {
    await prove(service, agent, signal);
    const options = { method: "DELETE", agent, signal, headers: auth(service) };
    await request(`${service.url}/v1/hold?id=${encodeURIComponent(id)}`, options);
  } catch {
    // Closing our connection is enough. Then the model leaves 30 s later.
  } finally {
    agent.destroy();
    held.destroy();
  }
}

class ServiceCleanup extends LocalCleanup {
  constructor(...args) {
    super(...args);
    // Lost cleanups in a row. From 2 on, our own runner does the work until the app ends.
    this.serviceFailures = 0;
    const folder = `hub/models--unsloth--gemma-4-E2B-it-GGUF/snapshots/${REVISION}`;
    this.sharedModel = path.join(path.dirname(programPath()), folder, MODEL);
    // Remove could not delete the shared name, so the next app start does it.
    this.leftover = path.join(this.root, "shared-model");
  }

  async prepare(options) {
    if (fs.existsSync(this.leftover)) await this.removeSharedModel();
    return super.prepare(options);
  }

  // While the service loads the model again, the text goes to Luna or stays raw.
  isReady() {
    return super.isReady() && !!this.connection.device;
  }

  async start(signal) {
    if (this.model !== MODEL || this.serviceFailures > 1) return super.start(signal);
    try {
      const connection = await this.startService(signal);
      if (!this.usedService) {
        this.usedService = true;
        // The Logs page shows only warnings.
        const details = { version: connection.service.version, device: connection.device };
        this.logger.warn("Cleanup uses modelkettle", details, "local-cleanup");
      }
      return connection;
    } catch (error) {
      // Then stop() ends the hold.
      signal.throwIfAborted();
      const problem = problemOf(error);
      if (problem) {
        this.letGo();
        if (problem === "memory") error.message = "Not enough free GPU memory.";
        throw Object.assign(error, { problem });
      }
      this.serviceFailures = 2;
      const { message } = error.cause ?? error;
      this.logger.warn("Cleanup does not use modelkettle", { error: message }, "local-cleanup");
      await this.letGo();
    }
    return super.start(signal);
  }

  async startService(signal) {
    // The user can remove it. Then its folder must not come back.
    if (!fs.existsSync(programPath())) throw new Error("It is not installed.");
    if (!hasCudaFiles()) throw new Error("It has no CUDA files.");
    const ownModel = path.join(this.directory, MODEL);
    if (!fs.existsSync(this.sharedModel)) await shareModel(ownModel, this.sharedModel);
    const waits = [...GONE_WAITS];
    let repaired = false;
    for (;;) {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(START_MS)]);
      const service = await connect("0.5", limit);
      try {
        return await this.hold(service, signal);
      } catch (error) {
        signal.throwIfAborted();
        const isGone = [undefined, 401, 503].includes(error.status);
        if (error.param === "model" && !repaired) {
          repaired = true;
          await shareModel(ownModel, this.sharedModel);
        } else if (error.code === "card_full" && this.gpu?.english.connection) {
          await this.gpu.releaseEnglish();
        } else if (isGone && waits.length) {
          await sleep(waits.shift(), undefined, { signal });
        } else throw error;
        this.letGo();
      }
    }
  }

  // Gives the connection when the model is loaded. The model stays as long as it is open.
  async hold(service, signal) {
    const agent = newConnection();
    await prove(service, agent, signal);
    const name = encodeURIComponent(NAME);
    const address = `${service.url}/v1/hold?kind=text&device=cuda&model=${name}`;
    const held = { service, request: http.get(address, { agent, headers: auth(service) }) };
    this.held = held;
    const connection = { service, device: null, openRequests: 0 };
    const loaded = Promise.withResolvers();
    signal.addEventListener("abort", () => loaded.reject(signal.reason), { once: true });
    let timer = setTimeout(() => loaded.reject(new Error("No answer.")), START_MS);
    held.request.on("error", loaded.reject);
    held.request.on("response", (answer) => {
      if (answer.statusCode !== 200) {
        readAnswer(answer).then((refused) => loaded.reject(refusal(refused)), loaded.reject);
        return;
      }
      clearTimeout(timer);
      const late = Object.assign(new Error("The model took too long to load."), { status: 409 });
      timer = setTimeout(() => loaded.reject(late), LOAD_MS);
      const fail = (error, isFailure) => {
        connection.closed = true;
        loaded.reject(error);
        this.lose(connection, error, isFailure);
      };
      answer.on("close", () => {
        fail(new Error("The service is gone."), connection.openRequests > 0);
      });
      const lines = createInterface({ input: answer });
      lines.on("error", () => {});
      lines.on("line", (line) => {
        let state;
        try {
          state = JSON.parse(line);
        } catch {
          return; // The service ended in the middle of a line.
        }
        const { hold: id, device, error, code } = state;
        held.id ??= id;
        // Newer versions can send other lines.
        if (device === undefined) return;
        connection.device = device;
        if (error || (device && device !== "cuda")) {
          const message = error ?? "The service used the wrong GPU library.";
          fail(Object.assign(new Error(message), { status: 409, code }), true);
        } else if (device) loaded.resolve();
      });
    });
    await loaded.promise.finally(() => clearTimeout(timer));
    return connection;
  }

  // The hold ended, or a job got no good answer.
  lose(connection, error, isFailure) {
    if (this.connection !== connection) return;
    // 401 and 503: a new version takes over.
    const problem = problemOf(error);
    if (isFailure && !problem && ![401, 503].includes(error.status)) this.serviceFailures++;
    this.problem = problem;
    this.runtimeError = true;
    this.scheduleRetry(!problem);
    void this.stop();
  }

  runnerFailed(connection, signal, error) {
    if (!connection.service) return super.runnerFailed(connection, signal, error);
    if (signal?.aborted || this.shuttingDown || error.runnerFailure === false) return;
    this.lose(connection, error, true);
  }

  async answer(...args) {
    const text = await super.answer(...args);
    if (this.serviceFailures < 2) this.serviceFailures = 0;
    return text;
  }

  async send(connection, job, signal, priority) {
    const { service } = connection;
    if (!service) return super.send(connection, job, signal);
    const agent = newConnection();
    connection.openRequests++;
    try {
      await prove(service, agent, signal);
      const { status, body } = await request(
        `${service.url}/v1/chat/completions`,
        {
          method: "POST",
          agent,
          signal,
          headers: { ...auth(service), "content-type": "application/json" },
        },
        JSON.stringify({ model: NAME, device: "cuda", priority, ...job, reasoning_effort: "none" })
      );
      if (status === 200 && body.service?.device === "cuda")
        return { ...body.choices[0], serviceMs: body.service.run_ms };
      const { code } = body.error ?? {};
      throw Object.assign(new Error(`Local cleanup failed (HTTP ${status}, ${code}).`), {
        status,
        code,
        // 400: this request does not fit. 429: too many jobs wait.
        runnerFailure: status !== 400 && status !== 429,
      });
    } catch (error) {
      if (!signal.aborted) throw error;
      // A phone, a Retry or an Upload can wait behind other apps. The service still works then.
      throw Object.assign(signal.reason, { runnerFailure: priority === "live" });
    } finally {
      connection.openRequests--;
      agent.destroy();
    }
  }

  // The model stays loaded for 30 s for a new hold, for example after an app update. When we are
  // done with it, it leaves at once if no other app uses it.
  letGo() {
    const { held } = this;
    this.held = null;
    if (held) {
      const isDone =
        this.removing || this.serviceFailures > 1 || (this.shuttingDown && !this.forUpdate);
      if (isDone && held.id) this.unloading = unload(held);
      else held.request.destroy();
    }
    return this.unloading;
  }

  async stop() {
    await super.stop();
    await this.letGo();
  }

  shutdown(forUpdate) {
    this.forUpdate = forUpdate;
    return super.shutdown();
  }

  async remove() {
    try {
      return await super.remove();
    } finally {
      await this.removeSharedModel();
    }
  }

  // Windows refuses it while another app uses the model.
  async removeSharedModel() {
    try {
      await fs.promises.rm(this.sharedModel, { force: true });
      await fs.promises.rm(this.leftover, { force: true });
    } catch {
      await fs.promises.writeFile(this.leftover, "");
    }
  }
}

module.exports = { ServiceCleanup };
