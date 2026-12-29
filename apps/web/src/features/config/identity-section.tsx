import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useFieldErrors } from "@/components/forms/use-field-errors";
import {
  ColourField,
  DescriptionField,
  DisplayNameField,
  HandleField,
  ManagerField,
  StaticValue,
} from "@/features/agents/identity";
import { agentIndex, useHandle } from "@/features/agents/use-agent-index";
import { useHandleTaken } from "@/features/principals/use-handle-taken";
import { rootAgent } from "@/features/projects/agent-projects";
import { projectsOptions } from "@/features/projects/api";
import { ProjectsField } from "@/features/projects/projects-field";
import { agentsQueryOptions } from "@/features/session/api";
import { openSheetForResult, returnFocusAfterChild } from "@/features/sheets/sheet-store";
import { useArrivalTint } from "@/lib/use-arrival";
import { useChiefLock } from "./chief-lock";
import { LINK } from "./config-states";
import { IDENTITY_KEYS, type IdentityKey, type IdentityValues, identityCheck } from "./identity";
import { IDENTITY_COPY } from "./messages";
import { useConfigScope } from "./scope";
import { Section } from "./section";

/**
 * Configure's first section (spec §13.3a): display name, "Handle @dev · Change", description, manager, projects and colour, over
 * the identity slice of the page's one draft. Each field is checked as it is left; a refused save (a client check or the
 * server's "Handle taken.") puts its message on the field and moves focus there. Renders nothing outside an agent's form.
 * A Chief of Staff's handle and manager are built in (CoS spec §3.2): read-only lines, under the page's one note.
 */
export function IdentitySection({ avatarVersion }: { avatarVersion: string | null }) {
  const { identity, meta } = useConfigScope();
  const root = useRef<HTMLElement>(null);
  const taken = useHandleTaken(identity?.agentRef);
  const chief = useChiefLock() !== null;
  const values = identity?.values;
  const savedHandle = identity?.saved.handle;
  const check = (k: IdentityKey) => () => {
    if (!values) return undefined;
    const own = identityCheck(k, values);
    if (own || k !== "handle" || values.handle === savedHandle) return own;
    return taken(values.handle);
  };
  const fe = useFieldErrors<IdentityKey>({
    form: root,
    fields: IDENTITY_KEYS,
    checks: {
      displayName: check("displayName"),
      handle: check("handle"),
      description: check("description"),
      reportsTo: check("reportsTo"),
    },
  });

  // A refusal is a new object each time: its messages replace the field errors and focus the first one.
  const refused = identity?.refused ?? null;
  const server = useRef(fe.server);
  server.current = fe.server;
  useLayoutEffect(() => {
    if (refused) server.current(refused.fields);
  }, [refused]);

  if (!identity || !values) return null;
  const { readOnly } = meta;
  const busy = Boolean(identity.busy);
  const set = <K extends IdentityKey>(k: K, v: IdentityValues[K]) => {
    fe.change(k);
    identity.set(k, v);
  };

  return (
    <Section id="identity" ref={root} title={IDENTITY_COPY.title}>
      <DisplayNameField
        value={values.displayName}
        onChange={(v) => set("displayName", v)}
        onBlur={() => fe.blur("displayName")}
        error={fe.errors.displayName}
        readOnly={readOnly}
        busy={busy}
      />
      <HandleField
        mode="edit"
        original={identity.saved.handle}
        value={values.handle}
        onChange={(v) => set("handle", v)}
        onBlur={() => fe.blur("handle")}
        error={fe.errors.handle}
        readOnly={readOnly || chief}
        busy={busy}
      />
      {/* A Chief of Staff has no description: its help ("How others see it") is wrong for an agent nobody else
          messages first. */}
      {chief ? null : (
        <DescriptionField
          value={values.description}
          onChange={(v) => set("description", v)}
          onBlur={() => fe.blur("description")}
          error={fe.errors.description}
          readOnly={readOnly}
          busy={busy}
        />
      )}
      <ManagerField
        agentRef={identity.agentRef}
        value={values.reportsTo}
        onChange={(v) => set("reportsTo", v ?? "")}
        error={fe.errors.reportsTo}
        readOnly={readOnly || chief}
      />
      <AgentProjects />
      <ColourField
        agentRef={identity.agentRef}
        value={values.color}
        onChange={(v) => set("color", v)}
        avatarVersion={avatarVersion}
        error={fe.errors.color}
        readOnly={readOnly}
      />
    </Section>
  );
}

/**
 * The agent's projects, only when a live project exists: the field, or for a Chief of Staff and a spawned agent, which
 * are never assigned, a line that says what they can open.
 */
function AgentProjects() {
  const { identity, projects } = useConfigScope();
  const chief = useChiefLock() !== null;
  // The callback of a sheet that was opened renders ago sets on the draft as it is now.
  const latest = useRef(projects);
  latest.current = projects;
  // The project New project… has just made: its chip arrives with the tint.
  const tint = useArrivalTint();
  const [made, setMade] = useState<string>();
  if (!identity || !projects) return null;
  if (chief)
    return (
      <WithProjects>
        <StaticValue label="Projects" muted>
          {IDENTITY_COPY.chiefProjects}
        </StaticValue>
      </WithProjects>
    );
  if (identity.spawned)
    return (
      <WithProjects>
        <SameProjects agentRef={identity.agentRef} />
      </WithProjects>
    );
  return (
    <ProjectsField
      value={projects.value}
      onChange={projects.set}
      handle={identity.saved.handle}
      host={projects.host}
      arrived={
        made && tint.arrival
          ? { id: made, arrival: tint.arrival, onEnd: tint.onArrivedEnd }
          : undefined
      }
      onNewProject={() =>
        openSheetForResult({ kind: "add-project" }, (id) => {
          returnFocusAfterChild(() =>
            document.querySelector<HTMLElement>(`[data-picked="${CSS.escape(id)}"] button`),
          );
          // The chip is there before the sheet gives the focus back.
          flushSync(() => {
            const p = latest.current;
            if (p) p.set([...p.value, id]);
            setMade(id);
            tint.start();
          });
        })
      }
    />
  );
}

function WithProjects({ children }: { children: ReactNode }) {
  const { data } = useQuery(projectsOptions);
  return data && data.projects.length > 0 ? children : null;
}

/** "Same projects as @dev.", the persistent agent a spawned one belongs to; nothing while that isn't known. */
function SameProjects({ agentRef }: { agentRef: string }) {
  const { data } = useQuery(agentsQueryOptions);
  const agents = data && agentIndex(data);
  const agent = agents?.get(agentRef);
  const root = agents && agent && rootAgent(agents, agent);
  const handle = useHandle(root?.ref ?? "");
  if (!root) return null;
  return (
    <StaticValue label="Projects">
      {IDENTITY_COPY.sameProjects}{" "}
      <Link to="/agents/$ref/chat" params={{ ref: root.ref }} className={LINK}>
        @{handle}
      </Link>
      .
    </StaticValue>
  );
}
