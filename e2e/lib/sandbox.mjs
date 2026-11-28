// Runs the shipped plugin the way its host does: a hook is `bash scripts/run-plugin.sh <subcommand>`
// with the hook's stdin JSON, a command is started the way the host's commands start it, in a
// throwaway HOME, plugin data directory and project directory. Nothing from the developer's
// environment reaches the subprocess except PATH.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { adapterKey, HOST } from "./host.mjs";

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNNER = path.join(PLUGIN_ROOT, "scripts", "run-plugin.sh");
const ENGINE = path.join(PLUGIN_ROOT, "scripts", "plugin.mjs");
const DRIVER = path.join(PLUGIN_ROOT, "e2e", "lib", "adapter-driver.mjs");

/**
 * @typedef {object} RunResult
 * @property {number|null} code
 * @property {string|null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} durationMs
 * @property {boolean} timedOut
 */

/**
 * Spawn the plugin entry point and collect what it printed.
 * @param {string[]} args - subcommand and its arguments
 * @param {{cwd: string, env: Record<string,string>, stdin?: string, timeoutMs?: number, entry?: "runner"|"node", root?: string}} options
 * @returns {Promise<RunResult>}
 */
export function runPluginProcess(args, { cwd, env, stdin = "", timeoutMs = 60000, entry = "runner", root }) {
  const started = Date.now();
  const runner = root ? path.join(root, "scripts", "run-plugin.sh") : RUNNER;
  const [command, prefix] = { node: [process.execPath, [ENGINE]], driver: [process.execPath, [DRIVER]], shell: ["bash", ["-c"]] }[entry] || ["bash", [runner]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        durationMs: Date.now() - started,
        timedOut
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin);
  });
}

/**
 * Parse stdout as exactly one JSON value, or return undefined when stdout is empty.
 * Throws when stdout holds anything that is not one JSON document.
 */
export function parseStdoutJson(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return undefined;
  }
  return JSON.parse(trimmed);
}

/** The context a hook handed the host, read from its parsed stdout in the host's shape. */
export function hookContext(output) {
  return (HOST.output === "flat" ? output?.additional_context : output?.hookSpecificOutput?.additionalContext) ?? "";
}

function randomId() {
  return crypto.randomBytes(6).toString("hex");
}

/**
 * One isolated plugin installation: its own HOME, data dir and project directory.
 * `settings` are the HYDRADB_* variables the plugin reads; everything else is fixed.
 */
export async function createSandbox(label, settings = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `hydradb-e2e-${label}-`)));
  const home = path.join(base, "home");
  const workspace = path.join(base, `ws-${label}`);
  const dataDir = HOST.env.data.length ? path.join(base, "plugin-data") : path.join(workspace, ".hydradb-plugin-data");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(path.join(workspace, ".git"), { recursive: true });

  const sandbox = {
    label,
    base,
    home,
    dataDir,
    workspace,
    workspaceName: path.basename(workspace),
    settings: { ...settings },

    env(overrides = {}) {
      return {
        PATH: process.env.PATH || "/usr/bin:/bin",
        HOME: home,
        ...Object.fromEntries(HOST.env.data.map((name) => [name, dataDir])),
        ...Object.fromEntries(HOST.env.root.map((name) => [name, PLUGIN_ROOT])),
        ...sandbox.settings,
        ...overrides
      };
    },

    /** Run a command the way the host's commands and skills start the engine. */
    run(args, { stdin = "", env = {}, timeoutMs } = {}) {
      return runPluginProcess(args, { cwd: workspace, env: sandbox.env(env), stdin, timeoutMs, entry: HOST.commands });
    },

    /**
     * Run the engine through scripts/run-plugin.sh, the way the host's hooks do, or with entry
     * `shell` a hook's own command line; `root` is another install of the plugin.
     */
    runHook(args, { stdin = "", env = {}, timeoutMs, cwd = workspace, root, entry = "runner" } = {}) {
      const rootEnv = root ? Object.fromEntries(HOST.env.root.map((name) => [name, root])) : {};
      return runPluginProcess(args, { cwd, env: sandbox.env({ ...rootEnv, ...env }), stdin, timeoutMs, entry, root });
    },

    /** The plugin copied into its own install directory, for a host that runs hooks from there. */
    async install() {
      const dir = path.join(base, "install");
      await fs.cp(PLUGIN_ROOT, dir, {
        recursive: true,
        force: false,
        filter: (source) => !/[\\/](\.git|node_modules|e2e|\.hydradb-plugin-data)$/.test(source)
      });
      return dir;
    },

    async writeFile(relPath, content) {
      const filePath = path.join(workspace, relPath);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, content, "utf8");
      return filePath;
    },

    async removeFile(relPath) {
      await fs.rm(path.join(workspace, relPath), { force: true });
    },

    async state() {
      try {
        return JSON.parse(await fs.readFile(path.join(dataDir, "state.json"), "utf8"));
      } catch {
        return null;
      }
    },

    async writeState(state) {
      await fs.writeFile(path.join(dataDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, "utf8");
    },

    async cleanup() {
      await fs.rm(base, { recursive: true, force: true });
    }
  };
  return sandbox;
}

// The stdin a Claude-Code-style host sends for each hook event, per
// https://code.claude.com/docs/en/hooks (common fields plus the event's own). The plugin reads
// only some of them; the rest are sent so a change that starts reading them is exercised with
// realistic values.

function transcriptPath(sandbox, sessionId) {
  return path.join(sandbox.home, ".claude", "projects", sandbox.workspaceName, `${sessionId}.jsonl`);
}

function common(sandbox, sessionId, hookEventName) {
  return {
    session_id: sessionId,
    transcript_path: transcriptPath(sandbox, sessionId),
    cwd: sandbox.workspace,
    permission_mode: "default",
    hook_event_name: hookEventName
  };
}

export const hookInput = {
  sessionStart(sandbox, sessionId, source = "startup") {
    return { ...common(sandbox, sessionId, "SessionStart"), source, model: "claude-opus-5-5" };
  },

  userPromptSubmit(sandbox, sessionId, prompt) {
    return { ...common(sandbox, sessionId, "UserPromptSubmit"), prompt };
  },

  postToolUse(sandbox, sessionId, toolName, toolInput) {
    const filePath = toolInput.file_path || toolInput.notebook_path || "";
    return {
      ...common(sandbox, sessionId, "PostToolUse"),
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: { filePath, type: toolName === "Write" ? "create" : "update" },
      tool_use_id: `toolu_${randomId()}`,
      duration_ms: 12
    };
  },

  stop(sandbox, sessionId, lastAssistantMessage, { stopHookActive = false } = {}) {
    return {
      ...common(sandbox, sessionId, "Stop"),
      stop_hook_active: stopHookActive,
      last_assistant_message: lastAssistantMessage,
      background_tasks: [],
      session_crons: []
    };
  }
};

/**
 * Write the session transcript JSONL that `transcript_path` points at, one user and one
 * assistant entry per turn, in the shape Claude Code stores.
 */
export async function writeTranscript(sandbox, sessionId, turns) {
  const filePath = transcriptPath(sandbox, sessionId);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  let parentUuid = null;
  const lines = [];
  for (const turn of turns) {
    const userUuid = crypto.randomUUID();
    lines.push({
      parentUuid,
      isSidechain: false,
      userType: "external",
      cwd: sandbox.workspace,
      sessionId,
      version: "2.1.300",
      type: "user",
      message: { role: "user", content: turn.user },
      uuid: userUuid,
      timestamp: new Date().toISOString()
    });
    const assistantUuid = crypto.randomUUID();
    lines.push({
      parentUuid: userUuid,
      isSidechain: false,
      userType: "external",
      cwd: sandbox.workspace,
      sessionId,
      version: "2.1.300",
      type: "assistant",
      message: {
        id: `msg_${randomId()}`,
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: turn.assistant }],
        stop_reason: "end_turn",
        usage: { input_tokens: 12, output_tokens: 40 }
      },
      uuid: assistantUuid,
      timestamp: new Date().toISOString()
    });
    parentUuid = assistantUuid;
  }
  await fs.writeFile(filePath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  return filePath;
}

/** Run one hook event the way the hooks file wires it: subcommand plus stdin JSON. */
export function runHook(sandbox, subcommand, input, options = {}) {
  return sandbox.runHook([subcommand], { ...options, stdin: JSON.stringify(input) });
}

/**
 * Load the plugin's JS shim with a fake host and fire `steps` in one process
 * (e2e/lib/adapter-driver.mjs), in the project directory with the sandbox's environment. A
 * `bash` first on PATH logs each engine subcommand the shim starts. Returns the run with its
 * parsed `output`: { registered, steps: [{ fire, result, spawned, error }] }.
 */
export async function runAdapter(sandbox, steps, { config = {}, env = {}, timeoutMs = 180000 } = {}) {
  const bin = path.join(sandbox.base, "bin");
  const log = path.join(sandbox.base, `spawned-${randomId()}.log`);
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, "bash"), `#!/bin/sh\nprintf '%s\\n' "$2" >> "$E2E_SPAWN_LOG"\nexec /bin/bash "$@"\n`, { mode: 0o755 });
  const plan = { kind: HOST.adapter.kind, root: PLUGIN_ROOT, file: HOST.adapter.file, config, steps };
  const run = await runPluginProcess([], {
    cwd: sandbox.workspace,
    env: sandbox.env({ PATH: `${bin}:${process.env.PATH || "/usr/bin:/bin"}`, E2E_SPAWN_LOG: log, ...env }),
    stdin: JSON.stringify(plan),
    timeoutMs,
    entry: "driver"
  });
  const last = run.stdout.trim().split("\n").pop();
  if (run.code !== 0 || !last) throw new Error(`the adapter driver exited ${run.code}: ${run.stderr.slice(0, 400)}`);
  return { ...run, output: JSON.parse(last) };
}

/**
 * One turn through the shim the way its host fires it (HOST.adapter.turn), writing the edited
 * file just before the edit handler. Returns each step with the surface key it ran.
 */
export async function runAdapterTurn(sandbox, sessionId, data) {
  const filePath = path.join(sandbox.workspace, data.editPath);
  const steps = HOST.adapter.turn.flatMap((fire) => [
    ...(fire === HOST.adapter.edit ? [{ write: filePath, content: data.content }] : []),
    { fire, data: { sessionId, prompt: data.prompt, reply: data.reply, filePath } }
  ]);
  const run = await runAdapter(sandbox, steps);
  return run.output.steps.map((step) => ({ hook: adapterKey(step.fire), ...step }));
}

// The stdin Cursor sends, per https://cursor.com/docs/hooks: common fields plus the event's own.
function cursorInput(sandbox, sessionId, hookEventName, fields) {
  return {
    conversation_id: sessionId,
    generation_id: `gen-${randomId()}`,
    model: "claude-opus-5-5",
    hook_event_name: hookEventName,
    cursor_version: "3.2.0",
    workspace_roots: [sandbox.workspace],
    user_email: null,
    transcript_path: null,
    ...fields
  };
}

// The events each kind of host fires for one session of one turn, in the order it fires them,
// and the stdin it sends for each. `data` holds the turn: prompt, reply, filePath, content.
const TURN = {
  claude: {
    SessionStart: (sandbox, sessionId) => hookInput.sessionStart(sandbox, sessionId),
    UserPromptSubmit: (sandbox, sessionId, data) => hookInput.userPromptSubmit(sandbox, sessionId, data.prompt),
    PostToolUse: (sandbox, sessionId, data) => hookInput.postToolUse(sandbox, sessionId, "Write", { file_path: data.filePath, content: data.content }),
    Stop: (sandbox, sessionId, data) => hookInput.stop(sandbox, sessionId, data.reply)
  },
  cursor: {
    sessionStart: (sandbox, sessionId) => cursorInput(sandbox, sessionId, "sessionStart", { session_id: sessionId, is_background_agent: false, composer_mode: "agent" }),
    beforeSubmitPrompt: (sandbox, sessionId, data) => cursorInput(sandbox, sessionId, "beforeSubmitPrompt", { prompt: data.prompt, attachments: [] }),
    afterFileEdit: (sandbox, sessionId, data) => cursorInput(sandbox, sessionId, "afterFileEdit", { file_path: data.filePath, edits: [{ old_string: "", new_string: data.content }] }),
    afterAgentResponse: (sandbox, sessionId, data) => cursorInput(sandbox, sessionId, "afterAgentResponse", { text: data.reply }),
    stop: (sandbox, sessionId) => cursorInput(sandbox, sessionId, "stop", { status: "completed", loop_count: 0 })
  }
};

/** The events this host fires for one turn, in order. */
export const TURN_EVENTS = Object.keys(TURN[HOST.payloads]);

/**
 * Run a registered hook the way the host runs it: the stdin the host sends for its event, from
 * the working directory the host runs it in. A host that names the plugin's install directory in
 * a variable runs the hook's own command line, so a command that cannot reach the runner from
 * that directory fails here as it does there. `data` holds the turn: prompt, reply, filePath, content.
 */
export async function runHostHook(sandbox, hook, sessionId, data) {
  const stdin = JSON.stringify(TURN[HOST.payloads][hook.event](sandbox, sessionId, data));
  const fromPlugin = HOST.hookCwd[hook.event] === "plugin";
  const root = fromPlugin || HOST.env.root.length ? await sandbox.install() : undefined;
  const [args, entry] = HOST.env.root.length ? [[hook.command], "shell"] : [[hook.subcommand], "runner"];
  return { hook: hook.key, ...(await sandbox.runHook(args, { stdin, cwd: fromPlugin ? root : sandbox.workspace, root, entry })) };
}
