/** The runner field's copy (runners spec §14, design D1-D6; the full field is PR8). */
export const RUNNER_COPY = {
  label: "Runner",
  /** After an item's label when the runner can't be used (its reason is the item's second line). */
  unavailable: "Unavailable",
  unreachable: "Unreachable",
  /** No runner can be chosen. Settings → Runners comes with PR8, so this is text, not a link yet. */
  none: "Add a runner first",
  /** A spawned agent's runner is its spawner's (runners spec §6.3). */
  spawned: "Runs on its spawner's runner.",
  /** The standing badge of a runner that isn't sandboxed (DESIGN "Risk acknowledgements"). */
  fullAccess: "Host · full access",
} as const;
