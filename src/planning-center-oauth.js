import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const API_ORIGIN = "https://api.planningcenteronline.com";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const COOKIE_NAME = "foh_local_session";

function randomToken() {
  return randomBytes(32).toString("base64url");
}

function equalTokens(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function oauthError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export class PlanningCenterOAuth {
  constructor({ clientId, redirectUri, fetchImpl = fetch, now = Date.now }) {
    if (!clientId || !redirectUri) throw new Error("OAuth client ID and redirect URI are required.");
    this.clientId = clientId;
    this.redirectUri = redirectUri;
    this.fetch = fetchImpl;
    this.now = now;
    this.sessions = new Map();
  }

  sessionFor(request, response) {
    const cookie = (request.headers.cookie || "").split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${COOKIE_NAME}=`));
    const id = cookie?.slice(COOKIE_NAME.length + 1);
    const now = this.now();
    for (const [key, value] of this.sessions) {
      if (value.expiresAt <= now) this.sessions.delete(key);
    }
    let session = id && this.sessions.get(id);
    if (!session) {
      const newId = randomToken();
      session = { expiresAt: now + SESSION_TTL_MS, pending: null, connection: null, version: 0 };
      this.sessions.set(newId, session);
      response.setHeader("Set-Cookie", `${COOKIE_NAME}=${newId}; HttpOnly; SameSite=Lax; Path=/`);
    }
    session.expiresAt = now + SESSION_TTL_MS;
    return session;
  }

  begin(session) {
    const verifier = randomToken();
    const state = randomToken();
    session.version++;
    session.pending = { verifier, state, expiresAt: this.now() + PENDING_TTL_MS };
    const url = new URL("/oauth/authorize", API_ORIGIN);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: "code",
      scope: "openid services",
      prompt: "select_account",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256"
    }).toString();
    return url.toString();
  }

  async tokenRequest(params) {
    const response = await this.fetch(`${API_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.clientId, ...params })
    });
    const body = await response.json();
    if (!response.ok) throw oauthError("Planning Center authorization failed. Please reconnect.", 502);
    if (typeof body.access_token !== "string" || !body.access_token ||
        typeof body.refresh_token !== "string" || !body.refresh_token ||
        !Number.isFinite(Number(body.expires_in)) || Number(body.expires_in) <= 0) {
      throw oauthError("Planning Center returned an invalid token response.", 502);
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: this.now() + Number(body.expires_in) * 1000
    };
  }

  async complete(session, params) {
    const pending = session.pending;
    const version = session.version;
    session.pending = null;
    if (!pending || pending.expiresAt <= this.now() || !equalTokens(pending.state, params.get("state"))) {
      throw oauthError("This sign-in attempt expired or could not be verified. Please try again.");
    }
    if (params.get("error")) throw oauthError("Planning Center sign-in was not completed.");
    const code = params.get("code");
    if (!code) throw oauthError("Planning Center did not return an authorization code.");
    const token = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: pending.verifier,
      redirect_uri: this.redirectUri
    });
    const response = await this.fetch(`${API_ORIGIN}/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${token.accessToken}` }
    });
    if (!response.ok) throw oauthError("Could not identify your Planning Center organization.", 502);
    const identity = await response.json();
    const organizationId = String(identity.organization_id ?? "");
    if (!/^\d+$/.test(organizationId)) {
      throw oauthError("Planning Center did not return a valid organization ID.", 502);
    }
    if (session.version !== version) {
      throw oauthError("The sign-in attempt was superseded. Please try again.", 409);
    }
    session.connection = {
      ...token,
      organizationId,
      organizationName: String(identity.organization_name || ""),
      refreshPromise: null
    };
  }

  async accessToken(session) {
    const connection = session.connection;
    if (!connection) throw oauthError("Connect your Planning Center account first.", 401);
    if (connection.expiresAt > this.now() + 60_000) return connection.accessToken;
    if (!connection.refreshPromise) {
      connection.refreshPromise = this.tokenRequest({
        grant_type: "refresh_token",
        refresh_token: connection.refreshToken
      }).then((tokens) => Object.assign(connection, tokens))
        .finally(() => { connection.refreshPromise = null; });
    }
    try {
      await connection.refreshPromise;
    } catch (error) {
      if (session.connection === connection) session.connection = null;
      throw error;
    }
    if (session.connection !== connection) {
      throw oauthError("The connected church changed. Reload this page before continuing.", 409);
    }
    return connection.accessToken;
  }

  async disconnect(session) {
    const connection = session.connection;
    session.version++;
    session.pending = null;
    if (!connection) return;
    if (connection.refreshPromise) await connection.refreshPromise;
    const response = await this.fetch(`${API_ORIGIN}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.clientId,
        token: connection.refreshToken,
        token_type_hint: "refresh_token"
      })
    });
    if (!response.ok) throw oauthError("Could not disconnect from Planning Center. Please try again.", 502);
    if (session.connection === connection) session.connection = null;
  }
}
