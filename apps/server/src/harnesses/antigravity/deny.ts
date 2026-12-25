import { parseAgyRule } from "@brownie/shared";
import { mirrorAgyRules } from "../../workspace/bwn-rules.ts";

/** The image's `agy`, always named whatever path the runner is configured with. */
const IMAGE_AGY = "/usr/local/bin/agy";

/**
 * The deny rules agy gets in `settings.json` (spec §7), in order: the stored rules that parse, with a leading `~/` of
 * a file target made `<home>/` (stored as typed, expanded at each start for the runner's own home); then, whatever the
 * settings say, `command(agy logout)` and `command(agy login)` (one agent's logout signs out every agent on the
 * account), by name and by each absolute agy path (`agyPaths` plus the image's); then the `bwn run` twins of every
 * command rule (spec §5.5a). First occurrence wins.
 */
export function agyDenyRules(
  stored: string[],
  o: { home: string; agyPaths: string[]; bwnPath: string },
): string[] {
  const home = o.home.replace(/\/$/, "");
  const kept = stored.flatMap((rule) => {
    const p = parseAgyRule(rule);
    if (!p) return [];
    const file = p.action === "read_file" || p.action === "write_file";
    if (!file || !p.target.startsWith("~/")) return [rule];
    // A bare `~/` is the home itself, with no trailing slash.
    const rest = p.target.slice(2);
    return [`${p.action}(${rest ? `${home}/${rest}` : home})`];
  });
  const bins = ["agy", ...[...o.agyPaths, IMAGE_AGY].filter((b) => b.startsWith("/"))];
  const base = [...kept, ...bins.flatMap((b) => [`command(${b} logout)`, `command(${b} login)`])];
  const commands = base.filter((r) => r.startsWith("command("));
  return [...new Set([...base, ...mirrorAgyRules(commands, o.bwnPath)])];
}
