import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, expect, test } from "vitest";
import { HeaderName, PageHeader } from "@/components/page-header";
import { SidebarProvider } from "@/components/ui/sidebar";
import { StatusBadge } from "@/features/session/status-badge";
import { createQueryClient } from "@/lib/query-client";
import { fakeMatchMedia } from "@/test/fake-match-media";

beforeEach(() => {
  fakeMatchMedia.install(false);
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider>
);

const NAME = "a-40-character-profile-name-xxxxxxxxxxxxx";
const META = "dev-001-0123456789abcdef";

function setup(titleFromData: boolean) {
  render(
    <SidebarProvider>
      <PageHeader
        title={NAME}
        titleFromData={titleFromData}
        meta={
          <>
            <StatusBadge status="errored" size="short" />
            <HeaderName value={META} />
          </>
        }
        actions={<button type="button">Delete</button>}
      />
    </SidebarProvider>,
    { wrapper },
  );
  const h1 = screen.getByRole("heading", { level: 1 });
  return { h1, header: h1.closest("header") as HTMLElement };
}

test("a data title truncates to a floor; meta, badge, handle and actions follow the give-way order", () => {
  const { h1 } = setup(true);
  expect(h1).toHaveAttribute("title", NAME);
  expect(screen.getByText("Errored")).toBeInTheDocument();
  expect(screen.getByText(META)).toHaveAttribute("title", META);
  expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
});

test("a static title never shrinks and has no title attribute", () => {
  const { h1 } = setup(false);
  expect(h1).not.toHaveAttribute("title");
});

test("the title takes its direction from its own words, so a cut Arabic name keeps its start", () => {
  render(
    <SidebarProvider>
      <PageHeader title="مشروع إطلاق المنتج الجديد" titleFromData />
    </SidebarProvider>,
    { wrapper },
  );
  expect(screen.getByRole("heading", { level: 1 })).toHaveAttribute("dir", "auto");
});

test("a truncating custom heading keeps its full value in title", () => {
  render(
    <SidebarProvider>
      <PageHeader title={META} heading={<span className="font-mono">{META}</span>} />
    </SidebarProvider>,
    { wrapper },
  );
  const h1 = screen.getByRole("heading", { level: 1 });
  expect(h1).toHaveAttribute("title", META);
});

// Archivo's space is 0.1875em (3px at 16px; Geist's is 4px) and the −0.01em tracking takes a little more, so a word
// space in the title nearly vanished ("Devtoast1"). The h1 keeps DESIGN.md's tracking and adds a word gap back.
test("the header title keeps its word spaces", async () => {
  const { AgentName } = await import("@/features/agents/agent-tree");
  render(
    <SidebarProvider>
      <PageHeader
        title="Dev · 2"
        titleFromData
        heading={
          <AgentName
            agent={{ displayName: "Dev toast · 2", kind: "session", session: undefined }}
          />
        }
      />
    </SidebarProvider>,
    { wrapper },
  );
  const h1 = screen.getByRole("heading", { level: 1 });
  expect(h1).toHaveClass("tracking-[-0.01em]", "font-heading", "text-base");
  // The word spacing comes from the font-heading utility, not a class on the title.
  expect(h1.className).not.toMatch(/word-spacing/);
  // The words keep their spaces: the head ends with one (preserved, so it survives the flex item), the dot follows it.
  const [head, tail] = [...h1.querySelectorAll<HTMLElement>('span[aria-hidden="true"]')];
  expect(head?.textContent).toBe("Dev toast ");
  expect(head).toHaveClass("whitespace-pre");
  expect(tail?.textContent).toBe("· 2");
  expect(tail).toHaveClass("whitespace-pre");
  expect(h1.textContent).toContain("Dev toast · 2");
});
