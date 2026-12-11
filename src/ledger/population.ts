/**
 * What a population is keyed by: the contract version and the configuration that filled it.
 * Runs from a client we don't control group by its name, its major version and the label; runs
 * through the run wrapper group by the fulfiller's name, declared version and configuration hash.
 */
export interface PopulationOf {
  readonly contract: { readonly name: string; readonly version: number };
  readonly client?: { readonly name: string; readonly version: string } | undefined;
  readonly label?: string | undefined;
  readonly fulfiller?:
    | { readonly name: string; readonly version: number; readonly configHash: string }
    | undefined;
}

/**
 * A population's key, readable in a list: `name@version`, then the client or fulfiller, then
 * the label, joined by spaces.
 */
export function populationKey(run: PopulationOf): string {
  const parts = [`${run.contract.name}@${run.contract.version}`];
  if (run.client !== undefined) {
    parts.push(`client=${run.client.name}@${majorOf(run.client.version)}`);
  }
  if (run.fulfiller !== undefined) {
    parts.push(
      `fulfiller=${run.fulfiller.name}@${run.fulfiller.version}#${run.fulfiller.configHash}`,
    );
  }
  if (run.label !== undefined) parts.push(`label=${run.label}`);
  return parts.join(" ");
}

/**
 * The part of a version that starts a new population. While the major version is 0 the minor
 * counts as major, as semver treats it; a version that isn't semver counts whole.
 */
export function majorOf(version: string): string {
  const match = /^v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+].*)?$/.exec(version);
  if (match === null) return version;
  const [, major, minor] = match;
  return major === "0" ? `0.${minor}` : (major ?? version);
}

/**
 * What ends a replay's population key. A live key ends in its last part, which no part ends in
 * this way but a label, and a live run's label can't (the ledger refuses one), so the ending is
 * the replay's mark alone.
 */
const REPLAY_ENDING = " replay";

/**
 * The population a fulfiller's replays of captured cases fall in: its live population's key
 * with ` replay` at the end. Kept apart so that no live count (stats, spot checks, rung
 * decisions, the promotion case's live rows) can take a replay for a run.
 */
export function replayPopulationKey(run: PopulationOf): string {
  return `${populationKey(run)}${REPLAY_ENDING}`;
}

/** The live population a replay population replays for; undefined for a live key. */
export function parseReplayPopulation(key: string): { readonly live: string } | undefined {
  return key.endsWith(REPLAY_ENDING) && key.length > REPLAY_ENDING.length
    ? { live: key.slice(0, -REPLAY_ENDING.length) }
    : undefined;
}
