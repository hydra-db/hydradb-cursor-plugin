// The host this copy of the HydraDB engine runs under. Every other file in scripts/ is the
// same in each HydraDB coding-agent plugin; this one is what differs between them.
export const HOST = Object.freeze({
  // The host's name in what the plugin stores: memory titles and the session transcript heading.
  name: "Cursor",
  // The `source` stamped on synced workspace files. Nothing reads it back: sync and delete
  // match files by their `claude-file:` ids, which stay the same on every host.
  source: "cursor-plugin",
  // The legacy environment prefix this host's users set (CONTRACT §1), read after HYDRADB_*.
  // Empty when the host has none.
  envPrefix: "",
  // The `--agent` id for `npx @hydradb/setup init`, printed in the no-API-key setup choice.
  // "generic" where the setup tool has no id for this host.
  setupAgent: "cursor",
  hookContextChars: 10_000,
  shellOutputChars: 10_000
});
