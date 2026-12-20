import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workDir = mkdtempSync(join(tmpdir(), "foh-users-test-"));
process.env.FOH_USERS_FILE = join(workDir, "users.json");
process.env.FOH_AUTH_ENFORCE = "true";
process.env.FOH_ADMINS = "admin@example.com";

const { authorize, addUser, removeUser, listUsers, demangleGuestUpn, setUserRole } = await import(
  "../src/users.js"
);

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures += 1;
    console.log(
      `FAIL  ${label}\n      expected ${JSON.stringify(expected)}\n      actual   ${JSON.stringify(actual)}`
    );
  } else {
    console.log(`ok    ${label}`);
  }
}

function principalHeader(claims) {
  return Buffer.from(JSON.stringify({ claims })).toString("base64");
}

function requestFor(claims, extraHeaders = {}) {
  return { headers: { "x-ms-client-principal": principalHeader(claims), ...extraHeaders } };
}

// --- guest UPN de-mangling -------------------------------------------------
check(
  "demangle guest upn",
  demangleGuestUpn("guest_example.com#EXT#@contoso.onmicrosoft.com"),
  "guest@example.com"
);
check("demangle ignores normal upn", demangleGuestUpn("someone@contoso.com"), null);

// --- root admin ------------------------------------------------------------
const rootAccess = authorize(
  requestFor([{ typ: "preferred_username", val: "Admin@example.com" }])
);
check("root admin allowed", rootAccess.allowed, true);
check("root admin isAdmin", rootAccess.isAdmin, true);

// --- unknown caller is denied ---------------------------------------------
const strangerAccess = authorize(
  requestFor([{ typ: "preferred_username", val: "stranger@contoso.com" }])
);
check("unknown denied", strangerAccess.allowed, false);
check("unknown not admin", strangerAccess.isAdmin, false);

// --- no auth headers at all is denied when enforced -----------------------
check("anonymous denied", authorize({ headers: {} }).allowed, false);

// --- name header alone, still unlisted -> denied --------------------------
check(
  "unlisted via name header denied",
  authorize({ headers: { "x-ms-client-principal-name": "stranger@evil.com" } }).allowed,
  false
);

// --- add a guest by real email, sign in with mangled UPN -------------------
addUser({ email: "guest@example.com", displayName: "Guest" }, "admin@test");
const guestAccess = authorize(
  requestFor([
    { typ: "preferred_username", val: "guest_example.com#EXT#@contoso.onmicrosoft.com" },
    { typ: "name", val: "Guest" }
  ])
);
check("guest matched via mangled upn", guestAccess.allowed, true);
check("guest is not admin", guestAccess.isAdmin, false);

// --- promote then demote ---------------------------------------------------
setUserRole("guest@example.com", "admin");
check(
  "promoted guest is admin",
  authorize(requestFor([{ typ: "email", val: "guest@example.com" }])).isAdmin,
  true
);
setUserRole("guest@example.com", "user");
check(
  "demoted guest not admin",
  authorize(requestFor([{ typ: "email", val: "guest@example.com" }])).isAdmin,
  false
);

// --- case and whitespace insensitivity ------------------------------------
check(
  "case insensitive match",
  authorize(requestFor([{ typ: "email", val: "  GUEST@EXAMPLE.COM " }])).allowed,
  true
);

// --- root admin cannot be removed or demoted ------------------------------
let rootRemovalBlocked = false;
try {
  removeUser("admin@example.com");
} catch (error) {
  rootRemovalBlocked = error.statusCode === 403;
}
check("root admin removal blocked", rootRemovalBlocked, true);

let rootDemotionBlocked = false;
try {
  setUserRole("admin@example.com", "user");
} catch (error) {
  rootDemotionBlocked = error.statusCode === 403;
}
check("root admin demotion blocked", rootDemotionBlocked, true);

// --- revocation takes effect immediately ----------------------------------
removeUser("guest@example.com");
check(
  "revoked guest denied",
  authorize(requestFor([{ typ: "email", val: "guest@example.com" }])).allowed,
  false
);

// --- duplicates rejected ---------------------------------------------------
addUser({ email: "tech@example.com" }, "admin@test");
let duplicateRejected = false;
try {
  addUser({ email: "TECH@example.com" }, "admin@test");
} catch (error) {
  duplicateRejected = error.statusCode === 409;
}
check("duplicate rejected", duplicateRejected, true);

// --- invalid email rejected ------------------------------------------------
let invalidRejected = false;
try {
  addUser({ email: "not-an-email" }, "admin@test");
} catch (error) {
  invalidRejected = error.statusCode === 400;
}
check("invalid email rejected", invalidRejected, true);

// --- roster shape ----------------------------------------------------------
const roster = listUsers();
check("roster has root first", roster[0].email, "admin@example.com");
check("root flagged", roster[0].isRoot, true);

// --- local development mode bypasses enforcement --------------------------
process.env.FOH_AUTH_ENFORCE = "false";
check("local dev allowed", authorize({ headers: {} }).allowed, true);
check("local dev is admin", authorize({ headers: {} }).isAdmin, true);
process.env.FOH_AUTH_ENFORCE = "true";

rmSync(workDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
