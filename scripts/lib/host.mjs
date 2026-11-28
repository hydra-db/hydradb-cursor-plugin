// The host this copy of the HydraDB engine runs under. Every other file in scripts/ is the
// same in each HydraDB coding-agent plugin; this one is what differs between them.
export const HOST = Object.freeze({
  // The legacy environment prefix this host's users set (CONTRACT §1), read after HYDRADB_*.
  // Empty when the host has none.
  envPrefix: ""
});
