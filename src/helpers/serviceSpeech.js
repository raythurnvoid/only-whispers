const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { createInterface } = require("readline");
const { execFile } = require("child_process");
const { createHmac, randomBytes } = require("crypto");
const { promisify } = require("util");
const { setTimeout: sleep } = require("timers/promises");
const { CudaSpeech, REVISION, FILE, CHECKSUM, SILENCE, fileId } = require("./cudaSpeech");
const { newWav, toFloat } = require("./parakeetWorker");
const { pluginEnv } = require("./pluginHost");

// Kiita in modelkettle, a program that loads the model once for all apps of the user. It
// belongs to no app and ends by itself. Another app brings it. Without it, our own program does the
// work.
const NAME = `cattworks/kiita-nano-gguf@${REVISION}/${FILE}#sha256:${CHECKSUM}`;
// Time to connect. The first Vulkan load can take longer.
const START_MS = 20000;

// One new connection for the proof and the request after it, and never a second one. Else another
// program could take the address of the service in between. This agent also never uses a proxy.
function newConnection() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const connect = agent.createConnection;
  let used = false;
  agent.createConnection = (options, done) => {
    if (used) return void done(new Error("The speech service is gone."));
    used = true;
    return connect.call(agent, options);
  };
  return agent;
}

async function readAnswer(answer) {
  const body = JSON.parse(Buffer.concat(await answer.toArray()).toString());
  return { status: answer.statusCode, body };
}

function request(url, options, body) {
  return new Promise((resolve, reject) => {
    http
      .request(url, options, (answer) => readAnswer(answer).then(resolve, reject))
      .on("error", reject)
      .end(body);
  });
}

const refusal = ({ status, body }) =>
  Object.assign(new Error(body.error?.message ?? "Invalid speech service answer."), { status });

class ServiceSpeech extends CudaSpeech {
  // The program lives in a folder the user can change. Never give it higher rights.
  static hasNormalRights() {
    try {
      const { app } = require("electron");
      const own = app.getAppMetrics().find((entry) => entry.pid === process.pid);
      if (own?.integrityLevel !== "medium") return false;
      // Electron also calls medium-plus "medium". Check the exact integrity label a child gets.
      // Resolve Windows itself, never a path from the app's environment.
      const system = fs.realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot\\System32");
      const groups = require("child_process").execFileSync(
        path.join(system, "whoami.exe"),
        ["/groups", "/fo", "csv", "/nh"],
        { cwd: system, env: {}, encoding: "utf8", windowsHide: true, timeout: 2000 }
      );
      // The third column is the SID. Ignore localized group names.
      const labels = groups.match(/^"[^"]*","[^"]*","S-1-16-\d+",/gm);
      return labels?.length === 1 && labels[0].endsWith(',"S-1-16-8192",');
    } catch {
      return false;
    }
  }

  constructor(userData, runtime, logger) {
    super(userData, runtime, logger);
    this.jobs = new Set();
    // The service takes 16-bit sound. FFmpeg makes it while the user speaks.
    this.sampleBytes = 2;
    // The service, the service after its restart, and then our own program.
    this.tries = 3;
    // Lost sounds in a row. From 2 on, our own program does the work until the app ends.
    this.failures = 0;
    // What `connect` printed. Null while our own program does the work.
    this.service = null;
    this.program = ServiceSpeech.program;
    const folder = `hub/models--cattworks--kiita-nano-gguf/snapshots/${REVISION}`;
    this.sharedModel = path.join(path.dirname(this.program), folder, FILE);
  }

  static get program() {
    const home = process.env.MODELKETTLE_HOME ?? path.join(os.userInfo().homedir, ".modelkettle");
    return path.join(home, "modelkettle.exe");
  }

  // The service checks the model file, and start() prepares the rest.
  async prepare() {
    if (!fs.existsSync(this.model)) await super.prepare(false);
  }

  async start(step = () => {}) {
    step("serviceMs");
    // Without the CUDA files our own program can't run yet.
    const asksService = this.failures < 2 || !(await this.runtime.hasRuntime());
    if (asksService && (await this.startService())) return;
    this.service = null;
    try {
      await super.prepare();
      await super.start(step);
    } catch (error) {
      // For example a full card. The next start asks the service again.
      this.failures = 0;
      throw error;
    }
  }

  // False when our own program must do the work.
  async startService() {
    const isFirst = !this.service;
    try {
      // The user can remove it. Then its folder must not come back.
      if (!fs.existsSync(this.program)) throw new Error("It is not installed.");
      if (!fs.existsSync(this.sharedModel)) await this.shareModel();
      // Our own Kiita can need these later. The service does not wait for them.
      if (!(await this.runtime.hasRuntime()))
        void this.runtime.installRuntime().catch((error) => {
          if (this.controller.signal.aborted) return;
          this.logger?.warn("The CUDA download failed", { error: error.message }, "gpu-speech");
        });
      await this.connect().catch(async (error) => {
        if (error.status !== 409) throw error;
        // The file there is damaged or gone. Check ours, and give it to the service again.
        this.verifiedId = null;
        await super.prepare(false);
        await this.shareModel();
        await this.connect();
      });
      if (isFirst) {
        // The Logs page shows only warnings.
        const details = { version: this.service.version, device: this.device };
        this.logger?.warn("Speech uses modelkettle", details, "gpu-speech");
      }
      return true;
    } catch (error) {
      this.lose(this.held);
      if (this.closing || this.controller.signal.aborted) throw error;
      // The contract says to ask again after 10 s. We don't: our own program works then, and a
      // change back only saves memory.
      this.failures = 2;
      const { message } = error.cause ?? error;
      this.logger?.warn("Speech does not use modelkettle", { error: message }, "gpu-speech");
      return false;
    }
  }

  // Create only folders below the home. A recursive mkdir can undo a removal during a retry.
  async makeSharedFolder(folder) {
    let dir = path.dirname(this.program);
    for (const name of path.relative(dir, folder).split(path.sep)) {
      dir = path.join(dir, name);
      try {
        await fs.promises.mkdir(dir);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
  }

  // A second name for our model file, in the folder of the service.
  async shareModel() {
    const next = `${this.sharedModel}.${randomBytes(8).toString("hex")}`;
    await this.makeSharedFolder(path.dirname(next));
    try {
      // Windows can't make a link on another drive.
      await fs.promises.link(this.model, next).catch(() => fs.promises.copyFile(this.model, next));
      // Windows refuses it while the service uses the file that is there.
      await fs.promises.rename(next, this.sharedModel).catch(() => {});
    } finally {
      await fs.promises.rm(next, { force: true });
    }
  }

  async connect() {
    const limit = new AbortController();
    const timer = setTimeout(
      () => limit.abort(new Error("The speech service took too long to start.")),
      START_MS
    );
    const signal = AbortSignal.any([this.controller.signal, limit.signal]);
    try {
      const { stdout } = await promisify(execFile)(this.program, ["connect"], {
        // Our own environment has the user's API keys.
        env: { ...pluginEnv(), MODELKETTLE_HOME: process.env.MODELKETTLE_HOME },
        windowsHide: true,
        signal,
      });
      this.service = JSON.parse(stdout);
      if (this.service.contract.localeCompare("0.4", "en", { numeric: true }) < 0)
        throw new Error("Speech needs modelkettle 0.4 or newer.");
      await this.hold(signal, timer);
    } finally {
      clearTimeout(timer);
    }
  }

  // The service keeps the model loaded as long as this connection is open.
  async hold(signal, timer) {
    const { url, key } = this.service;
    const agent = newConnection();
    await this.prove(agent, signal);
    if (this.closing) throw new Error("GPU speech was stopped.");
    const address = `${url}/v1/hold?device=gpu&model=${encodeURIComponent(NAME)}`;
    const headers = { authorization: `Bearer ${key}` };
    const held = http.get(address, { agent, signal, headers });
    this.held = held;
    const answer = await new Promise((resolve, reject) => {
      held.on("response", resolve).on("error", reject);
    });
    if (answer.statusCode !== 200) {
      const refused = await readAnswer(answer);
      agent.destroy();
      throw refusal(refused);
    }
    const loaded = Promise.withResolvers();
    answer.on("close", () => {
      loaded.reject(new Error("The speech service did not load the model."));
      this.lose(held);
    });
    this.device = undefined;
    let loadTimer;
    const lines = createInterface({ input: answer });
    lines.on("error", () => {});
    lines.on("line", (line) => {
      let device;
      let error;
      try {
        ({ device, error } = JSON.parse(line));
      } catch {
        // The service ended in the middle of a line.
      }
      // Newer versions can send other lines.
      if (device === undefined) return;
      this.device = device;
      if (error) {
        if (this.ready) this.onCardLoss?.();
        else loaded.reject(new Error(error));
      } else if (device === null && !this.ready) {
        clearTimeout(timer);
        loadTimer ??= setTimeout(() => held.destroy(), 600000);
      } else loaded.resolve();
    });
    await loaded.promise.finally(() => clearTimeout(loadTimer));
    // It checked the file that it just loaded. If that is ours, our own program can trust it.
    const [shared, own] = await Promise.all(
      [this.sharedModel, this.model].map((file) => fileId(file).catch(() => null))
    );
    if (loadTimer && shared === own) this.verifiedId = own;
    if (this.held !== held) throw new Error("The speech service is gone.");
    this.ready = true;
    this.problem = undefined;
  }

  lose(held, reason = "exit") {
    if (this.held !== held) return;
    this.held = null;
    held?.destroy();
    if (!this.ready) return;
    this.ready = false;
    this.problem = "runtime";
    // Now, since the restart can begin before the job itself sees that the service is gone.
    if ([...this.jobs].some((job) => !job.isDraft)) this.failures++;
    this.onLoss?.(reason);
  }

  // Another program can have the address now, so ask for the proof before the sound.
  async prove(agent, signal) {
    const { url, proof_key: key } = this.service;
    const nonce = randomBytes(16).toString("hex");
    const { body } = await request(`${url}/v1/service?nonce=${nonce}`, {
      agent,
      signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
    });
    if (body.proof === createHmac("sha256", key).update(nonce).digest("hex")) return;
    agent.destroy();
    throw new Error("The speech service is gone.");
  }

  async send(pcm, terms, isDraft, signal) {
    const agent = newConnection();
    try {
      const edge = randomBytes(16).toString("hex");
      const fields = {
        model: NAME,
        device: "gpu",
        language: "en",
        transcript_mode: "clean",
        priority: isDraft ? "interactive" : "live",
        repair: !isDraft,
        hotwords_mode: "checked",
        hotwords: terms,
      };
      const part = (name) => `--${edge}\r\ncontent-disposition: form-data; name="${name}"`;
      const text = Object.entries(fields).map(
        ([name, value]) => `${part(name)}\r\n\r\n${value}\r\n`
      );
      // One second of float32 silence needs half as many zero bytes in PCM16.
      if (pcm === SILENCE) pcm = pcm.subarray(0, pcm.length / 2);
      // By hand, since FormData needs some ms for a long recording.
      const body = Buffer.concat([
        Buffer.from(`${text.join("")}${part("file")}; filename="sound.wav"\r\n\r\n`),
        newWav(pcm.length).subarray(0, 44),
        pcm,
        Buffer.from(`\r\n--${edge}--\r\n`),
      ]);
      await this.prove(agent, signal);
      return await request(
        `${this.service.url}/v1/audio/transcriptions`,
        {
          method: "POST",
          agent,
          signal,
          headers: {
            authorization: `Bearer ${this.service.key}`,
            "content-type": `multipart/form-data; boundary=${edge}`,
          },
        },
        body
      );
    } finally {
      // When the service ends a connection first, Windows can use its port again too early. Then
      // the next connection fails.
      agent.destroy();
    }
  }

  async decode(pcm, terms, isDraft = false, live = false) {
    if (!this.service)
      return super.decode(pcm === SILENCE ? pcm : toFloat(pcm), terms, isDraft, live);
    if (!this.ready) throw new Error("GPU speech is not running.");
    const { held } = this;
    // The final text does not wait for a draft.
    if (!isDraft) for (const job of this.jobs) if (job.isDraft) job.abort();
    const seconds = pcm.length / 32000;
    const late = AbortSignal.timeout(live ? Math.max(14000, 10000 + 500 * seconds) : 60000);
    const job = new AbortController();
    job.isDraft = isDraft;
    this.jobs.add(job);
    this.openJobs++;
    const signal = AbortSignal.any([job.signal, late]);
    const start = performance.now();
    try {
      let answer = await this.send(pcm, terms, isDraft, signal);
      // Too many jobs wait there.
      while (answer.status === 429 && !isDraft) {
        await sleep(2000, undefined, { signal });
        answer = await this.send(pcm, terms, isDraft, signal);
      }
      if (answer.status === 500 && (!isDraft || pcm === SILENCE))
        answer = await this.send(pcm, terms, isDraft, signal);
      // Without `service` it is no answer of modelkettle, so it doesn't get this sound again.
      if (answer.status !== 200 || !answer.body.service) throw refusal(answer);
      // Silence says nothing about the speed of a real text.
      if (pcm !== SILENCE) this.slow = performance.now() - start > 1000;
      const { text, service } = answer.body;
      this.jobDevice = service.device;
      const reason = service.suspect_reason;
      if (isDraft) return reason ? null : text.trim();
      this.failures = 0;
      if (reason)
        this.logger?.warn("The speech text is not sure", { seconds, reason }, "gpu-speech");
      // Also the model's repair repeats itself.
      if (reason === "repeats")
        throw Object.assign(new Error("The speech model could not write this recording."), {
          code: "NO_TRANSCRIPT",
        });
      if (text) this.retried = false;
      return text.trim();
    } catch (error) {
      if (isDraft) return null;
      if (error.code === "NO_TRANSCRIPT") throw error;
      // A service that is gone gets the sound once more after its restart. One that hangs, or
      // that refuses this sound, does not get it again.
      const isGone = !late.aborted && [undefined, 401, 503].includes(error.status);
      if (!isGone) {
        this.failures = 2;
        // Without the CUDA files our own program can't run yet. The service keeps the next sounds.
        if (!(await this.runtime.hasRuntime())) throw error;
      }
      this.lose(held, late.aborted ? "timeout" : error.status ? `answer-${error.status}` : "exit");
      throw error;
    } finally {
      this.jobs.delete(job);
      this.openJobs--;
    }
  }

  async stop() {
    // The service goes on for the other apps. Our own program finishes its work first.
    if (this.service) {
      this.ready = false;
      this.lose(this.held);
      for (const job of this.jobs) job.abort();
    }
    await super.stop();
  }
}

module.exports = { ServiceSpeech };
