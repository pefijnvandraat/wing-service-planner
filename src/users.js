import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROJECT_ROOT, resolveRunsDir } from "./env.js";

const EASY_AUTH_PRINCIPAL_HEADER = "x-ms-client-principal";
const EASY_AUTH_NAME_HEADER = "x-ms-client-principal-name";
const EASY_AUTH_ID_HEADER = "x-ms-client-principal-id";

const EMAIL_CLAIM_TYPES = new Set([
  "preferred_username",
  "email",
  "emails",
  "upn",
  "unique_name",
  "verified_primary_email",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
  "http://schemas.microsoft.com/identity/claims/displayname"
]);

const NAME_CLAIM_TYPES = [
  "name",
  "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  "http://schemas.microsoft.com/identity/claims/displayname"
];

export function resolveDataDir() {
  const configured = process.env.FOH_DATA_DIR?.trim();
  if (configured) {
    return configured;
  }

  // Alongside the runs directory, so both live on the same persistent volume.
  const runsDir = resolveRunsDir();
  return runsDir === join(PROJECT_ROOT, "runs") ? PROJECT_ROOT : dirname(runsDir);
}

export function resolveUsersFile() {
  return process.env.FOH_USERS_FILE?.trim() || join(resolveDataDir(), "users.json");
}

/**
 * Easy Auth is only present when the app runs behind App Service authentication.
 * Enforce whenever we are on App Service so a misconfiguration cannot silently
 * leave the deployed app open; allow an explicit override for local testing.
 */
export function isAuthEnforced() {
  const override = process.env.FOH_AUTH_ENFORCE?.trim().toLowerCase();
  if (override === "true") {
    return true;
  }
  if (override === "false") {
    return false;
  }

  return Boolean(process.env.WEBSITE_SITE_NAME);
}

export function normalizeEmail(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Guest accounts get a mangled UPN such as
 * `guest_example.com#EXT#@contoso.onmicrosoft.com`.
 * Recover the original address so the allowlist can be written in human terms.
 */
export function demangleGuestUpn(value) {
  const normalized = normalizeEmail(value);
  const externalIndex = normalized.indexOf("#ext#");
  if (externalIndex === -1) {
    return null;
  }

  const localPart = normalized.slice(0, externalIndex);
  const separatorIndex = localPart.lastIndexOf("_");
  if (separatorIndex === -1) {
    return null;
  }

  return `${localPart.slice(0, separatorIndex)}@${localPart.slice(separatorIndex + 1)}`;
}

function decodePrincipalHeader(rawHeader) {
  try {
    return JSON.parse(Buffer.from(rawHeader, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function claimsFromPrincipal(principal) {
  const claims = principal?.claims;
  if (!Array.isArray(claims)) {
    return [];
  }

  return claims
    .map((claim) => ({
      type: String(claim?.typ ?? claim?.type ?? ""),
      value: String(claim?.val ?? claim?.value ?? "")
    }))
    .filter((claim) => claim.type && claim.value);
}

/**
 * Build every address this caller could legitimately be known by, so an
 * allowlist entry written as a real email still matches a mangled guest UPN.
 */
export function identityFromRequest(request) {
  const headers = request?.headers ?? {};
  const principal = headers[EASY_AUTH_PRINCIPAL_HEADER]
    ? decodePrincipalHeader(headers[EASY_AUTH_PRINCIPAL_HEADER])
    : null;
  const claims = claimsFromPrincipal(principal);

  const candidates = new Set();
  const addCandidate = (value) => {
    const normalized = normalizeEmail(value);
    if (!normalized || !normalized.includes("@")) {
      return;
    }
    candidates.add(normalized);
    const demangled = demangleGuestUpn(normalized);
    if (demangled) {
      candidates.add(demangled);
    }
  };

  for (const claim of claims) {
    if (EMAIL_CLAIM_TYPES.has(claim.type)) {
      addCandidate(claim.value);
    }
  }
  addCandidate(headers[EASY_AUTH_NAME_HEADER]);

  let displayName = "";
  for (const type of NAME_CLAIM_TYPES) {
    const match = claims.find((claim) => claim.type === type);
    if (match && !match.value.includes("@")) {
      displayName = match.value;
      break;
    }
  }

  const authenticated = candidates.size > 0;
  const preferred = [...candidates].find((value) => !value.includes("#ext#")) || [...candidates][0] || "";

  return {
    authenticated,
    email: preferred,
    displayName: displayName || preferred,
    objectId: String(headers[EASY_AUTH_ID_HEADER] ?? ""),
    candidates: [...candidates]
  };
}

/** Root admins come from configuration so the UI can never lock everyone out. */
export function rootAdmins() {
  return String(process.env.FOH_ADMINS ?? "")
    .split(/[,;]/)
    .map(normalizeEmail)
    .filter((value) => value.includes("@"));
}

function emptyStore() {
  return { users: [] };
}

export function readUserStore() {
  try {
    const parsed = JSON.parse(readFileSync(resolveUsersFile(), "utf8"));
    return { users: Array.isArray(parsed?.users) ? parsed.users : [] };
  } catch (error) {
    if (error.code === "ENOENT") {
      return emptyStore();
    }
    throw error;
  }
}

function writeUserStore(store) {
  const file = resolveUsersFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

/**
 * Merge configured root admins with the managed list so the caller always sees
 * one coherent roster. Root admins are marked so the UI can protect them.
 */
export function listUsers() {
  const store = readUserStore();
  const roots = rootAdmins();
  const byEmail = new Map();

  for (const email of roots) {
    byEmail.set(email, {
      email,
      displayName: email,
      role: "admin",
      isRoot: true,
      addedAt: null,
      addedBy: "configuration"
    });
  }

  for (const user of store.users) {
    const email = normalizeEmail(user?.email);
    if (!email.includes("@") || byEmail.has(email)) {
      continue;
    }
    byEmail.set(email, {
      email,
      displayName: String(user?.displayName || email),
      role: user?.role === "admin" ? "admin" : "user",
      isRoot: false,
      addedAt: user?.addedAt ?? null,
      addedBy: user?.addedBy ?? null,
      note: user?.note ?? ""
    });
  }

  return [...byEmail.values()].sort((a, b) => {
    if (a.role !== b.role) {
      return a.role === "admin" ? -1 : 1;
    }
    return a.email.localeCompare(b.email);
  });
}

function matchUser(candidates) {
  const roster = listUsers();
  for (const candidate of candidates) {
    const match = roster.find((user) => user.email === candidate);
    if (match) {
      return match;
    }
  }
  return null;
}

/**
 * Resolve the caller into an access decision. Denies by default: an
 * unrecognised or unauthenticated caller never receives access.
 */
export function authorize(request) {
  const identity = identityFromRequest(request);

  if (!isAuthEnforced()) {
    return {
      ...identity,
      authenticated: true,
      email: identity.email || "local-development",
      displayName: identity.displayName || "Local development",
      allowed: true,
      isAdmin: true,
      enforced: false
    };
  }

  if (!identity.authenticated) {
    return { ...identity, allowed: false, isAdmin: false, enforced: true };
  }

  const match = matchUser(identity.candidates);
  return {
    ...identity,
    displayName: identity.displayName || match?.displayName || identity.email,
    allowed: Boolean(match),
    isAdmin: match?.role === "admin",
    enforced: true
  };
}

export function addUser({ email, displayName, role, note }, actorEmail) {
  const normalized = normalizeEmail(email);
  if (!normalized.includes("@") || /\s/.test(normalized)) {
    throw Object.assign(new Error("A valid email address is required."), { statusCode: 400 });
  }

  const store = readUserStore();
  const alreadyManaged = store.users.some((user) => normalizeEmail(user?.email) === normalized);
  if (alreadyManaged || rootAdmins().includes(normalized)) {
    throw Object.assign(new Error("That user already has access."), { statusCode: 409 });
  }

  store.users.push({
    email: normalized,
    displayName: String(displayName || "").trim() || normalized,
    role: role === "admin" ? "admin" : "user",
    note: String(note || "").trim(),
    addedAt: new Date().toISOString(),
    addedBy: actorEmail
  });
  writeUserStore(store);

  return listUsers();
}

export function removeUser(email) {
  const normalized = normalizeEmail(email);
  if (rootAdmins().includes(normalized)) {
    throw Object.assign(new Error("Configured administrators cannot be removed here."), {
      statusCode: 403
    });
  }

  const store = readUserStore();
  const remaining = store.users.filter((user) => normalizeEmail(user?.email) !== normalized);
  if (remaining.length === store.users.length) {
    throw Object.assign(new Error("That user was not found."), { statusCode: 404 });
  }

  writeUserStore({ users: remaining });
  return listUsers();
}

export function setUserRole(email, role) {
  const normalized = normalizeEmail(email);
  if (rootAdmins().includes(normalized)) {
    throw Object.assign(new Error("Configured administrators cannot be changed here."), {
      statusCode: 403
    });
  }

  const store = readUserStore();
  const user = store.users.find((entry) => normalizeEmail(entry?.email) === normalized);
  if (!user) {
    throw Object.assign(new Error("That user was not found."), { statusCode: 404 });
  }

  user.role = role === "admin" ? "admin" : "user";
  writeUserStore(store);
  return listUsers();
}
