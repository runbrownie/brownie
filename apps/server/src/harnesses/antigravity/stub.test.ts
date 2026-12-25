import { HARNESS_NOT_INSTALLED } from "@brownie/shared";
import { expect, test } from "vitest";
import { createAntigravityStubAdapter } from "./stub.ts";

const adapter = () => createAntigravityStubAdapter({ host: "agy", docker: "/usr/local/bin/agy" });

test("an Antigravity start refuses: the harness isn't installed until its adapter lands", () => {
  expect(() => adapter().driver.start({} as never, {} as never)).toThrow(
    "Antigravity isn't installed on this server.",
  );
  expect(HARNESS_NOT_INSTALLED("Antigravity")).toBe("Antigravity isn't installed on this server.");
});

test("the stub names agy's binary, image label and process folder", () => {
  const a = adapter();
  expect(a.id).toBe("antigravity");
  expect(a.label).toBe("Antigravity");
  expect(a.binary).toEqual({
    name: "agy",
    host: "agy",
    docker: "/usr/local/bin/agy",
    imageLabel: "io.brownie.agy.version",
  });
  expect(a.processDir("/w", "s1", false)).toBe("/w/.agy-home-s1");
});
