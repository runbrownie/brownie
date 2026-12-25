import { expect, test } from "vitest";
import { movedDefaultTag } from "./image-tag.ts";

const BASE = "ghcr.io/runbrownie/brownie/base";

test.each([
  [`${BASE}:0.0.4`, `${BASE}:0.0.5`, "0.0.5"],
  [`${BASE}:0.0.5`, `${BASE}:main`, "main"],
  ["localhost:5000/base:1", "localhost:5000/base:2", "2"],
  [`${BASE}:0.0.5`, `${BASE}:0.0.5`, undefined],
  [`${BASE}:0.0.5`, "ghcr.io/runbrownie/brownie/browser:0.0.5", undefined],
  ["localhost:5000/base", "localhost:5000/base:2", "2"],
  [`${BASE}@sha256:abc`, `${BASE}:0.0.5`, "0.0.5"],
  [`${BASE}:0.0.5`, `${BASE}@sha256:abc`, undefined],
])("the move from %s to %s is %s", (from, to, tag) => {
  expect(movedDefaultTag(from, to)).toBe(tag);
});
