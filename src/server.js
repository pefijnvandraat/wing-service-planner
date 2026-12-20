#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { extname, join, normalize, basename } from "node:path";
import { isIP } from "node:net";
import { loadEnvFile, PROJECT_ROOT, resolveRunsDir } from "./env.js";
import { FohPlanner, renderMarkdown, writePlanOutputs } from "./foh-planner.js";
import { PlanningCenterClient } from "./planning-center-client.js";
import { PlanningCenterOAuth } from "./planning-center-oauth.js";
import { WingClient, getWingClient, toWingSetArgs } from "./wing-client.js";
import { addUser, authorize, listUsers, removeUser, setUserRole } from "./users.js";

loadEnvFile();

const PUBLIC_ROOT = join(PROJECT_ROOT, "public");
const RUNS_ROOT = resolveRunsDir();
const PORT = Number(process.env.PORT || 4173);
const IS_LOCAL = !process.env.WEBSITE_SITE_NAME;
const LOCAL_OAUTH = process.env.FOH_LOCAL_OAUTH?.trim().toLowerCase() === "true";
const LOCAL_PAT = process.env.FOH_LOCAL_PAT?.trim().toLowerCase() === "true";
const LOCAL_SECURE = LOCAL_OAUTH || LOCAL_PAT;
if (LOCAL_SECURE && !IS_LOCAL) {
  throw new Error("Local Planning Center sign-in modes cannot be enabled on App Service.");
}
if (LOCAL_OAUTH && LOCAL_PAT) {
  throw new Error("Choose either local OAuth or local personal-token mode.");
}
const oauth = LOCAL_OAUTH && process.env.PLANNING_CENTER_OAUTH_CLIENT_ID
  ? new PlanningCenterOAuth({
      clientId: process.env.PLANNING_CENTER_OAUTH_CLIENT_ID,
      redirectUri: `http://127.0.0.1:${PORT}/oauth/callback`
    })
  : null;

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8"
};

function jsonResponse(response, statusCode, payload) {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function textResponse(response, statusCode, content, contentType = "text/plain; charset=utf-8") {
  response.writeHead(statusCode, { "Content-Type": contentType });
  response.end(content);
}

async function readJsonBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }

  const body = Buffer.concat(chunks).toString("utf8");
  return body ? JSON.parse(body) : {};
}

async function getPlanningCenterClient(session) {
  if (LOCAL_OAUTH) {
    if (!oauth) throw Object.assign(new Error("Planning Center app registration is not configured."), { statusCode: 503 });
    return new PlanningCenterClient({ accessToken: await oauth.accessToken(session) });
  }
  return new PlanningCenterClient();
}

function runsDirectory(session) {
  if (!LOCAL_OAUTH) return RUNS_ROOT;
  const organizationId = session?.connection?.organizationId;
  if (!organizationId) {
    throw Object.assign(new Error("Connect your Planning Center account first."), { statusCode: 401 });
  }
  return join(RUNS_ROOT, "organizations", organizationId);
}

function validateLocalWingTarget(body) {
  if (!LOCAL_OAUTH) return;
  const host = String(body.wingHost || "").trim();
  const port = Number(body.wingPort || 2223);
  if (isIP(host) !== 4 || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error("Enter this church's WING IPv4 address and a valid port."), { statusCode: 400 });
  }
}

function validateOrganization(session, organizationId) {
  if (!LOCAL_OAUTH) return;
  const current = session?.connection?.organizationId;
  if (!current) throw Object.assign(new Error("Connect your Planning Center account first."), { statusCode: 401 });
  if (String(organizationId || "") !== current) {
    throw Object.assign(new Error("The connected church changed. Reload this page before continuing."), { statusCode: 409 });
  }
}

function plansForUi(plansResponse) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const twoWeeksAgo = new Date(today);
  twoWeeksAgo.setDate(twoWeeksAgo.getDate() - 14);

  const sorted = [...(plansResponse.data || [])].sort((left, right) => {
    return new Date(left.attributes?.sort_date || 0) - new Date(right.attributes?.sort_date || 0);
  });

  const relevant = sorted.filter((plan) => {
    const sortDate = new Date(plan.attributes?.sort_date || 0);
    return sortDate >= twoWeeksAgo;
  });

  return {
    ...plansResponse,
    data: relevant.length ? relevant : sorted
  };
}

function normalizeWingAddress(address) {
  return String(address || "")
    .replace(/^\/(ch|aux|bus)\/(\d+)\/mix\/fader$/, "/$1/$2/fdr")
    .replace(/^\/(ch|aux|bus)\/(\d+)\/mix\/pan$/, "/$1/$2/pan");
}

function commandsForPlan(plan, cueNumber) {
  if (cueNumber) {
    const cue = plan.cues[Number(cueNumber) - 1];
    if (!cue) {
      throw new Error(`Cue ${cueNumber} was not found.`);
    }

    return [{ cue, commands: (cue.wingCommands || []).filter((command) => command.sendEnabled !== false) }];
  }

  return plan.cues
    .map((cue) => ({ cue, commands: (cue.wingCommands || []).filter((command) => command.sendEnabled !== false) }))
    .filter((group) => group.commands.length);
}

// Children every FX slot exposes regardless of the loaded effect. The six fixed
// ones are the slot itself; the "$" prefixed entries are read-only status
// (source, mode, assigned channel/position) and are never settable, so they are
// excluded from capture.
const FX_FIXED_CHILDREN = new Set(["mdl", "fxmix", "$esrc", "$emode", "$a_chn", "$a_pos"]);

function isCapturableFxChild(name) {
  return typeof name === "string" && name.length > 0 && !name.startsWith("$");
}

/**
 * Ask the desk what is actually loaded in an FX slot.
 *
 * Uses only bare GETs. A bare address with no arguments is always a read; the
 * describe verbs ("?", "#", "*") are deliberately avoided because sending a
 * string to a *leaf* is a WRITE on a WING (e.g. "#" to /ch/1/name renames the
 * channel). A bare GET on the container returns its child names, which is all
 * we need and is safe unconditionally.
 */
async function describeFxSlot({ slot, wingHost, wingPort, timeoutMs }) {
  const index = Number(slot);
  if (!Number.isInteger(index) || index < 1 || index > 16) {
    throw Object.assign(new Error("FX slot must be between 1 and 16."), { statusCode: 400 });
  }

  const client = getWingClient({ host: wingHost, port: wingPort, timeoutMs });
  const base = `/fx/${index}`;

  const containerReply = await client.request(base);
  const children = (containerReply.message.args || []).filter(isCapturableFxChild);

  let model = "";
  try {
    const modelReply = await client.request(`${base}/mdl`);
    model = (modelReply.message.args || []).find((value) => typeof value === "string") || "";
  } catch {
    model = "";
  }

  const names = children.filter((name) => name !== "mdl");
  const parameters = [];

  for (const name of names) {
    const address = `${base}/${name}`;
    try {
      const reply = await client.request(address);
      const args = reply.message.args || [];
      // Reply shapes: ,sff (float) / ,sfi (int) / ,s (string or enum).
      // The display string is a label only — "6k0" is really 6039.9 — so the
      // numeric value always comes from the last argument, never the string.
      const display = typeof args[0] === "string" ? args[0] : "";
      const last = args.length ? args[args.length - 1] : null;
      parameters.push({
        name,
        address,
        display,
        value: typeof last === "number" ? last : null,
        isString: args.length === 1 && typeof args[0] === "string",
        args,
        fixed: FX_FIXED_CHILDREN.has(name)
      });
    } catch {
      parameters.push({ name, address, display: "", value: null, args: [], unreadable: true });
    }
  }

  return { slot: index, model, parameters };
}

/**
 * FX parameter addresses are only valid while the same effect is loaded. If the
 * model has changed since capture, the addresses may no longer exist — and a
 * WING silently ignores a set to an address it does not expose, so without this
 * check the send would report success while doing nothing.
 */
async function fxModelMismatches(groups, client) {
  const wanted = new Map();
  for (const group of groups) {
    for (const command of group.commands) {
      const match = /^\/fx\/(\d+)\//.exec(String(command.address || ""));
      if (match && command.fxModel) {
        wanted.set(match[1], command.fxModel);
      }
    }
  }

  const mismatched = new Map();
  for (const [slot, expected] of wanted) {
    try {
      const reply = await client.request(`/fx/${slot}/mdl`);
      const actual = (reply.message.args || []).find((value) => typeof value === "string") || "";
      if (actual && actual.toUpperCase() !== String(expected).toUpperCase()) {
        mismatched.set(slot, { expected, actual });
      }
    } catch {
      // Unreadable slot: let the send proceed rather than blocking on a dropped packet.
    }
  }

  return mismatched;
}

async function sendWingCommands({ plan, cue, wingHost, wingPort }) {
  const groups = commandsForPlan(plan, cue);
  if (LOCAL_SECURE && groups.some((group) => group.commands.some(
    (command) => /^\/fx\/\d+\//i.test(String(command.address || ""))
  ))) {
    throw Object.assign(new Error("FX recall is not available in local sign-in mode until WING integer parameters are verified."), { statusCode: 400 });
  }
  const total = groups.reduce((sum, group) => sum + group.commands.length, 0);
  if (!total) {
    return { sent: 0, messages: ["No WING commands are configured for the selected scope."] };
  }

  const client = getWingClient({ host: wingHost, port: wingPort });
  const messages = [];
  const failures = [];
  let sent = 0;
  let skipped = 0;

  const mismatched = await fxModelMismatches(groups, client);

  for (const group of groups) {
    for (const command of group.commands) {
      const address = normalizeWingAddress(command.address);

      const fxSlot = /^\/fx\/(\d+)\//.exec(address)?.[1];
      const mismatch = fxSlot ? mismatched.get(fxSlot) : null;
      if (mismatch) {
        skipped += 1;
        failures.push(
          `${address} (saved for ${mismatch.expected}, slot now has ${mismatch.actual})`
        );
        messages.push(
          `SKIPPED ${address} for ${group.cue.title}: FX ${fxSlot} was ${mismatch.expected} when saved, now ${mismatch.actual}`
        );
        continue;
      }

      const setArgs = toWingSetArgs({ ...command, address });
      const { confirmed, actual } = await client.sendConfirmed(address, setArgs);
      if (confirmed === false) {
        failures.push(`${address} (desk still reads ${actual})`);
        messages.push(`FAILED to confirm ${address} for ${group.cue.title}`);
      } else {
        sent += 1;
        messages.push(`Sent ${address} for ${group.cue.title}`);
      }
    }
  }

  return { sent, failed: failures.length, skipped, failures, messages };
}

async function pullWingSettings({ settings, wingHost, wingPort, timeoutMs }) {
  if (!Array.isArray(settings) || !settings.length) {
    throw new Error("Provide at least one WING setting address to pull.");
  }

  const client = getWingClient({ host: wingHost, port: wingPort, timeoutMs });
  try {
    return {
      results: await client.pullSettings(settings)
    };
  } catch (error) {
    throw error;
  }
}

async function listRuns(runsRoot) {
  let entries;
  try {
    entries = await readdir(runsRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const runs = [];
  for (const entry of entries) {
    if (!entry.isFile() || extname(entry.name) !== ".json") {
      continue;
    }
    let plan;
    try {
      plan = JSON.parse(await readFile(join(runsRoot, entry.name), "utf8"));
    } catch {
      continue;
    }
    runs.push({
      name: entry.name,
      title: plan?.plan?.title || plan?.plan?.shortDates || plan?.plan?.dates || entry.name.replace(/\.json$/, ""),
      dates: plan?.plan?.dates || plan?.plan?.shortDates || "",
      generatedAt: plan?.generatedAt || null,
      cueCount: Array.isArray(plan?.cues) ? plan.cues.length : 0
    });
  }

  runs.sort((a, b) => String(b.generatedAt || b.name).localeCompare(String(a.generatedAt || a.name)));
  return runs;
}

async function readRun(name, runsRoot) {
  if (!name) {
    return null;
  }

  // Guard against path traversal: only a bare .json filename inside RUNS_ROOT.
  const safeName = basename(name);
  if (safeName !== name || extname(safeName) !== ".json") {
    return null;
  }

  const filePath = normalize(join(runsRoot, safeName));
  if (!filePath.startsWith(runsRoot)) {
    return null;
  }

  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function handleUserApi(request, response, url, access) {
  if (!access.isAdmin) {
    jsonResponse(response, 403, { error: "Administrator access is required." });
    return;
  }

  if (request.method === "GET") {
    jsonResponse(response, 200, { users: listUsers() });
    return;
  }

  if (request.method === "POST") {
    const { email, displayName, role, note } = await readJsonBody(request);
    jsonResponse(response, 201, {
      users: addUser({ email, displayName, role, note }, access.email)
    });
    return;
  }

  if (request.method === "PATCH") {
    const { email, role } = await readJsonBody(request);
    jsonResponse(response, 200, { users: setUserRole(email, role) });
    return;
  }

  if (request.method === "DELETE") {
    const email = url.searchParams.get("email");
    if (access.candidates.includes(String(email ?? "").trim().toLowerCase())) {
      jsonResponse(response, 400, { error: "You cannot remove your own access." });
      return;
    }
    jsonResponse(response, 200, { users: removeUser(email) });
    return;
  }

  jsonResponse(response, 405, { error: "Method not allowed." });
}

async function handleApi(request, response, url, access, session) {
  if (url.pathname === "/api/me" && request.method === "GET") {
    jsonResponse(response, 200, {
      email: access.email,
      displayName: access.displayName,
      isAdmin: access.isAdmin,
      authEnforced: access.enforced
    });
    return;
  }

  if (url.pathname === "/api/users") {
    await handleUserApi(request, response, url, access);
    return;
  }

  if (url.pathname === "/api/status" && request.method === "GET") {
    jsonResponse(response, 200, {
      planningCenterConfigured: LOCAL_OAUTH
        ? Boolean(session?.connection)
        : Boolean(process.env.PLANNING_CENTER_CLIENT_ID && process.env.PLANNING_CENTER_SECRET),
      planningCenterOAuth: LOCAL_OAUTH,
      planningCenterAppConfigured: Boolean(oauth),
      planningCenterOrganization: session?.connection?.organizationName || "",
      planningCenterOrganizationId: session?.connection?.organizationId || "",
      wingConfigured: !LOCAL_OAUTH && Boolean(process.env.WING_IP),
      wingHost: LOCAL_OAUTH ? "" : process.env.WING_IP || "",
      wingPort: process.env.WING_PORT || "2223"
    });
    return;
  }

  if (url.pathname === "/api/planning-center/connect" && request.method === "POST") {
    if (!oauth) throw Object.assign(new Error("Planning Center app registration is not configured."), { statusCode: 503 });
    jsonResponse(response, 200, { authorizationUrl: oauth.begin(session) });
    return;
  }

  if (url.pathname === "/api/planning-center/disconnect" && request.method === "POST") {
    if (!oauth) throw Object.assign(new Error("Planning Center sign-in is not enabled."), { statusCode: 400 });
    await oauth.disconnect(session);
    jsonResponse(response, 200, { disconnected: true });
    return;
  }

  if (url.pathname === "/api/service-types" && request.method === "GET") {
    jsonResponse(response, 200, await (await getPlanningCenterClient(session)).serviceTypes({ perPage: 100 }));
    return;
  }

  if (url.pathname === "/api/plans" && request.method === "GET") {
    const serviceTypeId = url.searchParams.get("serviceTypeId");
    const plans = await (await getPlanningCenterClient(session)).plans(serviceTypeId, { perPage: 100 });
    jsonResponse(response, 200, plansForUi(plans));
    return;
  }

  if (url.pathname === "/api/plan" && request.method === "GET") {
    const serviceTypeId = url.searchParams.get("serviceTypeId");
    const planId = url.searchParams.get("planId");
    const mixNotesPath = LOCAL_OAUTH ? join(runsDirectory(session), "mix-notes.json") : undefined;
    const planner = new FohPlanner({ planningCenterClient: await getPlanningCenterClient(session), mixNotesPath });
    const plan = await planner.buildPlan({ serviceTypeId, planId });
    if (LOCAL_OAUTH) plan.organizationId = session.connection.organizationId;
    jsonResponse(response, 200, plan);
    return;
  }

  if (url.pathname === "/api/render-markdown" && request.method === "POST") {
    const { plan } = await readJsonBody(request);
    jsonResponse(response, 200, { markdown: renderMarkdown(plan) });
    return;
  }

  if (url.pathname === "/api/save-run" && request.method === "POST") {
    const { plan, basename } = await readJsonBody(request);
    validateOrganization(session, plan?.organizationId);
    if (basename && (typeof basename !== "string" || !/^[\w.-]+$/.test(basename) || basename === "." || basename === "..")) {
      throw Object.assign(new Error("Invalid run name."), { statusCode: 400 });
    }
    jsonResponse(response, 200, writePlanOutputs(plan, { basename, outputDir: runsDirectory(session) }));
    return;
  }

  if (url.pathname === "/api/runs" && request.method === "GET") {
    jsonResponse(response, 200, { runs: await listRuns(runsDirectory(session)) });
    return;
  }

  if (url.pathname === "/api/run" && request.method === "GET") {
    const name = url.searchParams.get("name");
    const plan = await readRun(name, runsDirectory(session));
    if (!plan) {
      jsonResponse(response, 404, { error: "Saved run not found." });
      return;
    }
    jsonResponse(response, 200, { plan });
    return;
  }

  if (url.pathname === "/api/wing/send" && request.method === "POST") {
    const body = await readJsonBody(request);
    validateOrganization(session, body.plan?.organizationId);
    validateLocalWingTarget(body);
    jsonResponse(response, 200, await sendWingCommands(body));
    return;
  }

  if (url.pathname === "/api/wing/pull" && request.method === "POST") {
    const body = await readJsonBody(request);
    validateOrganization(session, body.organizationId);
    validateLocalWingTarget(body);
    jsonResponse(response, 200, await pullWingSettings(body));
    return;
  }

  if (url.pathname === "/api/wing/fx" && request.method === "POST") {
    const body = await readJsonBody(request);
    validateOrganization(session, body.organizationId);
    validateLocalWingTarget(body);
    jsonResponse(response, 200, await describeFxSlot(body));
    return;
  }

  jsonResponse(response, 404, { error: "API endpoint not found." });
}

async function serveStatic(response, pathname) {
  const relativePath = pathname === "/" ? "index.html" : pathname.slice(1);
  const filePath = normalize(join(PUBLIC_ROOT, relativePath));

  if (!filePath.startsWith(PUBLIC_ROOT)) {
    textResponse(response, 403, "Forbidden");
    return;
  }

  const content = await readFile(filePath);
  textResponse(response, 200, content, CONTENT_TYPES[extname(filePath)] || "application/octet-stream");
}

const ACCESS_DENIED_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Access required — FOH Service Planner</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center;
             background: #0f172a; color: #e2e8f0;
             font-family: "Segoe UI", Aptos, Calibri, sans-serif; }
      .card { max-width: 30rem; padding: 2rem; border: 1px solid #1e293b;
              border-radius: 0.75rem; background: #111c33; }
      h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
      p { margin: 0.5rem 0; color: #94a3b8; line-height: 1.5; }
      code { color: #7dd3fc; }
      a { color: #7dd3fc; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>You do not have access to this app</h1>
      <p>You are signed in as <code>{{EMAIL}}</code>, but that account has not been
         granted access to the FOH Service Planner.</p>
      <p>Ask an administrator to add you, then reload this page.</p>
      <p><a href="/.auth/logout?post_logout_redirect_uri=%2F">Sign in as someone else</a></p>
    </div>
  </body>
</html>
`;

function denyAccess(response, access) {
  const email = access.email || "an unrecognised account";
  const page = ACCESS_DENIED_PAGE.replace(
    "{{EMAIL}}",
    email.replace(/[&<>"']/g, (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]
    )
  );
  textResponse(response, 403, page, "text/html; charset=utf-8");
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (LOCAL_SECURE) {
      const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
      if (!allowedHosts.has(String(request.headers.host || "").toLowerCase())) {
        textResponse(response, 403, "Invalid local host.");
        return;
      }
      if (request.headers.host === `localhost:${PORT}`) {
        if (request.method !== "GET") {
          textResponse(response, 403, "Use the local app address on 127.0.0.1.");
          return;
        }
        response.writeHead(303, { Location: `http://127.0.0.1:${PORT}${request.url}` });
        response.end();
        return;
      }
      if (!["GET", "HEAD"].includes(request.method)) {
        const origin = request.headers.origin;
        if (origin !== `http://${request.headers.host}`) {
          textResponse(response, 403, "Requests must come from the local application.");
          return;
        }
      }
    }
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    const access = authorize(request);

    // Deny by default: nothing below this point runs for an unlisted caller.
    if (!access.allowed) {
      if (url.pathname.startsWith("/api/")) {
        jsonResponse(response, 403, {
          error: "Your account does not have access to this app.",
          email: access.email
        });
        return;
      }
      denyAccess(response, access);
      return;
    }

    const session = oauth ? oauth.sessionFor(request, response) : null;
    if (url.pathname === "/oauth/callback" && request.method === "GET") {
      if (!oauth) {
        textResponse(response, 404, "Planning Center sign-in is not enabled.");
        return;
      }
      try {
        await oauth.complete(session, url.searchParams);
        response.writeHead(303, { Location: "/?planning_center=connected" });
      } catch (error) {
        response.writeHead(303, { Location: `/?planning_center_error=${encodeURIComponent(error.message)}` });
      }
      response.end();
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      await handleApi(request, response, url, access, session);
      return;
    }

    await serveStatic(response, url.pathname);
  } catch (error) {
    const statusCode = error.statusCode || (error.code === "ENOENT" ? 404 : 500);
    jsonResponse(response, statusCode, { error: error.message });
  }
});

server.listen(PORT, LOCAL_SECURE ? "127.0.0.1" : undefined, () => {
  console.log(`FOH Service Planner UI: http://${LOCAL_SECURE ? "127.0.0.1" : "localhost"}:${PORT}`);
});
