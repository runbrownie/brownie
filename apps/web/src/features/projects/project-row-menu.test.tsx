import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { fakeMatchMedia } from "@/test/fake-match-media";
import { ProjectRowMenu } from "./project-row-menu";

beforeEach(() => fakeMatchMedia.install(false));

test("a menu that closed because a change was sent stays closed once that has ended", async () => {
  const menu = (held: boolean) => (
    <ProjectRowMenu
      name="Brownie"
      archived={false}
      held={held}
      onArchive={vi.fn()}
      onRestore={vi.fn()}
    />
  );
  const { rerender } = render(menu(false));
  await userEvent.click(screen.getByRole("button", { name: "Actions for Brownie" }));
  expect(await screen.findByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
  rerender(menu(true));
  expect(screen.queryByRole("menuitem")).toBeNull();
  rerender(menu(false));
  expect(screen.queryByRole("menuitem")).toBeNull();
});
