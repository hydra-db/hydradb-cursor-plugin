// Cursor's hook stdin, handed to the engine in the shape the engine reads, per
// https://cursor.com/docs/hooks. The engine (scripts/plugin.mjs) is the same in every HydraDB
// coding-agent plugin; this file is Cursor's.
//
// Plugin hooks run from the plugin's install directory, and stop from the workspace root, while
// the engine takes the project from its working directory. The engine runs in the workspace root
// the event names: the one holding the edited file when the workspace has several.
//
// afterFileEdit sends `file_path` at the top level; the engine reads `tool_input.file_path`.
//
// Stdin that is not a Cursor event goes to the engine unchanged.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ENGINE = path.join(path.dirname(fileURLToPath(import.meta.url)), "plugin.mjs");
const EVENTS = new Set(["sessionStart", "beforeSubmitPrompt", "afterFileEdit", "afterAgentResponse", "stop"]);

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function parse(raw) {
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

function projectRoot(input) {
  const roots = (Array.isArray(input.workspace_roots) ? input.workspace_roots : []).filter((root) => typeof root === "string" && root);
  const file = typeof input.file_path === "string" ? input.file_path : "";
  const holding = roots.filter((root) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  return holding.sort((a, b) => b.length - a.length)[0] || roots[0] || process.env.CURSOR_PROJECT_DIR || process.cwd();
}

function runEngine(subcommand, stdin, { cwd, env = {} }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENGINE, subcommand], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "inherit", "inherit"] });
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
    child.on("error", (error) => {
      process.stderr.write(`HydraDB plugin error: ${error.message}\n`);
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

const subcommand = process.argv[2];
const raw = await readStdin();
const input = parse(raw);

if (!EVENTS.has(input?.hook_event_name)) {
  process.exitCode = await runEngine(subcommand, raw, { cwd: process.cwd() });
} else {
  const cwd = projectRoot(input);
  const edit = input.hook_event_name === "afterFileEdit" ? { tool_input: { file_path: input.file_path } } : {};
  process.exitCode = await runEngine(subcommand, JSON.stringify({ ...input, cwd, ...edit }), { cwd });
}
