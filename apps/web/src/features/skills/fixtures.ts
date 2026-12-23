import type { SkillGroupsResponse } from "@brownie/shared";

type Group = SkillGroupsResponse["groups"][number];
type Skill = Group["skills"][number];
type SourceSummary = Extract<Group, { kind: "source" }>["source"];

export const skill = (name: string, o: Partial<Skill> = {}): Skill => ({
  name,
  description: `${name} description`,
  state: "ok",
  usedBy: { kits: 0, profiles: 0, agents: 0 },
  ...o,
});

export const source = (id: string, o: Partial<SourceSummary> = {}): SourceSummary => ({
  id,
  kind: "github",
  path: null,
  repo: `acme/${id}`,
  subpath: null,
  branch: "main",
  pin: "0123456789abcdef0123456789abcdef01234567",
  state: "ready",
  skillCount: 1,
  since: null,
  checking: null,
  update: false,
  checkFailed: false,
  oneSkill: null,
  ...o,
});

export const sourceGroup = (s: SourceSummary, skills: Skill[]): Group => ({
  group: `source:${s.id}`,
  kind: "source",
  source: s,
  skills,
});

export const hostGroup = (skills: Skill[] = []): Group => ({ group: "host", kind: "host", skills });

export const library = (groups: Group[], hostDir = "/home/me/.claude"): SkillGroupsResponse => ({
  hostDir,
  groups,
});
