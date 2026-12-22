import type { HarnessId, ProfileIssue } from "@brownie/shared";
import { Fragment, memo, type ReactNode, useId, useMemo } from "react";
import { IssueIcon, sortIssues } from "@/components/code-editor/issue-list";
import { CodeText } from "@/components/code-text";
import { Button } from "@/components/ui/button";
import { BrowserSection } from "./browser-section";
import { BuiltIn, type ChiefLock, ChiefLockContext } from "./chief-lock";
import { DockerSection } from "./docker-section";
import { EnvironmentSection } from "./environment-section";
import { IdentitySection } from "./identity-section";
import { KitsSection } from "./kits-section";
import { McpSection } from "./mcp-section";
import { CONFIG_COPY } from "./messages";
import { PermissionsSection } from "./permissions-section";
import { PersonaSection } from "./persona-section";
import { ProjectsSection } from "./projects-section";
import { RunSettingsSection } from "./run-settings-section";
import { type ConfigFormProps, ConfigFormScope, issueOwner, type RawTarget } from "./scope";
import { SkillsSection } from "./skills-section";
import { SpawningSection } from "./spawning-section";

export type { ConfigFormProps, RawTarget } from "./scope";

/**
 * The provider and the issues no field owns, listed once at the top with a way into the file's raw tab. Every field
 * owns its issues by file and path (the scope maps them), so each issue shows somewhere. Each form (the agent's here,
 * the profile's in `features/profiles`) is this shell around its own sections.
 */
export function ConfigFormShell({ children, ...props }: ConfigFormProps & { children: ReactNode }) {
  const { issues } = props.state;
  const { profileFields } = props;
  const unmapped = useMemo(
    () => sortIssues(issues.filter((i) => issueOwner(i, profileFields) === null)),
    [issues, profileFields],
  );
  return (
    <ConfigFormScope {...props}>
      {unmapped.length > 0 ? <IssuesBlock issues={unmapped} onShowRaw={props.onShowRaw} /> : null}
      {children}
    </ConfigFormScope>
  );
}

/**
 * An agent's Configuration form (spec §13.3, §13.3a): Identity, Run settings, Kits, its capability sections, the
 * Browser setting (humans only, browser spec §8.7), then
 * permissions, persona and spawning, over the one draft of its identity and config files (`useAgentConfigDraft`), shared
 * with the raw tabs. Every edit is a draft change. `avatarVersion`: the agent's own avatar.svg, which takes the colour's place.
 */
export function AgentConfigForm({
  avatarVersion = null,
  harness,
  chief = null,
  ...props
}: ConfigFormProps & {
  avatarVersion?: string | null;
  /** The agent's harness (its summary's): null when agent.yaml can't be read. */
  harness: HarnessId | null;
  /**
   * A Chief of Staff's form (CoS spec §3.4, §8): its identity, model, effort, credential and kits stay editable; every
   * other section is built in, read-only lines under the page's one note, and Run settings locks its runner, image and warm window.
   */
  chief?: ChiefLock | null;
}) {
  const Locked = chief ? BuiltIn : Fragment;
  return (
    <ChiefLockContext value={chief}>
      <ConfigFormShell {...props}>
        <IdentitySection avatarVersion={avatarVersion} />
        <RunSettingsSection harness={harness} />
        <KitsSection />
        <Locked>
          <EnvironmentSection />
        </Locked>
        <Locked>
          <McpSection />
        </Locked>
        <Locked>
          <SkillsSection />
        </Locked>
        <Locked>
          <ProjectsSection />
        </Locked>
        <Locked>
          <BrowserSection />
        </Locked>
        <Locked>
          <DockerSection />
        </Locked>
        <Locked>
          <PermissionsSection harness={harness} />
        </Locked>
        <Locked>
          <PersonaSection />
        </Locked>
        <Locked>
          <SpawningSection />
        </Locked>
      </ConfigFormShell>
    </ChiefLockContext>
  );
}

const IssuesBlock = memo(function IssuesBlock({
  issues,
  onShowRaw,
}: {
  issues: readonly ProfileIssue[];
  onShowRaw?: (at: RawTarget) => void;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className="grid gap-2 rounded-lg border border-border bg-card p-3"
    >
      <h2 id={id} className="text-[0.8125rem] font-medium">
        {CONFIG_COPY.issuesHeading}
      </h2>
      <ul className="grid gap-1.5">
        {issues.map((i, n) => {
          const msgId = `${id}-${n}`;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a list that is replaced as a whole
            <li key={n} className="flex items-start gap-2 text-sm leading-5">
              <IssueIcon severity={i.severity} />
              <span id={msgId} className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="sr-only">{i.severity === "error" ? "Error: " : "Warning: "}</span>
                <CodeText text={i.message} />
                {i.path ? (
                  <span className="ml-1.5 font-mono text-[0.8125rem] text-muted-foreground">
                    {i.path}
                  </span>
                ) : null}
              </span>
              {onShowRaw ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-describedby={msgId}
                  onClick={() =>
                    onShowRaw({
                      file: i.file,
                      ...(i.path !== undefined ? { path: i.path } : {}),
                      ...(i.line !== undefined ? { line: i.line } : {}),
                    })
                  }
                >
                  {CONFIG_COPY.showInRaw}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
});
