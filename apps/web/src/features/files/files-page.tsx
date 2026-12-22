import { ApiError, type RunnerView } from "@brownie/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { visibleControls } from "@/components/untrusted-text";
import { BackToAgent } from "@/features/agents/back-to-agent";
import { FileBrowser } from "@/features/files/file-browser";
import { HomeNote, HostNote, SshHostNote } from "@/features/files/home-note";
import { nameOf } from "@/features/files/paths";
import { FileRootProvider } from "@/features/files/root";
import { workspaceRoot } from "@/features/files/workspace-root";
import { agentDetailQueryOptions } from "@/features/session/api";

const isWorkspaceDeleted = (e: unknown) => e instanceof ApiError && e.code === "workspace_deleted";

export function FilesPage({ agentRef, path }: { agentRef: string; path: string }) {
  const agent = useQuery(agentDetailQueryOptions(agentRef)).data?.agent;
  const name = agent?.displayName ?? `@${agent?.handle ?? "…"}`;
  const title = path === "" ? "Files" : `${visibleControls(nameOf(path))} · Files`;
  return (
    <FileRootProvider root={workspaceRoot(agentRef)}>
      <FileBrowser
        path={path}
        header={(refresh) => (
          <PageHeader
            title="Files"
            documentTitle={`${title} · ${name}`}
            actions={refresh ?? undefined}
          />
        )}
        treeFooter={treeFooterFor(agent?.runner, agentRef)}
        lead={<BackToAgent agentRef={agentRef} handle={agent?.handle} />}
        gone={{
          when: isWorkspaceDeleted,
          render: <WorkspaceDeleted agentRef={agentRef} name={name} />,
        }}
      />
    </FileRootProvider>
  );
}

// The home note names /home/agent, which only an owned home has; a Host runner runs as the server's user, and an SSH
// Host runner as its SSH user, with an owned home under that user's.
function treeFooterFor(runner: RunnerView | null | undefined, agentRef: string) {
  const home = runner?.capabilities.home;
  if (runner && home === "owned" && !runner.capabilities.sandboxed && runner.sshUser)
    return <SshHostNote runner={runner.label} user={runner.sshUser} agentRef={agentRef} />;
  if (home === "owned") return <HomeNote />;
  if (home === "user") return <HostNote />;
  return undefined;
}

function WorkspaceDeleted({ agentRef, name }: { agentRef: string; name: string }) {
  return (
    <div className="grid max-w-xl gap-3 py-2">
      <h2 className="font-heading text-base leading-5 font-semibold tracking-[-0.01em]">
        This workspace was deleted
      </h2>
      <p className="text-[0.8125rem] leading-[1.125rem] text-muted-foreground">
        Its files are no longer on this host.
      </p>
      <Button asChild variant="outline" size="sm" className="w-fit">
        <Link to="/agents/$ref/chat" params={{ ref: agentRef }}>
          Back to {name}
        </Link>
      </Button>
    </div>
  );
}
