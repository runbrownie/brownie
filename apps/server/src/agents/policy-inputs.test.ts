import { expect, test } from "vitest";
import { thisMachineTestRunners } from "../runners/testing/this-machine.ts";
import { PolicyInputs } from "./policy-inputs.ts";

const policy = new PolicyInputs({ runners: thisMachineTestRunners() });

test("sandboxedOf reads the named runner's capability: Docker is sandboxed, Host is not", () => {
  expect(policy.sandboxedOf("this-machine-docker")).toBe(true);
  expect(policy.sandboxedOf("this-machine-host")).toBe(false);
});

test("sandboxedOf fails closed on a name that isn't a live runner, or isn't a name", () => {
  expect(policy.sandboxedOf("podman")).toBe(false);
  expect(policy.sandboxedOf(7)).toBe(false);
});

test("sandboxedOf doesn't judge a runner that isn't named", () => {
  expect(policy.sandboxedOf(undefined)).toBe(true);
  expect(policy.sandboxedOf(null)).toBe(true);
});
