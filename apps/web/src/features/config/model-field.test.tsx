import { MODEL_MSG } from "@brownie/shared";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { installInputModality } from "@/lib/input-modality";
import { DraftHarness, ScopeHarness } from "@/test/config-harness";
import { CONFIG_FIELD_MSG } from "./messages";
import { ModelField } from "./model-field";
import { ConfigFormScope } from "./scope";

const MODELS = ["opus", "sonnet", "haiku", "claude-opus-5-5"].map((id) => ({ id }));

let off = () => {};
beforeEach(() => {
  off = installInputModality();
});
afterEach(() => off());

const trigger = () => screen.getByRole("combobox", { name: "Model" });
async function pick(name: string) {
  await userEvent.click(trigger());
  await userEvent.click(await screen.findByRole("option", { name }));
}

test("with an unset label (a profile's): it comes first, then the models and Custom", async () => {
  render(
    <ScopeHarness>
      <ModelField unsetLabel="Claude Code default" models={MODELS} />
    </ScopeHarness>,
  );
  expect(trigger()).toHaveTextContent("Claude Code default");
  await userEvent.click(trigger());
  const box = await screen.findByRole("listbox");
  expect(
    within(box)
      .getAllByRole("option")
      .map((o) => o.textContent),
  ).toEqual(["Claude Code default", "opus", "sonnet", "haiku", "claude-opus-5-5", "Custom…"]);
});

test("without an unset label (a run-settings row) there is no unset item, and an unset model shows nothing", async () => {
  render(
    <ScopeHarness>
      <ModelField models={MODELS} />
    </ScopeHarness>,
  );
  expect(trigger()).toHaveTextContent("");
  await userEvent.click(trigger());
  const box = await screen.findByRole("listbox");
  expect(within(box).getAllByRole("option")[0]).toHaveTextContent("opus");
});

test("a disabled reason disables the field and is its help", () => {
  render(
    <ScopeHarness disabledReason="Choose a profile first">
      <ModelField unsetLabel="Claude Code default" models={MODELS} />
    </ScopeHarness>,
  );
  expect(trigger()).toBeDisabled();
  expect(trigger()).toHaveAccessibleDescription("Choose a profile first");
});

test("picking a model writes it into agent.yaml; the unset item removes it", async () => {
  const onYaml = vi.fn();
  render(
    <ScopeHarness yaml={{ runner: "this-machine-docker" }} onYaml={onYaml}>
      <ModelField unsetLabel="Claude Code default" models={MODELS} />
    </ScopeHarness>,
  );
  await pick("opus");
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker", model: "opus" });
  await pick("Claude Code default");
  expect(onYaml).toHaveBeenLastCalledWith({ runner: "this-machine-docker" });
});

test("Custom reveals a focused input checked by the model schema", async () => {
  const onYaml = vi.fn();
  render(
    <ScopeHarness onYaml={onYaml}>
      <ModelField models={MODELS} />
    </ScopeHarness>,
  );
  await pick("Custom…");
  const input = screen.getByRole("textbox", { name: "Custom model" });
  expect(input).toHaveFocus();
  expect(screen.getByText(MODEL_MSG.chars)).toBeInTheDocument();
  await userEvent.type(input, "my model");
  expect(onYaml).toHaveBeenLastCalledWith({ model: "my model" });
  await userEvent.tab();
  expect(input).toHaveAttribute("aria-invalid", "true");
  expect(document.getElementById("field-model-custom-error")).toHaveAttribute("data-shown");
  await userEvent.clear(input);
  expect(onYaml).toHaveBeenLastCalledWith({});
});

test("a stored model that isn't listed shows as Custom with its value", () => {
  render(
    <ScopeHarness yaml={{ model: "claude-opus-5-5[1m]" }}>
      <ModelField models={MODELS} />
    </ScopeHarness>,
  );
  expect(trigger()).toHaveTextContent("Custom…");
  expect(screen.getByRole("textbox", { name: "Custom model" })).toHaveValue("claude-opus-5-5[1m]");
});

test("a wrongly typed model reads 'Edit this in its file tab.' and jumps there", async () => {
  const onShowRaw = vi.fn();
  render(
    <ScopeHarness yaml={{ model: 5 }} onShowRaw={onShowRaw}>
      <ModelField models={MODELS} />
    </ScopeHarness>,
  );
  expect(screen.getByText(CONFIG_FIELD_MSG.editInRaw)).toBeInTheDocument();
  expect(screen.queryByRole("combobox")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show in file" }));
  expect(onShowRaw).toHaveBeenCalledWith({ path: "yaml.model" });
});

test("a server issue on agent.yaml's model lands on the field", () => {
  render(
    <ScopeHarness
      yaml={{ model: "opus" }}
      issues={[
        { severity: "error", file: "agent.yaml", path: "model", message: "Not a model here." },
      ]}
    >
      <ModelField models={MODELS} />
    </ScopeHarness>,
  );
  expect(document.getElementById("field-model-error")).toHaveTextContent("Not a model here.");
});

/** The field beside two outside edits of the same draft: a raw edit of the model, and Discard. */
function Outside() {
  return (
    <DraftHarness>
      {(d) => (
        <>
          <button
            type="button"
            onClick={() => d.actions.setYaml((y) => ({ ...y, model: "haiku" }))}
          >
            Raw edit
          </button>
          <button type="button" onClick={d.actions.discard}>
            Discard
          </button>
          <ConfigFormScope {...d}>
            <ModelField unsetLabel="Claude Code default" models={MODELS} />
          </ConfigFormScope>
        </>
      )}
    </DraftHarness>
  );
}

test("Custom closes when the model changes from outside (a raw edit, a Discard)", async () => {
  render(<Outside />);
  await pick("Custom…");
  await userEvent.type(screen.getByRole("textbox", { name: "Custom model" }), "x");
  await userEvent.click(screen.getByRole("button", { name: "Raw edit" }));
  expect(screen.queryByRole("textbox", { name: "Custom model" })).toBeNull();
  expect(trigger()).toHaveTextContent("haiku");
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  // Opened while unset with nothing typed, then the draft is discarded: the model is the same, Custom still closes.
  await pick("Custom…");
  await userEvent.click(screen.getByRole("button", { name: "Raw edit" }));
  await userEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.queryByRole("textbox", { name: "Custom model" })).toBeNull();
  expect(trigger()).toHaveTextContent("Claude Code default");
});

test("typing a listed value in Custom keeps Custom open", async () => {
  render(<Outside />);
  await pick("Custom…");
  await userEvent.type(screen.getByRole("textbox", { name: "Custom model" }), "opus");
  expect(screen.getByRole("textbox", { name: "Custom model" })).toHaveValue("opus");
  expect(trigger()).toHaveTextContent("Custom…");
});

/** A read-only value: its label (a term) and the text beside it. */
const staticValue = (label: string) =>
  screen.getByText(label, { selector: "dt" }).nextElementSibling as HTMLElement;

test("read-only page: the model is text, with no select and no custom input", () => {
  const { unmount } = render(
    <ScopeHarness yaml={{ model: "my-model" }} readOnly>
      <ModelField models={MODELS} />
    </ScopeHarness>,
  );
  expect(staticValue("Model")).toHaveTextContent("my-model");
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  unmount();
  render(
    <ScopeHarness readOnly>
      <ModelField unsetLabel="Claude Code default" models={MODELS} />
    </ScopeHarness>,
  );
  expect(staticValue("Model")).toHaveTextContent("Claude Code default");
});
