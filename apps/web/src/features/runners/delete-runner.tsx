import { ApiError, type RunnerDetail } from "@brownie/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Fragment, type ReactNode, useId, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { linkClass, monoClass, smallClass } from "@/features/settings/shared";
import { deleteRunner, runnerQueryKey, runnersQueryOptions } from "./api";
import { RUNNER_PAGE_COPY as COPY } from "./messages";
import { NoBreakCodeText, NoBreakHyphens } from "./runner-notice";

type Names = Pick<
  RunnerDetail,
  "name" | "label" | "agents" | "chiefsOfStaff" | "profiles" | "kits"
>;

/**
 * The runner page's Delete (design B5, CPO clarification 9): held (`aria-disabled`, focusable) and described by what
 * names the runner while anything does; otherwise a confirm, because the runner's SSH key is destroyed. A 409 (something
 * named it since the page loaded) reloads the page's lists, which then hold the button in the page's own words.
 */
export function DeleteRunner({ runner }: { runner: Names }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const reasonId = useId();
  const [open, setOpen] = useState(false);
  const counts = {
    // `agents.total` is the agents the viewer can see; hidden Chiefs of Staff count among them.
    agents: runner.agents.total + (runner.chiefsOfStaff?.length ?? 0),
    profiles: runner.profiles.length,
    kits: runner.kits.length,
  };
  const held = counts.agents + counts.profiles + counts.kits > 0;

  async function confirm() {
    try {
      await deleteRunner(runner.name);
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "runner_in_use")) throw err;
      await qc.invalidateQueries({ queryKey: runnerQueryKey(runner.name), exact: true });
      return;
    }
    qc.removeQueries({ queryKey: runnerQueryKey(runner.name), exact: true });
    await qc.invalidateQueries({ queryKey: runnersQueryOptions.queryKey, exact: true });
    await navigate({ to: "/settings/runners" });
  }

  return (
    <div className="grid gap-2">
      <Button
        variant="outline"
        className="w-fit"
        aria-disabled={held || undefined}
        aria-describedby={held ? reasonId : undefined}
        onClick={() => !held && setOpen(true)}
      >
        {COPY.deleteAction}
      </Button>
      {held && (
        <div
          id={reasonId}
          className={`${smallClass} grid gap-1 text-muted-foreground [overflow-wrap:anywhere]`}
        >
          <p>
            <NoBreakHyphens>{COPY.deleteHeld(runner.label, counts)}</NoBreakHyphens>
          </p>
          <UsedBy runner={runner} />
        </div>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={<NoBreakHyphens>{COPY.deleteTitle(runner.label)}</NoBreakHyphens>}
        body={<NoBreakCodeText text={COPY.deleteBody(runner.label)} />}
        confirmLabel={COPY.deleteConfirm(runner.label)}
        pendingLabel={COPY.deleting}
        onConfirm={confirm}
      />
    </div>
  );
}

/** What names the runner, as links on one line grouped by kind: "Agents @atlas, @orion · Profile researcher · Kit acme". */
function UsedBy({ runner }: { runner: Names }) {
  const groups: {
    key: string;
    one: string;
    many: string;
    nodes: { key: string; node: ReactNode }[];
  }[] = [
    {
      key: "agent",
      one: "Agent",
      many: "Agents",
      nodes: [
        ...runner.agents.items.map((a) => ({
          key: `a:${a.ref}`,
          node: (
            <Link
              to="/agents/$ref/chat"
              params={{ ref: a.ref }}
              className={`${monoClass} ${linkClass}`}
            >
              @{a.handle}
            </Link>
          ),
        })),
        ...(runner.chiefsOfStaff ?? []).map((label) => ({ key: `c:${label}`, node: <>{label}</> })),
      ],
    },
    {
      key: "profile",
      one: "Profile",
      many: "Profiles",
      nodes: runner.profiles.map((p) => ({
        key: p,
        node: (
          <Link to="/profiles/$name" params={{ name: p }} className={linkClass}>
            {p}
          </Link>
        ),
      })),
    },
    {
      key: "kit",
      one: "Kit",
      many: "Kits",
      nodes: runner.kits.map((k) => ({
        key: k,
        node: (
          <Link to="/kits/$name" params={{ name: k }} className={linkClass}>
            {k}
          </Link>
        ),
      })),
    },
  ].filter((g) => g.nodes.length > 0);
  return (
    <p>
      {groups.map((g, gi) => (
        <Fragment key={g.key}>
          {gi > 0 && " · "}
          {g.nodes.length === 1 ? g.one : g.many}{" "}
          {g.nodes.map((n, i) => (
            <Fragment key={n.key}>
              {i > 0 && ", "}
              {n.node}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </p>
  );
}
