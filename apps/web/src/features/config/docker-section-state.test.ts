import { expect, test } from "vitest";
import { type DockerSectionInput, dockerSectionState } from "./docker-section-state";
import { DOCKER_SETTING_COPY as COPY } from "./messages";

const base: DockerSectionInput = {
  draftSandboxed: true,
  savedOn: false,
  draftOn: false,
  sysbox: "present",
  runnerLabel: "gpu-box",
};

/** The control and note the section shows: what a human reads, not how it is derived. */
const shown = (i: Partial<DockerSectionInput>) => {
  const s = dockerSectionState({ ...base, ...i });
  return { control: s.control, text: s.note?.text, tone: s.note?.tone, link: s.note?.link };
};

test.each<[string, Partial<DockerSectionInput>, ReturnType<typeof shown>]>([
  [
    "Docker, no Sysbox, off: a held checkbox with the reason and a docs link",
    { sysbox: "absent" },
    { control: "held", text: "Needs Sysbox on gpu-box.", tone: "muted", link: "docs" },
  ],
  [
    "Docker, no Sysbox, on: an enabled checkbox with the warning",
    { sysbox: "absent", draftOn: true },
    { control: "checkbox", text: COPY.noSysbox, tone: "warning", link: undefined },
  ],
  [
    "Docker, Sysbox present, off: an enabled checkbox with its description",
    {},
    { control: "checkbox", text: COPY.note, tone: "help", link: undefined },
  ],
  [
    "Docker, Sysbox unknown, off: an enabled checkbox that makes no claim",
    { sysbox: "unknown" },
    { control: "checkbox", text: COPY.note, tone: "help", link: undefined },
  ],
  [
    "Docker, Sysbox unknown, on: the couldn't-check warning",
    { sysbox: "unknown", draftOn: true },
    { control: "checkbox", text: COPY.couldntCheck, tone: "warning", link: undefined },
  ],
  [
    "Docker, Sysbox present, on: the description",
    { draftOn: true },
    { control: "checkbox", text: COPY.note, tone: "help", link: undefined },
  ],
  [
    "not sandboxed, off: a read-only line with the unsandboxed note",
    { draftSandboxed: false },
    { control: "readonly", text: COPY.unsandboxedOff, tone: "muted", link: undefined },
  ],
  [
    "not sandboxed, on: an enabled checkbox ignored on Host runners",
    { draftSandboxed: false, draftOn: true },
    { control: "checkbox", text: COPY.unsandboxedOn, tone: "muted", link: undefined },
  ],
])("%s", (_name, input, expected) => {
  expect(shown(input)).toEqual(expected);
});

test.each<[string, Partial<DockerSectionInput>, ReturnType<typeof shown>]>([
  [
    "saved on and drafted off, Docker with no Sysbox: an enabled checkbox with the turning-off note",
    { savedOn: true, sysbox: "absent" },
    { control: "checkbox", text: COPY.turningOff("the agent"), tone: "help", link: undefined },
  ],
  [
    "saved on and drafted off, not sandboxed: an enabled checkbox with the turning-off note, not the read-only line",
    { savedOn: true, draftSandboxed: false },
    { control: "checkbox", text: COPY.turningOff("the agent"), tone: "help", link: undefined },
  ],
  [
    "saved off and drafted on, Docker with no Sysbox: the warning, an enabled checkbox",
    { draftOn: true, sysbox: "absent" },
    { control: "checkbox", text: COPY.noSysbox, tone: "warning", link: undefined },
  ],
  [
    "saved on and drafted on, not sandboxed: the unsandboxed note, not the turning-off note",
    { savedOn: true, draftOn: true, draftSandboxed: false },
    { control: "checkbox", text: COPY.unsandboxedOn, tone: "muted", link: undefined },
  ],
])("draft against saved: %s", (_name, input, expected) => {
  expect(shown(input)).toEqual(expected);
});

test.each<[string, Partial<DockerSectionInput>, string]>([
  [
    "no Sysbox wins over a failed start",
    { draftOn: true, sysbox: "absent", issue: "failed" },
    COPY.noSysbox,
  ],
  [
    "couldn't check wins over a missing Docker Engine",
    { draftOn: true, sysbox: "unknown", issue: "no_engine" },
    COPY.couldntCheck,
  ],
  [
    "a missing Docker Engine at the last start",
    { draftOn: true, issue: "no_engine" },
    COPY.noEngine,
  ],
  ["a failed start shows its own warning", { draftOn: true, issue: "failed" }, COPY.didntStart],
  [
    "the last start's failure is not a warning once the setting is off",
    { issue: "failed" },
    COPY.note,
  ],
  [
    "the last start's failure is not a warning while an unsandboxed runner ignores the setting",
    { draftSandboxed: false, draftOn: true, issue: "failed" },
    COPY.unsandboxedOn,
  ],
])("a fallback warning: %s", (_name, input, text) => {
  expect(shown(input).text).toBe(text);
});

test.each<[string, Partial<DockerSectionInput>, string]>([
  [
    "an error from the form beats every other note",
    { draftOn: true, sysbox: "absent", error: "Not a yes or no." },
    "Not a yes or no.",
  ],
  [
    "a server warning beats the fallback warnings",
    { draftOn: true, sysbox: "absent", warning: "Check the host." },
    "Check the host.",
  ],
])("the note priority: %s", (_name, input, text) => {
  expect(shown(input).text).toBe(text);
});
