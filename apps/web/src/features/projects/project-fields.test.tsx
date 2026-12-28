import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { json, type MockApi, mockApi } from "@/test/mock-api";
import { ProjectFields, type ProjectValues } from "./project-fields";

const LINE = "set when you create it, never changes.";
const PREVIEW = "GET /api/projects/folder?";

let api: MockApi;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api = mockApi({});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Host({ folder, onNameRefused }: { folder?: string; onNameRefused?: () => void }) {
  const [value, setValue] = useState<ProjectValues>({ name: "", description: "" });
  return (
    <ProjectFields
      value={value}
      onChange={setValue}
      errors={{}}
      {...(folder === undefined ? {} : { folder })}
      {...(onNameRefused ? { onNameRefused } : {})}
    />
  );
}

const name = () => screen.getByRole("textbox", { name: "Name" });
const type = (text: string) => fireEvent.change(name(), { target: { value: text } });
const pause = () => act(() => vi.advanceTimersByTimeAsync(300));
const asked = () =>
  api.calls.map((c) => new URL(c.url, "http://x").searchParams.get("name") as string);
const path = () => screen.getByText(/^shared\//);
const isStale = () => path().hasAttribute("data-stale");

/** Answers by hand, each request by the name it asked about. */
function byHand() {
  const answers = new Map<string, (r: Response) => void>();
  api.on(PREVIEW, (_, url) => {
    const about = new URL(url, "http://x").searchParams.get("name") as string;
    return new Promise((resolve) => answers.set(about, resolve));
  });
  return (about: string, folder: string) => answers.get(about)?.(json({ folder }));
}

test("the folder line describes the Name field and is no live region", () => {
  render(<Host />);
  expect(name()).toHaveAccessibleDescription(`Folder shared/… · ${LINE}`);
  expect(path().closest("[aria-live], [role=status], [role=alert]")).toBeNull();
});

test("the folder is the server's, a taken one's number included, asked once the typing pauses", async () => {
  api.on(PREVIEW, () => json({ folder: "brownie-2" }));
  render(<Host />);
  type("Br");
  await vi.advanceTimersByTimeAsync(100);
  type("Brownie");
  await pause();
  await waitFor(() =>
    expect(name()).toHaveAccessibleDescription(`Folder shared/brownie-2 · ${LINE}`),
  );
  expect(asked()).toEqual(["Brownie"]);
});

test("the last folder stays, marked as old, until the new one is in", async () => {
  const answer = byHand();
  render(<Host />);
  type("Web");
  await pause();
  answer("Web", "web");
  await waitFor(() => expect(path()).toHaveTextContent("shared/web"));
  expect(isStale()).toBe(false);
  type("Web app");
  expect(path()).toHaveTextContent("shared/web");
  expect(isStale()).toBe(true);
  await pause();
  expect(isStale()).toBe(true);
  answer("Web app", "web-app");
  await waitFor(() => expect(path()).toHaveTextContent("shared/web-app"));
  expect(isStale()).toBe(false);
});

test("an older answer never replaces a newer one", async () => {
  const answer = byHand();
  render(<Host />);
  type("Old");
  await pause();
  type("New");
  await pause();
  answer("New", "new");
  await waitFor(() => expect(path()).toHaveTextContent("shared/new"));
  answer("Old", "old");
  await pause();
  expect(path()).toHaveTextContent("shared/new");
});

test("a failed preview shows no folder, and doesn't call the name refused", async () => {
  const refused = vi.fn();
  api.on(PREVIEW, () => json({ folder: "web" }));
  render(<Host onNameRefused={refused} />);
  type("Web");
  await pause();
  await waitFor(() => expect(path()).toHaveTextContent("shared/web"));
  api.on(PREVIEW, () => json({ error: { code: "project_drive_failed", message: "No." } }, 503));
  type("Web app");
  await pause();
  await waitFor(() => expect(name()).toHaveAccessibleDescription(`Folder shared/… · ${LINE}`));
  expect(refused).not.toHaveBeenCalled();
});

test.each([
  ["double", "My  web "],
  ["no-break", "My\u00a0web"],
  ["full-width", "\u3000My\u3000web"],
])("a %s space is asked about as one ordinary space", async (_, typed) => {
  api.on(PREVIEW, () => json({ folder: "my-web" }));
  render(<Host />);
  type(typed);
  await pause();
  await waitFor(() => expect(path()).toHaveTextContent("shared/my-web"));
  expect(asked()).toEqual(["My web"]);
});

test("a name that can't be one isn't asked about", async () => {
  render(<Host />);
  type("a<b");
  await pause();
  expect(api.calls).toEqual([]);
  expect(path()).toHaveTextContent("shared/…");
});

test("an existing project's folder is the one it has, whatever its name becomes", async () => {
  render(<Host folder="brownie" />);
  type("Cocoa");
  await pause();
  expect(name()).toHaveAccessibleDescription("Folder shared/brownie");
  expect(api.calls).toEqual([]);
});

test("the description counts from 240 characters and takes a longer paste whole", () => {
  render(<Host />);
  const description = screen.getByRole("textbox", { name: "Description Optional" });
  fireEvent.change(description, { target: { value: "x".repeat(239) } });
  expect(screen.queryByText(/\/ 300/)).toBeNull();
  fireEvent.change(description, { target: { value: "x".repeat(240) } });
  expect(description).toHaveAccessibleDescription(/240 \/ 300$/);
  fireEvent.change(description, { target: { value: "x".repeat(320) } });
  expect(description).toHaveValue("x".repeat(320));
  expect(screen.getByText("320 / 300")).toBeInTheDocument();
});
