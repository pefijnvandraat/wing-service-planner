#!/usr/bin/env node
/**
 * Read-only WING FX discovery probe.
 *
 * SAFETY: this script only ever sends bare OSC GETs — an address with NO
 * arguments. It never sends a string argument to anything.
 *
 * That restriction matters: on a WING, a string sent to a *leaf* is a WRITE.
 * Sending "#" to /ch/1/name renames the channel. The describe verbs ("?", "#",
 * "*") are only safe on container nodes, so this probe avoids them entirely and
 * discovers structure using bare GETs, which are always reads.
 *
 * Usage:
 *   node tools/probe-fx.js                 # probe FX slots 1..16
 *   node tools/probe-fx.js --slot 1        # probe a single slot
 *   node tools/probe-fx.js --host 1.2.3.4  # override the desk address
 */
import { WingClient } from "../src/wing-client.js";
import { loadEnvFile } from "../src/env.js";

loadEnvFile();

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const host = arg("host", process.env.WING_IP);
const port = Number(arg("port", process.env.WING_PORT || 2223));
const singleSlot = arg("slot", null);
const slots = singleSlot ? [Number(singleSlot)] : Array.from({ length: 16 }, (_, i) => i + 1);

if (!host) {
  console.error("No WING address. Set WING_IP or pass --host.");
  process.exit(1);
}

console.log(`WING probe -> ${host}:${port}  (read-only, bare GETs only)\n`);

const client = new WingClient({ host, port, timeoutMs: 1500, retries: 2 });

function fmt(args) {
  return args
    .map((a) => {
      if (typeof a === "string") return JSON.stringify(a);
      if (typeof a === "number") return Number.isInteger(a) ? String(a) : a.toFixed(4);
      return JSON.stringify(a);
    })
    .join("  ");
}

async function get(address) {
  const reply = await client.request(address);
  return reply.message.args || [];
}

try {
  try {
    const id = await get("/?");
    console.log(`identity: ${fmt(id)}\n`);
  } catch {
    console.log("identity: no reply to /? (continuing)\n");
  }

  const found = [];

  for (const slot of slots) {
    const address = `/fx/${slot}`;
    let children;
    try {
      children = await get(address);
    } catch (error) {
      console.log(`${address.padEnd(8)} no reply`);
      continue;
    }

    const names = children.filter((value) => typeof value === "string");
    let model = "";
    try {
      const mdl = await get(`${address}/mdl`);
      model = mdl.find((value) => typeof value === "string") || "";
    } catch {
      model = "(no mdl)";
    }

    console.log(`${address.padEnd(8)} model=${String(model).padEnd(12)} ${names.length} children`);
    console.log(`         raw: ${fmt(children)}`);
    found.push({ slot, model, names });
  }

  const loaded = found.find((e) => e.model && !/^none$/i.test(e.model) && e.names.length);
  if (loaded) {
    console.log(`\n--- values for /fx/${loaded.slot} (${loaded.model}) ---`);
    for (const name of loaded.names) {
      const address = `/fx/${loaded.slot}/${name}`;
      try {
        console.log(`  ${name.padEnd(10)} ${fmt(await get(address))}`);
      } catch {
        console.log(`  ${name.padEnd(10)} -- no reply`);
      }
    }
  } else {
    console.log("\nNo slot reported a loaded effect.");
  }
} finally {
  client.close();
}
