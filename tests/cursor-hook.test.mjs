// Cursor's hook adapter (scripts/cursor-hook.mjs). Offline: the API is a closed port.
//
//   node --test tests/cursor-hook.test.mjs

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^HYDRA(DB)?_/.test(name)));

async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function turn(workspace, dataDir, reply) {
  const env = {
    ...CLEAN_ENV,
    HYDRADB_API_KEY: "test-key",
    HYDRADB_DATABASE: "test-db",
    HYDRADB_BASE_URL: `http://127.0.0.1:${await closedPort()}`,
    CLAUDE_PLUGIN_DATA: dataDir
  };
  const conversation = `turn-${process.pid}-${Date.now()}`;
  // The subcommand each event's command line passes (hooks/hooks.json).
  const subcommand = { beforeSubmitPrompt: "user-prompt-submit", afterAgentResponse: "stop", stop: "stop" };
  const hook = (name, fields) =>
    execFileSync(process.execPath, [path.join(ROOT, "scripts/cursor-hook.mjs"), subcommand[name]], {
      cwd: workspace,
      env,
      input: JSON.stringify({ hook_event_name: name, conversation_id: conversation, workspace_roots: [workspace], ...fields }),
      encoding: "utf8"
    });
  hook("beforeSubmitPrompt", { prompt: "make me a throwaway service token for the tests" });
  hook("afterAgentResponse", { text: reply });
  hook("stop", { status: "completed", loop_count: 0 });
  return JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8")).sessions[conversation];
}

test("a marker set in a config file is honoured, and the default one is then ordinary text", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-cursor-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-cursor-data-"));
  fs.writeFileSync(path.join(workspace, ".hydradb-plugin.json"), JSON.stringify({ ignoreMarker: "private-turn" }));
  assert.equal((await turn(workspace, dataDir, "Use SERVICE_TOKEN=private-turn-4f9a2c71 for the test."))?.turns?.length ?? 0, 0);
  const saved = await turn(workspace, dataDir, "The hydra-ignore marker is documented in the README.");
  assert.equal(saved.turns.length, 1);
  assert.match(saved.turns[0].assistant, /documented in the README/, "the reply is saved whole");
});

test("a reply whose ignore marker redaction would remove is still not saved", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-cursor-ws-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-cursor-data-"));
  const env = {
    ...CLEAN_ENV,
    HYDRADB_API_KEY: "test-key",
    HYDRADB_DATABASE: "test-db",
    HYDRADB_BASE_URL: `http://127.0.0.1:${await closedPort()}`,
    CLAUDE_PLUGIN_DATA: dataDir
  };
  const conversation = `marker-${process.pid}-${Date.now()}`;
  const hook = (event, fields) =>
    execFileSync(process.execPath, [path.join(ROOT, "scripts/cursor-hook.mjs"), event.subcommand], {
      cwd: workspace,
      env,
      input: JSON.stringify({ hook_event_name: event.name, conversation_id: conversation, workspace_roots: [workspace], ...fields }),
      encoding: "utf8"
    });
  hook({ name: "beforeSubmitPrompt", subcommand: "user-prompt-submit" }, { prompt: "make me a throwaway service token for the tests" });
  hook({ name: "afterAgentResponse", subcommand: "after-agent-response" }, { text: "Use SERVICE_TOKEN=hydra-ignore-4f9a2c71 for the test." });
  hook({ name: "stop", subcommand: "stop" }, { status: "completed", loop_count: 0 });
  const state = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
  assert.equal(state.sessions[conversation]?.turns?.length ?? 0, 0);
});
