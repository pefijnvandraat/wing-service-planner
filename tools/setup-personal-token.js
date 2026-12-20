import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("Run this setup in an interactive terminal so the token can be entered privately.");
  process.exit(1);
}

console.log(`Personal Planning Center setup

Planning Center's developer terms require OAuth for apps distributed to multiple
churches, even if each church creates its own personal access token. This setup
is intended only for a permitted single-customer installation.

1. Visit https://api.planningcenteronline.com/personal_access_tokens
2. Sign in directly to Planning Center with your own account.
3. Create a personal access token and copy its ID and secret.
4. Enter them below. They are kept only in the running process, not saved.
   Never send the token to another person or commit it to source control.
`);

let muted = false;
const output = new Writable({
  write(chunk, encoding, callback) {
    if (!muted) process.stdout.write(chunk, encoding);
    callback();
  }
});
const readline = createInterface({ input: process.stdin, output, terminal: true });
const question = (prompt) => new Promise((resolve) => readline.question(prompt, resolve));

try {
  const clientId = (await question("Personal access token ID: ")).trim();
  process.stdout.write("Personal access token secret (hidden): ");
  muted = true;
  const secret = (await question("")).trim();
  muted = false;
  process.stdout.write("\n");
  readline.close();
  if (!clientId || !secret) throw new Error("Both the token ID and secret are required.");

  const env = {
    ...process.env,
    FOH_LOCAL_PAT: "true",
    FOH_LOCAL_OAUTH: "false",
    FOH_SKIP_ENV_FILE: "true",
    FOH_AUTH_ENFORCE: "false",
    FOH_RUNS_DIR: join(homedir(), ".foh-service-planner", "runs"),
    PLANNING_CENTER_CLIENT_ID: clientId,
    PLANNING_CENTER_SECRET: secret
  };
  delete env.WING_IP;
  delete env.WEBSITE_SITE_NAME;
  console.log("Enter your WING IP in the app. Press Ctrl+C to stop; reconnect when restarting.");
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env,
    stdio: "inherit"
  });
  child.on("error", (error) => {
    console.error(`Could not start the app: ${error.message}`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    if (signal && signal !== "SIGINT") console.error(`App stopped: ${signal}`);
    process.exitCode = code ?? (signal === "SIGINT" ? 0 : 1);
  });
} catch (error) {
  muted = false;
  readline.close();
  console.error(error.message);
  process.exitCode = 1;
}
