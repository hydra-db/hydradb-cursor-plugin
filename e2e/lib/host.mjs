// The host that runs this plugin, as the suite needs to know it: where the host registers the
// plugin's hooks, which environment it hands the runner, the JSON shape it reads back from a
// hook, how its commands start the engine, and the labels the plugin stores. The engine is the
// same in every HydraDB coding-agent plugin; this table is what differs.

export const HOST = Object.freeze({
  id: "cursor",
  name: "Cursor",
  source: "cursor-plugin",
  // `nested`: { hooks: { Event: [{ matcher, hooks: [{ command, timeout, async }] }] } }.
  // `flat`: { hooks: { event: [{ command }] } }, with `async` naming the events the host runs
  // fire-and-forget.
  hooks: { file: "hooks/hooks.json", style: "flat", async: ["sessionStart","afterFileEdit"] },
  // The variables the host sets for the plugin's root and data directories. With no data
  // variable the engine keeps its data in the project.
  env: { root: ["CURSOR_PLUGIN_ROOT"], data: [] },
  // `nested`: { hookSpecificOutput: { hookEventName, additionalContext } }.
  // `flat`: { additional_context }.
  output: "flat",
  // How the host's commands and skills start the engine: `runner` is scripts/run-plugin.sh,
  // `node` is scripts/plugin.mjs.
  commands: "node",
  // The stdin the host sends its hooks: `claude` (https://code.claude.com/docs/en/hooks) or
  // `cursor` (https://cursor.com/docs/hooks).
  payloads: "cursor",
  // The working directory a hook event runs in when it is not the project: `plugin`.
  hookCwd: {"sessionStart":"plugin","afterFileEdit":"plugin"},
  // The script the check command runs first, which must stay offline.
  check: "scripts/check.mjs",
  // A JS shim the host loads instead of a hooks file, or null.
  adapter: null,
  // Live scenarios this host's own behaviour cannot pass, each with its finding id.
  known: {"capture.host_flow":"F-forks-2","edit.host_flow":"F-forks-3","sync.host_flow":"F-forks-4"}
});

export const NOTE_TITLE = `${HOST.name} manual memory`;
export const sessionTitle = (sessionId) => `${HOST.name} session ${sessionId}`;
export const TRANSCRIPT_HEADING = `# ${HOST.name} session`;

/** The surface key of a JS shim handler: `hook:<registration>[:<engine subcommand it starts>]`. */
export function adapterKey(registration) {
  const subcommand = HOST.adapter?.registrations[registration];
  return subcommand ? `hook:${registration}:${subcommand}` : `hook:${registration}`;
}
