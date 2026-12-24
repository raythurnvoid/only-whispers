// Compared 2026-12-23 with anomalyco/opencode at a258b4aceb3fbf8db1320445545d0a7ebd911a4b.
// packages/core/src/{plugin/provider/chatgpt,credential,integration}.ts
// https://developers.openai.com/siwc/token-sharing-open-source
const crypto = require("crypto");
const fs = require("fs/promises");
const http = require("http");
const path = require("path");
const { setTimeout: delay } = require("timers/promises");
const { app, shell } = require("electron");
const debugLogger = require("./debugLogger");
const secretCrypto = require("./secretCrypto");

const ISSUER = "https://auth.openai.com";
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const RESOURCE = "https://api.openai.com/v1";
const SHARING_SCOPE = "chatgpt.tokens.use.direct";
// First sign-in registers a client owned by this user; OpenAI returns its ID on the callback.
const REGISTRATION_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME = "only-whispers";
// OpenAI's docs ask for this port on the first (registration) sign-in.
const REGISTRATION_PORT = 1455;
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const SIGN_IN_REQUIRED = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);
// Never log arbitrary server text, even when it looks like a code.
const LOGGED_ERRORS = new Set([
  ...SIGN_IN_REQUIRED,
  "invalid_request",
  "invalid_client",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);

// Undefined until read, null if absent. Times in the saved login are Unix milliseconds.
let saved;
let signingIn = null;
let pendingURL = null;
let refreshing = null;
let writing = Promise.resolve();
const statusListeners = new Set();

// Called with the new status after a sign-in, a sign-out, or a sign-in OpenAI ended.
function onStatusChange(listener) {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

async function notifyStatus() {
  const current = await status();
  for (const listener of statusListeners) listener(current);
}

function authFile() {
  return path.join(app.getPath("userData"), "secure-keys", "CHATGPT_AUTH.enc");
}

let loading = null;
let warnedAboutRead = false;

async function load() {
  if (saved !== undefined) return saved;
  // One read for all callers. Parallel first reads would each get their own copy,
  // and two refreshes could then send the same one-use refresh token.
  loading ??= fs
    .readFile(authFile())
    .catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    })
    .then((data) => {
      // A new sign-in may have finished while we retried a failed read.
      if (saved !== undefined) return saved;
      saved = data === null ? null : JSON.parse(secretCrypto.decrypt(data).value);
      return saved;
    })
    .catch(() => {
      // Retry on the next call. Only a completed sign-in can replace a damaged file.
      loading = null;
      if (!warnedAboutRead) {
        debugLogger.warn("Could not read the ChatGPT sign-in", {}, "chatgpt");
        warnedAboutRead = true;
      }
      return saved ?? null;
    });
  return loading;
}

async function save(value) {
  saved = value;
  // Finish writes in order so an older renewal cannot replace a sign-out.
  const write = writing.then(async () => {
    const file = authFile();
    const tmp = file + ".tmp";
    await fs.mkdir(path.dirname(file), { recursive: true });
    try {
      await fs.writeFile(tmp, secretCrypto.encrypt(JSON.stringify(value)), { mode: 0o600 });
      // On Windows a scanner can briefly hold the file open.
      for (let retry = 0; ; retry++) {
        try {
          await fs.rename(tmp, file);
          break;
        } catch (error) {
          if (retry >= 4 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
          await delay(250);
        }
      }
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  });
  writing = write.catch(() => {});
  // Block queued socket sends before waiting for the sign-out to reach disk.
  if (!value.refresh) await notifyStatus();
  await write;
}

async function status() {
  const current = await load();
  return {
    signedIn: !!current?.refresh,
    email: current?.email || "",
    expired: !!current?.expired,
    // By the user.
    signedOut: !!current?.signedOut,
    // The file can't be read right now, so this may be a healthy sign-in.
    ...(saved === undefined && { unknown: true }),
  };
}

async function signOut() {
  const current = await load();
  // Keep the registered client and host IDs so the next sign-in reuses them.
  if (current) {
    await save({ clientID: current.clientID, hostID: current.hostID, signedOut: true });
  }
  if (current?.refresh) {
    try {
      const response = await fetch(`${ISSUER}/api/accounts/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: current.clientID,
          token: current.refresh,
          token_type_hint: "refresh_token",
        }).toString(),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error();
    } catch {
      debugLogger.warn("Could not confirm ChatGPT sign-out at OpenAI", {}, "chatgpt");
    }
  }
  return { signedIn: false };
}

async function signIn() {
  // The notice and Settings can both start the same sign-in.
  if (signingIn) {
    // The user may have closed the browser without finishing.
    const pending = signingIn;
    if (pendingURL) await shell.openExternal(pendingURL);
    return pending;
  }
  signingIn = startSignIn().finally(() => {
    pendingURL = null;
    signingIn = null;
  });
  return signingIn;
}

async function startSignIn() {
  const current = (await load()) || {};
  const hostID = current.hostID || `urn:uuid:${crypto.randomUUID()}`;
  const savedID = current.clientID;
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(32).toString("base64url");
  const nonce = crypto.randomBytes(32).toString("base64url");

  const server = http.createServer();
  const port = await listen(server, savedID ? 0 : REGISTRATION_PORT);
  const redirect = `http://127.0.0.1:${port}/auth/callback`;
  try {
    const callback = waitForCallback(server, state);
    pendingURL = authorizeURL({
      redirect,
      challenge,
      state,
      nonce,
      savedID,
      hostID,
      email: current.email,
    });
    await shell.openExternal(pendingURL);
    const { code, clientID: returnedID, response } = await callback;
    pendingURL = null;
    try {
      if (savedID && returnedID && returnedID !== savedID) {
        throw new Error("ChatGPT returned a different client than this connection. Sign in again.");
      }
      const clientID = savedID || returnedID;
      if (!clientID) throw new Error("ChatGPT sign-in did not return a client ID. Sign in again.");
      const tokens = await tokenRequest({
        grant_type: "authorization_code",
        client_id: clientID,
        code,
        code_verifier: verifier,
        redirect_uri: redirect,
        resource: RESOURCE,
      });
      if (!tokens.scope?.split(" ").includes(SHARING_SCOPE)) {
        throw new Error(
          "ChatGPT sign-in finished without plan sharing. Sign in again and allow it."
        );
      }
      if (!tokens.id_token) throw new Error("ChatGPT sign-in did not return an ID token.");
      const claims = await verifyIDToken(tokens.id_token, clientID, nonce);
      await save({
        ...credential(tokens),
        clientID,
        hostID,
        email: claims.email || "",
        signedInAt: Date.now(),
      });
      response
        .writeHead(200, { "Content-Type": "text/html" })
        .end(page("You are signed in. You can close this tab."));
      debugLogger.info("ChatGPT sign-in done", { clientID }, "chatgpt");
      await notifyStatus();
      return status();
    } catch (error) {
      response.writeHead(400, { "Content-Type": "text/html" }).end(page(error.message));
      throw error;
    }
  } finally {
    server.close();
  }
}

// Returns a valid access token, refreshing it when it expires within a minute, or "" when signed out.
async function getAccessToken() {
  const current = await load();
  if (!current?.refresh) return "";
  if (current.expires > Date.now() + 60_000) return current.access;
  // One refresh at a time: the refresh token rotates, so a second refresh would use a spent token.
  refreshing ??= refresh(current).finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function refresh(current) {
  try {
    const tokens = await tokenRequest({
      grant_type: "refresh_token",
      client_id: current.clientID,
      refresh_token: current.refresh,
      resource: RESOURCE,
    });
    // A late refresh must not undo a sign-out.
    if (saved === current) {
      // OpenAI already rotated the login. Keep using it even if the disk write fails.
      await save({ ...current, ...credential(tokens), refreshedAt: Date.now() }).catch((error) => {
        debugLogger.warn("Could not save the ChatGPT sign-in", { code: error.code }, "chatgpt");
      });
    }
    return saved.access || "";
  } catch (error) {
    debugLogger.warn(
      "ChatGPT token refresh failed",
      {
        signedInAt: current.signedInAt,
        refreshedAt: current.refreshedAt,
        expires: current.expires,
        earliest_refresh_at: error.earliestRefreshAt ?? current.earliestRefreshAt,
        status: error.status,
        code: error.oauthCode,
        reason: error.oauthReason,
        requestId: error.requestId,
      },
      "chatgpt"
    );
    if (
      saved === current &&
      (error.status === 400 || error.status === 401) &&
      SIGN_IN_REQUIRED.has(error.oauthCode)
    ) {
      await save({
        clientID: current.clientID,
        hostID: current.hostID,
        email: current.email,
        expired: true,
      });
    }
    return "";
  }
}

function credential(tokens) {
  if (!tokens.access_token || !tokens.refresh_token) {
    throw new Error("ChatGPT did not return a complete login.");
  }
  return {
    access: tokens.access_token,
    refresh: tokens.refresh_token,
    expires: Date.now() + (tokens.expires_in ?? 3600) * 1000,
    earliestRefreshAt: refreshTime(tokens.earliest_refresh_at),
  };
}

// Keep only a time, never arbitrary response text.
function refreshTime(value) {
  if (typeof value === "number") return value * 1000;
  if (typeof value === "string") return Date.parse(value) || undefined;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(server.address().port);
    });
  });
}

function waitForCallback(server, state) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("ChatGPT sign-in timed out.")),
      SIGN_IN_TIMEOUT_MS
    );
    server.on("request", (request, response) => {
      const url = new URL(request.url || "/", "http://127.0.0.1");
      if (url.pathname !== "/auth/callback") {
        response.writeHead(404).end("Not found");
        return;
      }
      clearTimeout(timer);
      const error = url.searchParams.get("error_description") || url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const message =
        error ||
        (!code
          ? "Missing authorization code"
          : url.searchParams.get("state") !== state
            ? "Invalid OAuth state"
            : "");
      if (message) {
        response.writeHead(400, { "Content-Type": "text/html" }).end(page(message));
        reject(new Error(message));
        return;
      }
      resolve({ code, clientID: url.searchParams.get("client_id") || undefined, response });
    });
  });
}

async function tokenRequest(body) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const code = typeof body?.error === "string" ? body.error : (body?.error?.code ?? body?.code);
    const error = new Error(`ChatGPT token request failed: ${response.status}`);
    error.status = response.status;
    if (LOGGED_ERRORS.has(code)) error.oauthCode = code;
    if (LOGGED_ERRORS.has(body?.error_reason)) error.oauthReason = body.error_reason;
    error.earliestRefreshAt = refreshTime(body?.earliest_refresh_at);
    const id = response.headers.get("x-request-id");
    if (id && /^(?:req[_-][a-zA-Z0-9_-]{1,120}|[a-fA-F0-9-]{16,64})$/.test(id)) {
      error.requestId = id;
    }
    throw error;
  }
  return response.json();
}

async function verifyIDToken(token, clientID, nonce) {
  const { createRemoteJWKSet, jwtVerify } = await import("jose");
  const { payload } = await jwtVerify(
    token,
    createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks.json`)),
    {
      issuer: ISSUER,
      audience: clientID,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "nonce", "sub"],
    }
  );
  if (payload.nonce !== nonce)
    throw new Error("ID token nonce does not match this sign-in attempt");
  return payload;
}

function authorizeURL({ redirect, challenge, state, nonce, savedID, hostID, email }) {
  const params = new URLSearchParams({
    client_id: savedID || REGISTRATION_CLIENT_ID,
    ...(savedID ? {} : { agent_name_hint: AGENT_NAME }),
    ...(savedID && email ? { login_hint: email } : {}),
    ext_agent_host_id: hostID,
    response_type: "code",
    redirect_uri: redirect,
    scope: `openid profile email offline_access resource.invoke ${SHARING_SCOPE}`,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  return `${ISSUER}/api/accounts/authorize?${params}`;
}

function page(message) {
  const text = String(message).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><title>only-whispers</title><p style="font-family:sans-serif">${text}</p>`;
}

module.exports = { signIn, signOut, status, getAccessToken, onStatusChange };
