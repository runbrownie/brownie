/**
 * `<gemini dir>/antigravity-cli/settings.json` (spec §7): the config's deny rules as stored, and `modelProvider` when
 * the agent runs on a Gemini API key. Read-only for the agent.
 */
export function agySettingsJson(o: { deny: string[]; apiKey: boolean }): string {
  return `${JSON.stringify({
    permissions: { deny: o.deny },
    ...(o.apiKey ? { modelProvider: "gemini" } : {}),
  })}\n`;
}
