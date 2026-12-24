const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const http = require("node:http");

const modulePath = require.resolve("../../src/helpers/chatgptAuth");
const originalLoad = Module._load;
const originalFetch = global.fetch;
let userData;
let loginFile;
test.beforeEach(() => {
  global.fetch = async () => new Response(null, { status: 200 });
});
test.afterEach(() => {
  Module._load = originalLoad;
  global.fetch = originalFetch;
  if (userData) fs.rmSync(userData, { recursive: true, force: true });
});

// Loads a fresh auth module whose saved sign-in has an expired access token.
// The stored file is plain JSON (secretCrypto is stubbed).
function loadAuth({ shell = {}, warn = () => {} } = {}) {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "chatgpt-auth-"));
  fs.mkdirSync(path.join(userData, "secure-keys"));
  loginFile = path.join(userData, "secure-keys", "CHATGPT_AUTH.enc");
  fs.writeFileSync(
    loginFile,
    JSON.stringify({
      clientID: "client",
      hostID: "host",
      access: "old-access",
      refresh: "old-refresh",
      expires: Date.now() - 1000,
      email: "me@example.com",
    })
  );
  delete require.cache[modulePath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (parent?.filename !== modulePath) return originalLoad.call(this, request, parent, isMain);
    if (request === "electron") return { app: { getPath: () => userData }, shell };
    if (request === "./debugLogger") return { info() {}, warn };
    if (request === "./secretCrypto") {
      return {
        encrypt: (text) => Buffer.from(text),
        decrypt: (buffer) => ({ value: buffer.toString() }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return require(modulePath);
}

test("a refresh token OpenAI refuses ends the sign-in and tells the windows once", async () => {
  const auth = loadAuth();
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  };
  let notified = 0;
  auth.onStatusChange(() => notified++);

  // Cleanup asks for a token from several places at once.
  const tokens = await Promise.all([
    auth.getAccessToken(),
    auth.getAccessToken(),
    auth.getAccessToken(),
  ]);

  assert.deepEqual(tokens, ["", "", ""]);
  assert.equal(notified, 1);
  assert.deepEqual(await auth.status(), {
    signedIn: false,
    email: "me@example.com",
    expired: true,
    signedOut: false,
  });
  // The dead token is not sent again.
  assert.equal(await auth.getAccessToken(), "");
  assert.equal(calls, 1);
});

test("a refresh that fails offline keeps the sign-in for the next try", async () => {
  const auth = loadAuth();
  global.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  let notified = 0;
  auth.onStatusChange(() => notified++);

  assert.equal(await auth.getAccessToken(), "");
  assert.equal(notified, 0);
  assert.deepEqual(await auth.status(), {
    signedIn: true,
    email: "me@example.com",
    expired: false,
    signedOut: false,
  });
});

test("sign-out notifies sockets before the disk write finishes", async (t) => {
  const auth = loadAuth();
  const started = Promise.withResolvers();
  const disk = Promise.withResolvers();
  const write = fs.promises.writeFile;
  t.mock.method(fs.promises, "writeFile", async (...args) => {
    started.resolve();
    await disk.promise;
    return write(...args);
  });
  let signedIn = true;
  auth.onStatusChange((status) => {
    signedIn = status.signedIn;
  });
  const signOut = auth.signOut();
  await started.promise;
  assert.equal(signedIn, false);
  disk.resolve();
  await signOut;
});

test("a late token refresh cannot undo a sign-out", async () => {
  const auth = loadAuth();
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  global.fetch = (url) => {
    if (url.endsWith("/revoke")) return Promise.resolve(new Response());
    started.resolve();
    return reply.promise;
  };
  const token = auth.getAccessToken();
  await started.promise;
  await auth.signOut();
  reply.resolve(Response.json({ access_token: "new-access", refresh_token: "new-refresh" }));
  assert.equal(await token, "");
  assert.equal((await auth.status()).signedIn, false);
});

test("a refresh that works returns the new token", async () => {
  const auth = loadAuth();
  global.fetch = async () =>
    new Response(
      JSON.stringify({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
      }),
      { status: 200 }
    );

  assert.equal(await auth.getAccessToken(), "new-access");
  assert.equal((await auth.status()).expired, false);
});

for (const code of [
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]) {
  test(`refresh ends the login for ${code}`, async () => {
    const auth = loadAuth();
    global.fetch = async () => Response.json({ error: code }, { status: 401 });
    await auth.getAccessToken();
    assert.equal((await auth.status()).expired, true);
  });
}

for (const status of [400, 401]) {
  test(`an unrelated ${status} keeps the login for the next renewal`, async () => {
    const auth = loadAuth();
    global.fetch = async () => Response.json({ error: "invalid_client" }, { status });
    assert.equal(await auth.getAccessToken(), "");
    assert.equal((await auth.status()).signedIn, true);
    global.fetch = async () => Response.json({ access_token: "next", refresh_token: "rotated" });
    assert.equal(await auth.getAccessToken(), "next");
  });
}

test("a server error or incomplete reply cannot end a login", async () => {
  const auth = loadAuth();
  global.fetch = async () => Response.json({ error: "invalid_grant" }, { status: 503 });
  await auth.getAccessToken();
  assert.equal((await auth.status()).signedIn, true);
  global.fetch = async () => Response.json({ access_token: "next" });
  await auth.getAccessToken();
  assert.equal((await auth.status()).signedIn, true);
});

test("a failed replacement keeps the old file intact", async (t) => {
  const auth = loadAuth();
  const before = fs.readFileSync(loginFile);
  global.fetch = async () => Response.json({ access_token: "next", refresh_token: "rotated" });
  t.mock.method(fs.promises, "rename", async () => {
    throw new Error("rename failed");
  });
  await auth.getAccessToken();
  assert.deepEqual(fs.readFileSync(loginFile), before);
  assert.deepEqual(fs.readdirSync(path.dirname(loginFile)), [path.basename(loginFile)]);
});

test("an unreadable login gives no token, warns once and retries without writing", async () => {
  const warnings = [];
  const auth = loadAuth({ warn: (...args) => warnings.push(args) });
  const before = fs.readFileSync(loginFile);
  fs.writeFileSync(loginFile, "broken");
  assert.deepEqual(await Promise.all([auth.getAccessToken(), auth.getAccessToken()]), ["", ""]);
  const unread = await auth.status();
  assert.equal(unread.signedIn, false);
  assert.equal(unread.unknown, true, "it may be a healthy sign-in");
  assert.equal(await auth.getAccessToken(), "");
  assert.deepEqual(await auth.signOut(), { signedIn: false });
  assert.deepEqual(warnings, [["Could not read the ChatGPT sign-in", {}, "chatgpt"]]);
  assert.equal(fs.readFileSync(loginFile, "utf8"), "broken");
  fs.writeFileSync(loginFile, before);
  const read = await auth.status();
  assert.equal(read.signedIn, true);
  assert.equal(read.unknown, undefined);
});

test("one refusal logs only the saved times and safe error fields", async () => {
  const warnings = [];
  const auth = loadAuth({ warn: (...args) => warnings.push(args) });
  const original = JSON.parse(fs.readFileSync(loginFile));
  fs.writeFileSync(loginFile, JSON.stringify({ ...original, signedInAt: 123 }));
  const now = Date.now();
  global.fetch = async () =>
    Response.json({
      access_token: "next",
      refresh_token: "rotated",
      expires_in: 30,
      earliest_refresh_at: 1700000000,
    });
  await auth.getAccessToken();
  const saved = JSON.parse(fs.readFileSync(loginFile));
  assert.ok(saved.refreshedAt >= now && saved.refreshedAt <= Date.now());
  assert.ok(saved.expires >= now + 30_000);
  global.fetch = async () =>
    Response.json(
      {
        error: "invalid_grant",
        error_reason: "refresh_token_reused",
        error_description: "me@example.com https://example.com/secret",
      },
      { status: 400, headers: { "x-request-id": "req_123" } }
    );
  await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()]);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], [
    "ChatGPT token refresh failed",
    {
      signedInAt: 123,
      refreshedAt: saved.refreshedAt,
      expires: saved.expires,
      earliest_refresh_at: 1700000000000,
      status: 400,
      code: "invalid_grant",
      reason: "refresh_token_reused",
      requestId: "req_123",
    },
    "chatgpt",
  ]);
});

test("the refresh warning leaves out unsafe fields", async () => {
  const warnings = [];
  const auth = loadAuth({ warn: (...args) => warnings.push(args) });
  global.fetch = async () =>
    Response.json(
      {
        error: "me@example.com",
        error_reason: "old_refresh",
        error_description: "https://example.com",
      },
      { status: 400, headers: { "x-request-id": "old-refresh" } }
    );
  await auth.getAccessToken();
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(JSON.stringify(warnings), /example|old[-_]refresh/);
});

async function mockSignInReply(getNonce) {
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  global.fetch = async (url) => {
    if (url.endsWith("/jwks.json")) return Response.json({ keys: [await exportJWK(publicKey)] });
    const id = await new SignJWT({ nonce: getNonce(), email: "me@example.com" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer("https://auth.openai.com")
      .setAudience("client")
      .setSubject("test")
      .setExpirationTime("1h")
      .sign(privateKey);
    return Response.json({
      scope: "chatgpt.tokens.use.direct",
      id_token: id,
      access_token: "next",
      refresh_token: "rotated",
    });
  };
}

test("a completed sign-in replaces a damaged login", async (t) => {
  // Let the OS choose a free port instead of using the app's registration port.
  const listen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (_port, host, ready) {
    return listen.call(this, 0, host, ready);
  });
  const delayedRead = Promise.withResolvers();
  let pendingStatus;
  let params;
  const auth = loadAuth({
    shell: {
      async openExternal(url) {
        assert.equal(fs.readFileSync(loginFile, "utf8"), "broken");
        // A status check starts while the browser is open and finishes after sign-in.
        t.mock.method(fs.promises, "readFile", () => delayedRead.promise);
        pendingStatus = auth.status();
        params = new URL(url).searchParams;
        const redirect = new URL(params.get("redirect_uri"));
        redirect.searchParams.set("code", "test-code");
        redirect.searchParams.set("state", params.get("state"));
        redirect.searchParams.set("client_id", "client");
        http.get(redirect, (response) => response.resume());
      },
    },
  });
  fs.writeFileSync(loginFile, "broken");
  await mockSignInReply(() => params.get("nonce"));
  assert.equal((await auth.signIn()).signedIn, true);
  delayedRead.resolve(Buffer.from("{}"));
  assert.equal((await pendingStatus).signedIn, true);
  assert.equal(params.get("client_id"), "dynamic_agent_client");
  assert.equal(params.has("login_hint"), false);
  const saved = JSON.parse(fs.readFileSync(loginFile));
  assert.equal(saved.clientID, "client");
  assert.equal(saved.refresh, "rotated");
  assert.equal(await auth.getAccessToken(), "next");
});

test("the browser can reopen the same reconnect with the saved client, host and email", async () => {
  let params;
  let opened = 0;
  const firstOpen = Promise.withResolvers();
  const auth = loadAuth({
    shell: {
      async openExternal(url) {
        opened++;
        params = new URL(url).searchParams;
        if (opened === 1) {
          firstOpen.resolve();
          return;
        }
        const redirect = new URL(params.get("redirect_uri"));
        redirect.searchParams.set("code", "test-code");
        redirect.searchParams.set("state", params.get("state"));
        http.get(redirect, (response) => response.resume());
      },
    },
  });
  global.fetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  await auth.getAccessToken();
  await mockSignInReply(() => params.get("nonce"));
  const start = Date.now();
  const first = auth.signIn();
  const simultaneous = auth.signIn();
  await firstOpen.promise;
  assert.equal(opened, 1);
  const state = params.get("state");
  const retry = auth.signIn();
  assert.equal(opened, 2);
  assert.equal(params.get("state"), state);
  await Promise.all([first, simultaneous, retry]);
  assert.equal(params.get("client_id"), "client");
  assert.equal(params.get("ext_agent_host_id"), "host");
  assert.equal(params.get("login_hint"), "me@example.com");
  const saved = JSON.parse(fs.readFileSync(loginFile));
  assert.ok(saved.signedInAt >= start && saved.signedInAt <= Date.now());
  assert.equal(saved.refreshedAt, undefined);
  await auth.signOut();
  assert.equal((await auth.status()).signedOut, true);
  await auth.signIn();
  assert.equal((await auth.status()).signedOut, false, "a new sign-in ends the choice");
});

test("sign-out revokes once with a five-second limit even if OpenAI fails", async (t) => {
  const warnings = [];
  const auth = loadAuth({ warn: (...args) => warnings.push(args) });
  const timeout = t.mock.method(AbortSignal, "timeout");
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(null, { status: 503 });
  };
  await auth.signOut();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://auth.openai.com/api/accounts/oauth/revoke");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(timeout.mock.calls[0].arguments[0], 5000);
  assert.equal(calls[0].options.signal, timeout.mock.calls[0].result);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].options.body)), {
    client_id: "client",
    token: "old-refresh",
    token_type_hint: "refresh_token",
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(loginFile)), {
    clientID: "client",
    hostID: "host",
    signedOut: true,
  });
  assert.deepEqual(await auth.status(), {
    signedIn: false,
    email: "",
    expired: false,
    signedOut: true,
  });
});

for (const code of ["EPERM", "EACCES", "EBUSY"]) {
  test(`a brief ${code} on rename still saves the renewed login`, async (t) => {
    const warnings = [];
    const auth = loadAuth({ warn: (...args) => warnings.push(args) });
    global.fetch = async () => Response.json({ access_token: "next", refresh_token: "rotated" });
    const rename = fs.promises.rename;
    let attempts = 0;
    t.mock.method(fs.promises, "rename", async (...args) => {
      if (++attempts === 1) throw Object.assign(new Error("locked"), { code });
      return rename(...args);
    });
    await auth.getAccessToken();
    assert.equal(JSON.parse(fs.readFileSync(loginFile)).refresh, "rotated");
    assert.equal(attempts, 2);
    assert.deepEqual(warnings, []);
  });
}

for (const code of ["EBUSY", "ENOSPC"]) {
  test(`a lasting ${code} on rename keeps the new token and logs only the save failure`, async (t) => {
    const warnings = [];
    const auth = loadAuth({ warn: (...args) => warnings.push(args) });
    global.fetch = async () => Response.json({ access_token: "next", refresh_token: "rotated" });
    const rename = t.mock.method(fs.promises, "rename", async () => {
      throw Object.assign(new Error("private file path"), { code });
    });
    assert.deepEqual(await Promise.all([auth.getAccessToken(), auth.getAccessToken()]), [
      "next",
      "next",
    ]);
    assert.deepEqual(warnings, [["Could not save the ChatGPT sign-in", { code }, "chatgpt"]]);
    assert.equal(rename.mock.callCount(), code === "EBUSY" ? 5 : 1);
    assert.equal(await auth.getAccessToken(), "next");
  });
}
