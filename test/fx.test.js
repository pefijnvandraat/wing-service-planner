/**
 * Tests for FX discovery and the FX model-change guard.
 *
 * These exercise the pure logic against a fake WING so they run without a desk.
 * The behaviour under test matters because a WING silently ignores a set to an
 * address it does not expose: if a cue's FX addresses go stale, the send would
 * otherwise report success while changing nothing.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workDir = mkdtempSync(join(tmpdir(), "foh-fx-test-"));
process.env.FOH_USERS_FILE = join(workDir, "users.json");
process.env.FOH_RUNS_DIR = join(workDir, "runs");
process.env.WING_IP = "127.0.0.1";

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

const { toWingSetArgs, wingParameterType } = await import("../src/wing-client.js");

// --- FX values captured from the desk must survive the set conversion -------
// A GET returns [display, normalised, value]; a SET must be a single scalar.
// This is the bug that made fader sets silently do nothing.
check(
  "fx float capture collapses to single float",
  toWingSetArgs({ address: "/fx/1/dcy", args: ["1.09", 0.45, 1.0850845575332642] }),
  [{ type: "f", value: 1.0850845575332642 }]
);

// The display string is a label, not a number: "6k0" really means 6039.9.
// Taking the string would corrupt the value, so the last arg must win.
check(
  "fx value uses numeric arg, not display string",
  toWingSetArgs({ address: "/fx/1/hc", args: ["6k0", 0.74, 6039.90380859375] }),
  [{ type: "f", value: 6039.90380859375 }]
);

// --- parameter typing -------------------------------------------------------
check("fx address classifies as default tolerance", wingParameterType("/fx/1/dcy"), "reverb");
check("channel fader still classifies as fader", wingParameterType("/ch/1/fdr"), "fader");
check("mute still classifies as mute", wingParameterType("/ch/1/mute"), "mute");

// --- FX model guard ---------------------------------------------------------
// Rebuilt here to test the decision in isolation from the network.
function mismatchFor(commands, deskModels) {
  const wanted = new Map();
  for (const command of commands) {
    const match = /^\/fx\/(\d+)\//.exec(String(command.address || ""));
    if (match && command.fxModel) {
      wanted.set(match[1], command.fxModel);
    }
  }

  const mismatched = new Map();
  for (const [slot, expected] of wanted) {
    const actual = deskModels[slot];
    if (actual && actual.toUpperCase() !== String(expected).toUpperCase()) {
      mismatched.set(slot, { expected, actual });
    }
  }
  return mismatched;
}

const cueCommands = [
  { address: "/fx/1/dcy", fxModel: "V-ROOM" },
  { address: "/fx/4/time", fxModel: "ST-DL" },
  { address: "/ch/1/fdr" }
];

check(
  "no mismatch when models unchanged",
  [...mismatchFor(cueCommands, { "1": "V-ROOM", "4": "ST-DL" }).keys()],
  []
);

check(
  "detects a swapped effect",
  [...mismatchFor(cueCommands, { "1": "BPLATE", "4": "ST-DL" }).entries()],
  [["1", { expected: "V-ROOM", actual: "BPLATE" }]]
);

check(
  "model comparison is case insensitive",
  [...mismatchFor(cueCommands, { "1": "v-room", "4": "ST-DL" }).keys()],
  []
);

check(
  "emptied slot is treated as a mismatch",
  [...mismatchFor(cueCommands, { "1": "NONE", "4": "ST-DL" }).entries()],
  [["1", { expected: "V-ROOM", actual: "NONE" }]]
);

// Non-FX commands must never be blocked by the FX guard.
check(
  "channel commands are unaffected",
  [...mismatchFor([{ address: "/ch/1/fdr" }], { "1": "BPLATE" }).keys()],
  []
);

// Captures made before this feature existed carry no fxModel; they must still
// send rather than being silently skipped.
check(
  "legacy capture without fxModel is not blocked",
  [...mismatchFor([{ address: "/fx/1/dcy" }], { "1": "BPLATE" }).keys()],
  []
);

// --- capturable-child filtering --------------------------------------------
const FX_STATUS_PREFIX = "$";
const observedChildren = [
  "mdl", "fxmix", "$esrc", "$emode", "$a_chn", "$a_pos",
  "pdel", "size", "dcy", "dens", "erlvl", "lmult", "hmult", "lc", "hc",
  "frz", "erl", "err", "add", "lvl"
];
const capturable = observedChildren.filter((name) => !name.startsWith(FX_STATUS_PREFIX));

check("status children are excluded", capturable.includes("$esrc"), false);
check("real parameters are kept", capturable.includes("dcy"), true);
check("capturable count for V-ROOM", capturable.length, 16);

rmSync(workDir, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL FX TESTS PASSED" : `\n${failures} FX TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
