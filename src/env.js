import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const LOCAL_ENV_FILE = join(
  homedir(),
  ".copilot",
  "local-secrets",
  "Microsoft Scout",
  "foh-service-planner",
  ".env"
);

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

// Resolved lazily so it honours values loaded from the .env file or Azure app settings.
export function resolveRunsDir() {
  const configured = process.env.FOH_RUNS_DIR?.trim();
  return configured ? configured : join(PROJECT_ROOT, "runs");
}

export function loadEnvFile(path = process.env.FOH_SERVICE_PLANNER_ENV_FILE || LOCAL_ENV_FILE) {
  if (process.env.FOH_SKIP_ENV_FILE === "true") return;
  if (!existsSync(path)) {
    return;
  }

  const content = readFileSync(path, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.replace(/^\uFEFF/, "").trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex === -1) {
      continue;
    }

    const key = trimmed.slice(0, equalsIndex).trim();
    const value = unquote(trimmed.slice(equalsIndex + 1));
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
