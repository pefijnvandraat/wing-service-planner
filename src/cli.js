#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { loadEnvFile } from "./env.js";
import { FohPlanner } from "./foh-planner.js";
import { PlanningCenterClient } from "./planning-center-client.js";
import { WingClient, toWingSetArgs } from "./wing-client.js";

loadEnvFile();

function parseCliArgs(argv) {
  const options = {};
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for --${name}.`);
      }

      options[name] = value;
      index += 1;
    } else {
      positional.push(arg);
    }
  }

  return { options, positional };
}

function printHelp() {
  console.log(`FOH Service Planner

Workflow:
  1. npm run service-types
  2. npm run plans -- <service-type-id>
  3. npm run generate -- <service-type-id> <plan-id>
  4. Edit data/mix-notes.json for reusable song/person mix notes.
  5. Re-run generate to produce updated runs/*.md and runs/*.json.

Commands:
  npm run service-types
  npm run plans -- <service-type-id> --per-page 10
  npm run generate -- <service-type-id> <plan-id>
  npm run show -- runs/<file>.md
  npm run wing-preview -- runs/<file>.json
  npm run wing-send -- runs/<file>.json --cue 3 --confirm SEND

Environment:
  PLANNING_CENTER_CLIENT_ID
  PLANNING_CENTER_SECRET
  PLANNING_CENTER_USER_AGENT
  WING_IP
  WING_PORT`);
}

function printResourceList(response, columns) {
  for (const resource of response.data) {
    const attrs = resource.attributes || {};
    const values = columns.map((column) => attrs[column] ?? "");
    console.log([resource.id, ...values].join("\t"));
  }
}

function loadGeneratedPlan(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function commandCount(plan, cueNumber) {
  if (cueNumber) {
    const cue = plan.cues[Number(cueNumber) - 1];
    return cue ? (cue.wingCommands || []).filter((command) => command.sendEnabled !== false).length : 0;
  }

  return plan.cues.reduce((sum, cue) => sum + (cue.wingCommands || []).filter((command) => command.sendEnabled !== false).length, 0);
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

function previewWingCommands(plan, cueNumber) {
  const groups = commandsForPlan(plan, cueNumber);
  if (!groups.length) {
    console.log("No WING commands are configured for this plan.");
    return;
  }

  for (const group of groups) {
    console.log(`\n${group.cue.sequence || ""} ${group.cue.title}`);
    for (const command of group.commands) {
      console.log(`  ${command.label || command.address}: ${command.address} ${(command.args || []).join(" ")}`);
    }
  }
}

async function sendWingCommands(plan, { cue, wingHost, wingPort, confirm }) {
  if (confirm !== "SEND") {
    throw new Error("Refusing to send WING commands without --confirm SEND.");
  }

  const total = commandCount(plan, cue);
  if (!total) {
    console.log("No WING commands are configured for the selected scope.");
    return;
  }

  const client = new WingClient({ host: wingHost, port: wingPort });
  try {
    for (const group of commandsForPlan(plan, cue)) {
      console.log(`Cue: ${group.cue.title}`);
      for (const command of group.commands) {
        const address = normalizeWingAddress(command.address);
        const { confirmed, actual } = await client.sendConfirmed(address, toWingSetArgs({ ...command, address }));
        if (confirmed === false) {
          console.log(`  FAILED ${address} (desk still reads ${actual})`);
        } else {
          console.log(`  sent ${address}`);
        }
      }
    }
  } finally {
    client.close();
  }
}

async function run() {
  const { options, positional } = parseCliArgs(process.argv.slice(2));
  const [command = "help", firstArg, secondArg] = positional;

  if (command === "help" || command === "-h" || command === "--help") {
    printHelp();
    return;
  }

  if (command === "show") {
    if (!firstArg) {
      throw new Error("Usage: npm run show -- runs/<file>.md");
    }

    console.log(readFileSync(firstArg, "utf8"));
    return;
  }

  if (command === "wing-preview") {
    if (!firstArg) {
      throw new Error("Usage: npm run wing-preview -- runs/<file>.json");
    }

    previewWingCommands(loadGeneratedPlan(firstArg), options.cue);
    return;
  }

  if (command === "wing-send") {
    if (!firstArg) {
      throw new Error("Usage: npm run wing-send -- runs/<file>.json --cue 3 --confirm SEND");
    }

    await sendWingCommands(loadGeneratedPlan(firstArg), {
      cue: options.cue,
      wingHost: options["wing-host"],
      wingPort: options["wing-port"],
      confirm: options.confirm
    });
    return;
  }

  const planningCenterClient = new PlanningCenterClient();

  if (command === "service-types") {
    printResourceList(await planningCenterClient.serviceTypes({ perPage: options["per-page"] }), ["name"]);
    return;
  }

  if (command === "plans") {
    if (!firstArg) {
      throw new Error("Usage: npm run plans -- <service-type-id>");
    }

    printResourceList(await planningCenterClient.plans(firstArg, { perPage: options["per-page"] }), [
      "dates",
      "title",
      "series_title"
    ]);
    return;
  }

  if (command === "generate") {
    if (!firstArg || !secondArg) {
      throw new Error("Usage: npm run generate -- <service-type-id> <plan-id>");
    }

    const planner = new FohPlanner({
      planningCenterClient,
      mixNotesPath: options["mix-notes"]
    });
    const plan = await planner.buildPlan({
      serviceTypeId: firstArg,
      planId: secondArg
    });
    const outputs = planner.writeOutputs(plan, { basename: options.basename });
    console.log(`Wrote ${outputs.markdownPath}`);
    console.log(`Wrote ${outputs.jsonPath}`);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

run().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
