import type { AnyEvent } from "@brownie/shared";
import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { CompactionMarker } from "./compaction-marker";

type Compacted = Extract<AnyEvent, { type: "compacted" }>;
const marker = (event: Omit<Compacted, "type">) =>
  render(<CompactionMarker event={{ type: "compacted", ...event }} rowProps={{}} />);

test("with both sizes: Compacted (manual) · 120k → 30.0k tokens", () => {
  marker({ trigger: "manual", preTokens: 120_000, postTokens: 30_000 });
  expect(screen.getByText("Compacted (manual) · 120k → 30.0k tokens")).toBeInTheDocument();
});

test("with no sizes (Antigravity, D36): Compacted (manual) only, never 0 → 0", () => {
  const { container } = marker({ trigger: "manual" });
  expect(screen.getByText("Compacted (manual)")).toBeInTheDocument();
  expect(container.textContent).not.toMatch(/→|tokens/);
});

test("a size that didn't fall shows no figures", () => {
  const { container } = marker({ trigger: "auto", preTokens: 30_000, postTokens: 31_000 });
  expect(screen.getByText("Compacted (auto)")).toBeInTheDocument();
  expect(container.textContent).not.toMatch(/→|tokens/);
});
