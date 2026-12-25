/**
 * Spec §5.5a: a deny or ask rule on a command also applies when the agent runs it through `bwn run`. Claude's
 * `Bash(…)` rules and Codex's forbidden prefixes match the command from its start, so `bwn run git push --force`
 * would slip past `Bash(git push --force:*)`. These add the wrapper's spellings, in the generated files only.
 */

const BASH = /^Bash\((.+)\)$/s;

/** `bwn` as the agent types it, and the absolute path Brownie writes (an empty or equal path adds nothing). */
const launchers = (bwnPath: string) => [...new Set(["bwn", bwnPath].filter(Boolean))];

/**
 * For each `Bash(<p>)`: `Bash(bwn run <p>)` and `Bash(bwn run -- <p>)`, and the same with `bwnPath`; `<p>` is kept
 * as written, so a `:*` prefix rule stays a prefix rule and an exact rule stays exact. Plus a twin with a wildcard
 * before the command, for `bwn run --env T=S … <p>`: Claude reads a `*` beside a trailing `:*` literally, so a
 * `<base>:*` rule's twins are `bwn run * <base>` and `bwn run * <base> *`; a rule that already mixes the two (matched
 * literally by Claude) gets none. Other rules pass unchanged; the result is deduplicated.
 */
export function mirrorClaudeRules(rules: string[], bwnPath: string): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    out.push(rule);
    const p = BASH.exec(rule)?.[1];
    if (!p) continue;
    const bins = launchers(bwnPath);
    for (const bin of bins) out.push(`Bash(${bin} run ${p})`, `Bash(${bin} run -- ${p})`);
    const prefix = p.endsWith(":*");
    const base = prefix ? p.slice(0, -2) : p;
    if (prefix && base.includes("*")) continue;
    for (const bin of bins) {
      out.push(`Bash(${bin} run * ${base})`);
      if (prefix) out.push(`Bash(${bin} run * ${base} *)`);
    }
  }
  return [...new Set(out)];
}

/** For each Codex forbidden prefix `P`: `["bwn","run",…P]` and `["bwn","run","--",…P]`, and the same with `bwnPath`. */
export function mirrorCodexPrefixes(prefixes: string[][], bwnPath: string): string[][] {
  const out = new Map<string, string[]>();
  const add = (p: string[]) => out.set(JSON.stringify(p), p);
  for (const p of prefixes) {
    add(p);
    for (const bin of launchers(bwnPath)) {
      add([bin, "run", ...p]);
      add([bin, "run", "--", ...p]);
    }
  }
  return [...out.values()];
}

const AGY_COMMAND = /^command\((.+)\)$/s;
const REGEX = "regex:";
const escapeRegex = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/**
 * Returns ONLY the `bwn run` twins of Antigravity's `command(<p>)` rules (spec §7, §5.5a), never the rules themselves
 * (the caller concatenates them with the originals):  for each, `command(bwn
 * run <p>)` and `command(bwn run -- <p>)`, and the same with `bwnPath`. agy matches a plain rule by token prefix, so
 * the tokens go before `<p>`. A `command(regex:<r>)` rule gets the same four with the `bwn run` tokens as literal
 * (escaped) tokens before the pattern, so the twin still compiles and `<r>` stays whole. As with Codex's prefixes,
 * there are no `--env` twins: `bwn run` takes any number of `--env` pairs and agy matches token by token, so
 * `bwn run --env T=S git push` slips past (the accepted gap). Other rules give nothing; the result is deduplicated.
 */
export function mirrorAgyRules(rules: string[], bwnPath: string): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    const p = AGY_COMMAND.exec(rule)?.[1];
    if (!p) continue;
    const re = p.startsWith(REGEX);
    for (const bin of launchers(bwnPath)) {
      const lead = re ? escapeRegex(bin) : bin;
      for (const run of [`${lead} run`, `${lead} run --`])
        out.push(`command(${re ? `${REGEX}${run} ${p.slice(REGEX.length)}` : `${run} ${p}`})`);
    }
  }
  return [...new Set(out)];
}
