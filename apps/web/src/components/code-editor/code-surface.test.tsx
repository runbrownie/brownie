import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { CodeSurface } from "./code-surface";

// The editor's chunk never arrives: the surface stays on its textarea.
vi.mock("./code-editor", () => new Promise(() => {}));

const surface = (lineSeparator?: string, onChange = () => {}) => (
  <CodeSurface
    id="e"
    label="file"
    labelledBy="n"
    language={{ fileName: "a.txt" }}
    value={"a\r\nb"}
    onChange={onChange}
    fileKey="a.txt"
    states={new Map()}
    diagnostics={[]}
    lineSeparator={lineSeparator}
  />
);

test("a file with CRLF endings can't be typed into before the editor loads", () => {
  render(surface("\r\n"));
  expect(screen.getByRole("textbox", { name: "file" })).toHaveAttribute("readonly");
});

test("a file with LF endings can be typed into before the editor loads", () => {
  render(surface());
  expect(screen.getByRole("textbox", { name: "file" })).not.toHaveAttribute("readonly");
});

test("before the editor loads, Tab changes nothing in a read-only file and leaves the field", async () => {
  const onChange = vi.fn();
  render(surface("\r\n", onChange));
  const field = screen.getByRole("textbox", { name: "file" });
  await userEvent.click(field);
  await userEvent.tab();
  expect(onChange).not.toHaveBeenCalled();
  expect(field).not.toHaveFocus();
});
