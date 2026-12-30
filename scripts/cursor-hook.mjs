// Cursor's hook stdin, handed to the engine in the shape the engine reads, per
// https://cursor.com/docs/hooks. The engine (scripts/plugin.mjs) is the same in every HydraDB
// coding-agent plugin; this file is Cursor's.
//
// Plugin hooks run from the plugin's install directory, and stop from the workspace root, while
// the engine takes the project from its working directory. The engine runs in the workspace root
// the event names: the one holding the edited file when the workspace has several.
//
// The session is `session_id` on sessionStart and `conversation_id` on every event.
//
// afterFileEdit sends `file_path` at the top level; the engine reads `tool_input.file_path`.
//
// A turn reaches the engine in three events. beforeSubmitPrompt records the prompt and can
// return additional_context. The reply arrives only on afterAgentResponse,
// after an assistant message completes, so the latest one waits here until stop, which captures
// the turn when it completed.
//
// Stdin that is not a Cursor event goes to the engine unchanged.

import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { redactSecrets } from "./lib/sanitize.mjs";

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

// One file per conversation, in a directory only this user can read.
function replyFile(sessionId) {
  const uid = process.getuid?.();
  const dir = path.join(os.tmpdir(), `hydradb-cursor-${uid ?? "user"}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077)) {
    throw new Error(`${dir} is not private to this user`);
  }
  return path.join(dir, `${crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 32)}.txt`);
}

// The ignore marker the engine uses for this workspace (environment, config files, default),
// read from the engine itself so a marker set in a config file counts too.
function ignoreMarker(cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, [ENGINE, "doctor", "--json"], { cwd, env: process.env, timeout: 10000 }, (error, stdout) => {
      try {
        resolve(error ? "" : JSON.parse(stdout).resolvedConfig?.ignoreMarker || "");
      } catch {
        resolve("");
      }
    });
  });
}

// The reply is held redacted, so no secret is written to disk. Redaction can remove an ignore
// marker (for example from `API_TOKEN=hydra-ignore-...`); a reply that had one is held as the
// marker alone, so the stop hook still skips the turn.
async function holdReply(sessionId, text, cwd) {
  const file = replyFile(sessionId);
  const raw = typeof text === "string" ? text : "";
  const marker = await ignoreMarker(cwd);
  const held = marker && raw.includes(marker) ? marker : redactSecrets(raw);
  fs.writeFileSync(`${file}.${process.pid}`, held, { mode: 0o600 });
  fs.renameSync(`${file}.${process.pid}`, file);
}

function takeReply(sessionId) {
  const file = replyFile(sessionId);
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function runEngine(subcommand, stdin, { cwd, env = {}, onStdout }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENGINE, subcommand], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", onStdout ? "pipe" : "inherit", "inherit"] });
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { output += chunk; });
    for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
    child.on("error", (error) => {
      process.stderr.write(`HydraDB plugin error: ${error.message}\n`);
      resolve(1);
    });
    child.on("close", (code) => {
      onStdout?.(output);
      resolve(code ?? 1);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

async function handle(subcommand, input) {
  const cwd = projectRoot(input);
  const sessionId = input.session_id || input.conversation_id || "unknown";
  const engineInput = { ...input, session_id: sessionId, cwd };
  switch (input.hook_event_name) {
    case "beforeSubmitPrompt": {
      takeReply(sessionId);
      return runEngine(subcommand, JSON.stringify(engineInput), {
        cwd,
        env: { HYDRADB_HOOK_FORMAT: "cursor" },
        onStdout: (output) => {
          const context = parse(output)?.additional_context;
          process.stdout.write(`${JSON.stringify({ continue: true, ...(context ? { additional_context: context } : {}) })}\n`);
        }
      });
    }
    case "afterAgentResponse":
      await holdReply(sessionId, input.text, cwd);
      return 0;
    case "afterFileEdit":
      return runEngine(subcommand, JSON.stringify({ ...engineInput, tool_input: { file_path: input.file_path } }), { cwd });
    case "stop": {
      const reply = takeReply(sessionId);
      const completed = !input.status || input.status === "completed";
      return runEngine(subcommand, JSON.stringify({ ...engineInput, last_assistant_message: completed ? reply : "" }), { cwd });
    }
    default:
      return runEngine(subcommand, JSON.stringify(engineInput), { cwd });
  }
}

const subcommand = process.argv[2];
const raw = await readStdin();
const input = parse(raw);

try {
  process.exitCode = EVENTS.has(input?.hook_event_name)
    ? await handle(subcommand, input)
    : await runEngine(subcommand, raw, { cwd: process.cwd() });
} catch (error) {
  process.stderr.write(`HydraDB plugin error: ${redactSecrets(error.message)}\n`);
  process.exitCode = 1;
}
