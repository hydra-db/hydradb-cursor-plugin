// Loads the plugin's JS shim the way its host does, hands it a fake host that records what the
// shim registers, and fires the handlers a plan names, in one process, so a shim that keeps state
// between events keeps it here too. Reads the plan as JSON on stdin and prints one JSON line:
// { registered, steps: [{ fire, result, spawned, error }] }. `spawned` lists the engine
// subcommands the shim started, read from the log the bash shim on PATH appends to.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const textOf = (message) => (message?.content || []).map((block) => block?.text || "").join("\n");

// Each kind loads its shim and maps a step's turn data onto the arguments its host passes.
const KINDS = {
  // DeepSeek Harness: a Cordis plugin, `apply(ctx, config)` registers `ctx.on(event, handler)`.
  async deepseek(root, file, config) {
    const plugin = await import(pathToFileURL(path.join(root, file)).href);
    const handlers = {};
    plugin.apply({ on: (name, handler) => (handlers[name] = handler) }, config);
    const user = (text) => [{ role: "user", content: [{ type: "text", text }], source: { kind: "user" } }];
    return {
      registered: Object.keys(handlers),
      fire: {
        "agent/created": async () => handlers["agent/created"]({ id: "agent" }),
        "agent/pre-step": async (data) => {
          const messages = user(data.prompt);
          const decision = await handlers["agent/pre-step"]({ agent: { id: data.sessionId }, messages, turn: 0, step: 0 }, async () => ({ kind: "enter", messages }));
          const added = decision.messages.length - messages.length;
          return { kind: decision.kind, kept: decision.messages.slice(added).every((message, i) => message === messages[i]), context: added > 0 ? textOf(decision.messages[0]) : "" };
        },
        "tools/post-execute": async (data) => ({
          next: await handlers["tools/post-execute"]({ tool: { name: "write_file" }, arguments: { file_path: data.filePath } }, { ok: true }, async () => "next")
        }),
        "session/event": async (data) =>
          handlers["session/event"]({ id: data.sessionId }, { type: "turn/end", message: { role: "assistant", content: [{ type: "text", text: data.reply }], source: { kind: "assistant" } } })
      }
    };
  },

  // OpenClaw: the default export `hydradb(api)` registers `api.on(event, handler)`.
  async openclaw(root, file, config) {
    const plugin = await import(pathToFileURL(path.join(root, file)).href);
    const handlers = {};
    plugin.default({ config, on: (name, handler) => (handlers[name] = handler) });
    const ctx = (data) => ({ sessionId: data.sessionId, agentId: "main" });
    return {
      registered: Object.keys(handlers),
      fire: {
        session_start: async (data) => handlers.session_start({ sessionId: data.sessionId }, ctx(data)),
        before_prompt_build: async (data) => {
          const result = await handlers.before_prompt_build({ prompt: data.prompt, messages: [] }, ctx(data));
          return { returned: result === undefined ? null : Object.keys(result), context: result?.prependContext || "" };
        },
        after_tool_call: async (data) => handlers.after_tool_call({ toolName: "write", params: { path: data.filePath }, result: {} }, ctx(data)),
        agent_end: async (data) =>
          handlers.agent_end({ success: true, messages: [{ role: "user", content: data.prompt }, { role: "assistant", content: [{ type: "text", text: data.reply }] }] }, ctx(data))
      }
    };
  },

  // OpenCode: the named export `HydraDB(input)` returns its hooks; `event` takes every bus event.
  async opencode(root, file) {
    const source = path.join(root, file);
    const plugin = await import(pathToFileURL(source).href);
    const hooks = await plugin.HydraDB({ directory: process.cwd(), worktree: process.cwd() });
    const events = [...fs.readFileSync(source, "utf8").matchAll(/event\?\.type === "([a-z.]+)"/g)].map((match) => `event:${match[1]}`);
    const event = (type, properties) => hooks.event({ event: { type, properties } });
    return {
      registered: [
        ...Object.keys(hooks.tool || {}).map((name) => `tool:${name}`),
        ...(hooks.event ? events : []),
        ...Object.keys(hooks).filter((name) => name !== "tool" && name !== "event")
      ],
      fire: {
        "chat.message": async (data) =>
          hooks["chat.message"]({ sessionID: data.sessionId }, { message: { sessionID: data.sessionId }, parts: [{ type: "text", text: data.prompt }] }),
        "experimental.chat.system.transform": async () => {
          const output = { system: [] };
          await hooks["experimental.chat.system.transform"]({}, output);
          return { context: output.system.join("\n") };
        },
        "event:file.edited": async (data) => event("file.edited", { file: data.filePath }),
        "event:message.part.updated": async (data) => event("message.part.updated", { part: { type: "text", text: data.reply, sessionID: data.sessionId } }),
        "event:session.idle": async (data) => event("session.idle", { sessionID: data.sessionId }),
        "tool:hydradb_recall": async (data) => ({ context: await hooks.tool.hydradb_recall.execute({ query: data.prompt }, {}) })
      }
    };
  }
};

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const plan = JSON.parse(Buffer.concat(chunks).toString("utf8"));
// The shims run capture and sync in the background (scripts/lib/engine-runner.mjs); wait for
// those runs after each step, as a host would before it reads what they wrote.
const runnerFile = path.join(plan.root, "scripts", "lib", "engine-runner.mjs");
const engineRunner = fs.existsSync(runnerFile) ? await import(pathToFileURL(runnerFile).href) : null;
const spawnLog = process.env.E2E_SPAWN_LOG;
const spawned = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean) : []);

const shim = await KINDS[plan.kind](plan.root, plan.file, plan.config || {});
const steps = [];
for (const step of plan.steps) {
  if (step.write) {
    fs.mkdirSync(path.dirname(step.write), { recursive: true });
    fs.writeFileSync(step.write, step.content, "utf8");
    continue;
  }
  const before = spawned().length;
  const entry = { fire: step.fire };
  try {
    const result = await shim.fire[step.fire](step.data || {});
    entry.result = result === undefined ? null : JSON.parse(JSON.stringify(result));
  } catch (error) {
    entry.error = String(error?.message || error);
  }
  await engineRunner?.whenIdle();
  entry.spawned = spawned().slice(before);
  steps.push(entry);
}
process.stdout.write(`${JSON.stringify({ registered: shim.registered, steps })}\n`);
