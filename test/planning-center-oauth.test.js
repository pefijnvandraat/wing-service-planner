import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { get } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { PlanningCenterOAuth } from "../src/planning-center-oauth.js";

function session(oauth, cookie = "") {
  const headers = {};
  const result = oauth.sessionFor({ headers: { cookie } }, {
    setHeader(name, value) { headers[name] = value; }
  });
  return { value: result, cookie: headers["Set-Cookie"]?.split(";")[0] || cookie };
}

function fakePlanningCenter() {
  const requests = [];
  let tokenNumber = 0;
  return {
    requests,
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      if (url.endsWith("/oauth/token")) {
        tokenNumber++;
        return Response.json({
          access_token: `access-${tokenNumber}`,
          refresh_token: `refresh-${tokenNumber}`,
          expires_in: 3600
        });
      }
      if (url.endsWith("/oauth/userinfo")) {
        return Response.json({ organization_id: 12345, organization_name: "Example Church" });
      }
      if (url.endsWith("/oauth/revoke")) return new Response("", { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    }
  };
}

test("OAuth verifies state, uses PKCE and keeps each browser connection separate", async () => {
  const provider = fakePlanningCenter();
  const oauth = new PlanningCenterOAuth({
    clientId: "public-client", redirectUri: "http://127.0.0.1:4173/oauth/callback",
    fetchImpl: provider.fetch
  });
  const first = session(oauth);
  const second = session(oauth);
  assert.notEqual(first.cookie, second.cookie);
  const url = new URL(oauth.begin(first.value));
  assert.equal(url.searchParams.get("scope"), "openid services");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(
    url.searchParams.get("code_challenge"),
    createHash("sha256").update(first.value.pending.verifier).digest("base64url")
  );
  await assert.rejects(
    oauth.complete(second.value, new URLSearchParams({ state: url.searchParams.get("state"), code: "code" })),
    /could not be verified/
  );
  assert.equal(provider.requests.length, 0);
  await oauth.complete(first.value, new URLSearchParams({ state: url.searchParams.get("state"), code: "code" }));
  assert.equal(first.value.connection.organizationId, "12345");
  assert.equal(first.value.connection.organizationName, "Example Church");
  assert.equal(await oauth.accessToken(first.value), "access-1");
  await assert.rejects(oauth.accessToken(second.value), /Connect your Planning Center/);
  const tokenBody = provider.requests[0].options.body;
  assert.equal(tokenBody.get("client_secret"), null);
  assert.equal(tokenBody.get("code_verifier").length >= 43, true);
  assert.equal(session(oauth, first.cookie).value, first.value);
});

test("expired or replayed authorization attempts are rejected", async () => {
  let time = 0;
  const provider = fakePlanningCenter();
  const oauth = new PlanningCenterOAuth({
    clientId: "client", redirectUri: "http://127.0.0.1:4173/oauth/callback",
    fetchImpl: provider.fetch, now: () => time
  });
  const current = session(oauth).value;
  const url = new URL(oauth.begin(current));
  time += 11 * 60 * 1000;
  const params = new URLSearchParams({ state: url.searchParams.get("state"), code: "code" });
  await assert.rejects(oauth.complete(current, params), /expired or could not be verified/);
  await assert.rejects(oauth.complete(current, params), /expired or could not be verified/);
  assert.equal(provider.requests.length, 0);
});

test("refresh is shared by concurrent requests and disconnect revokes the latest token", async () => {
  let time = 0;
  const provider = fakePlanningCenter();
  const oauth = new PlanningCenterOAuth({
    clientId: "client", redirectUri: "http://127.0.0.1:4173/oauth/callback",
    fetchImpl: provider.fetch, now: () => time
  });
  const current = session(oauth).value;
  const url = new URL(oauth.begin(current));
  await oauth.complete(current, new URLSearchParams({ state: url.searchParams.get("state"), code: "code" }));
  time += 3600 * 1000;
  assert.deepEqual(await Promise.all([oauth.accessToken(current), oauth.accessToken(current)]), ["access-2", "access-2"]);
  assert.equal(provider.requests.filter((entry) => entry.url.endsWith("/oauth/token")).length, 2);
  await oauth.disconnect(current);
  const revocation = provider.requests.at(-1);
  assert.equal(revocation.options.body.get("token"), "refresh-2");
  await assert.rejects(oauth.accessToken(current), /Connect your Planning Center/);
});

test("local server separates churches and rejects stale cues after switching accounts", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "foh-local-oauth-"));
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const child = spawn(process.execPath, ["--import", "./test/mock-planning-center.js", "src/server.js"], {
      cwd: process.cwd(),
      env: {
        ...process.env, PORT: String(port), FOH_LOCAL_OAUTH: "true",
        FOH_SERVICE_PLANNER_ENV_FILE: "does-not-exist", FOH_AUTH_ENFORCE: "false",
        FOH_RUNS_DIR: dir, PLANNING_CENTER_OAUTH_CLIENT_ID: "public-client", WEBSITE_SITE_NAME: ""
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    t.after(async () => {
      child.kill();
      if (child.exitCode === null) await once(child, "exit");
      rmSync(dir, { recursive: true, force: true });
    });
    await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(([code]) => { throw new Error(`Server exited: ${code}`); }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Server did not start")), 5000))
    ]);
    const base = `http://127.0.0.1:${port}`;
    let response = await fetch(`${base}/api/status`);
    const cookie = response.headers.get("set-cookie").split(";")[0];
    const headers = { Cookie: cookie, Origin: base, "Content-Type": "application/json" };
    const connect = async (code) => {
      const start = await fetch(`${base}/api/planning-center/connect`, { method: "POST", headers, body: "{}" });
      const { authorizationUrl } = await start.json();
      const state = new URL(authorizationUrl).searchParams.get("state");
      const callback = await fetch(`${base}/oauth/callback?state=${encodeURIComponent(state)}&code=${code}`, {
        headers: { Cookie: cookie }, redirect: "manual"
      });
      assert.equal(callback.status, 303);
      assert.equal(callback.headers.get("location"), "/?planning_center=connected");
    };
    await connect("church-one");
    const plan = { organizationId: "1", planId: "10", plan: { title: "Church 1 plan" }, team: [], cues: [] };
    response = await fetch(`${base}/api/save-run`, { method: "POST", headers, body: JSON.stringify({ plan }) });
    assert.equal(response.status, 200);
    let runs = await (await fetch(`${base}/api/runs`, { headers })).json();
    assert.equal(runs.runs.length, 1);
    const runName = runs.runs[0].name;
    await connect("church-two");
    runs = await (await fetch(`${base}/api/runs`, { headers })).json();
    assert.deepEqual(runs.runs, []);
    assert.equal((await fetch(`${base}/api/run?name=${encodeURIComponent(runName)}`, { headers })).status, 404);
    assert.equal((await fetch(`${base}/api/save-run`, {
      method: "POST", headers, body: JSON.stringify({ plan })
    })).status, 409);
    assert.equal((await fetch(`${base}/api/wing/send`, {
      method: "POST", headers, body: JSON.stringify({ plan, wingHost: "127.0.0.1" })
    })).status, 409);
    assert.equal((await fetch(`${base}/api/wing/pull`, {
      method: "POST", headers, body: JSON.stringify({ organizationId: "1", wingHost: "127.0.0.1" })
    })).status, 409);
    response = await fetch(`${base}/api/wing/send`, {
      method: "POST", headers,
      body: JSON.stringify({
        plan: { ...plan, organizationId: "2", cues: [{ title: "FX", wingCommands: [{ address: "/fx/1/decay", args: [1] }] }] },
        wingHost: "127.0.0.1"
      })
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /FX recall is not available/);
    assert.equal((await fetch(`${base}/api/save-run`, {
      method: "POST", headers,
      body: JSON.stringify({ plan: { ...plan, organizationId: "2" }, basename: "../outside" })
    })).status, 400);
});

test("local server is loopback-only and rejects cross-origin writes and DNS rebinding", async (t) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(port), FOH_LOCAL_OAUTH: "true",
      FOH_SERVICE_PLANNER_ENV_FILE: "does-not-exist", FOH_AUTH_ENFORCE: "false",
      PLANNING_CENTER_OAUTH_CLIENT_ID: "", WEBSITE_SITE_NAME: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  t.after(() => child.kill());
  const output = await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(([code]) => { throw new Error(`Server exited: ${code}`); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Server did not start")), 5000))
  ]);
  assert.match(String(output[0]), /FOH Service Planner/);
  const base = `http://127.0.0.1:${port}`;
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.planningCenterOAuth, true);
  assert.equal(status.planningCenterConfigured, false);
  assert.equal(status.planningCenterAppConfigured, false);
  const reboundStatus = await new Promise((resolve, reject) => {
    get(`${base}/api/status`, { headers: { host: `attacker.test:${port}` } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(reboundStatus, 403);
  assert.equal((await fetch(`${base}/api/wing/send`, {
    method: "POST", headers: { Origin: "https://attacker.test", "Content-Type": "application/json" }, body: "{}"
  })).status, 403);
  assert.equal((await fetch(`${base}/api/wing/send`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: "{}"
  })).status, 401);
});

test("local personal-token mode rejects cross-origin writes and DNS rebinding", async (t) => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["--import", "./test/mock-planning-center.js", "src/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env, PORT: String(port), FOH_LOCAL_PAT: "true", FOH_LOCAL_OAUTH: "false",
      FOH_SKIP_ENV_FILE: "true", FOH_AUTH_ENFORCE: "false", WEBSITE_SITE_NAME: "",
      PLANNING_CENTER_CLIENT_ID: "test-id", PLANNING_CENTER_SECRET: "test-secret"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => child.kill());
  await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(([code]) => { throw new Error(`Server exited: ${code}`); }),
    new Promise((_, reject) => setTimeout(() => reject(new Error("Server did not start")), 5000))
  ]);
  const base = `http://127.0.0.1:${port}`;
  const status = await (await fetch(`${base}/api/status`)).json();
  assert.equal(status.planningCenterConfigured, true);
  const serviceTypes = await (await fetch(`${base}/api/service-types`)).json();
  assert.equal(serviceTypes.data[0].attributes.name, "Sunday");
  const reboundStatus = await new Promise((resolve, reject) => {
    get(`${base}/api/status`, { headers: { host: `attacker.test:${port}` } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(reboundStatus, 403);
  assert.equal((await fetch(`${base}/api/wing/send`, {
    method: "POST", headers: { Origin: "https://attacker.test", "Content-Type": "application/json" }, body: "{}"
  })).status, 403);
});
