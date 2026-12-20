import { afterAll, beforeAll, expect, test } from "vitest";
import { exportBundle } from "../config-docs/export.ts";
import { fileHash } from "../profiles/profile-index.ts";
import { profileDoc, writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";

/** Spec §13.1: a Codex profile's `runner: this-machine-host` needs the human's acknowledgement, and it is never stored. */
const ACK = "Running Codex on a Host runner needs your explicit acknowledgement.";
const HUMAN_ONLY = "Only a human can run Codex on a Host runner.";
const yaml = (runtime: string) =>
  `display_name: Cx\ndescription: d\nharness: codex\nrunner: ${runtime === "local" ? "this-machine-host" : "this-machine-docker"}\n`;

let h: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;
const write = (n: string, runtime: string, harness = "codex") =>
  writeProfileFiles(h.app.db, h.home, n, {
    "profile.yaml": yaml(runtime).replace("harness: codex", `harness: ${harness}`),
    "AGENTS.md": "# Cx\n",
  });
const stored = async (n: string) => (await profileDoc(h.app.db, n, "profile.yaml"))?.content;

beforeAll(async () => {
  h = await makeTestApp();
  cookie = (await h.signUpUser({ handle: "or" })).cookie;
});
afterAll(() => h.close());

const putFile = (n: string, content: string, baseHash: string | null, extra: object = {}) =>
  h.app.inject({
    method: "PUT",
    url: `/api/profiles/${n}/files/profile.yaml`,
    headers: { cookie },
    payload: { content, baseHash, ...extra },
  });
const hashOf = async (n: string) => {
  await h.app.profiles.scanOne(n);
  return (await h.app.profiles.readConfig(n)).hashes["profile.yaml"] as string;
};

test("a raw edit switching a Codex profile to local needs it; later edits that keep local don't", async () => {
  await write("cx-raw", "docker");
  const refused = await putFile("cx-raw", yaml("local"), await hashOf("cx-raw"));
  expect(refused.statusCode).toBe(400);
  expect(refused.body).toContain(ACK);
  expect(await stored("cx-raw")).toContain("runner: this-machine-docker");

  const ok = await putFile("cx-raw", yaml("local"), await hashOf("cx-raw"), {
    acknowledgedRisk: "codex-local",
  });
  expect(ok.statusCode).toBe(200);
  expect(await stored("cx-raw")).not.toMatch(/acknowledged|codex-local/);

  const again = await putFile("cx-raw", `${yaml("local")}model: x\n`, await hashOf("cx-raw"));
  expect(again.statusCode).toBe(200);
  const back = await putFile("cx-raw", yaml("docker"), await hashOf("cx-raw"));
  expect(back.statusCode).toBe(200);
});

test("the form save (PUT config) asks the same, and Claude Code profiles ask for nothing", async () => {
  await write("cx-form", "docker");
  await h.app.profiles.scanOne("cx-form");
  const cfg = (
    await h.app.inject({ method: "GET", url: "/api/profiles/cx-form/config", headers: { cookie } })
  ).json();
  const put = (doc: object, extra: object = {}) =>
    h.app.inject({
      method: "PUT",
      url: "/api/profiles/cx-form/config",
      headers: { cookie },
      payload: { doc, baseHashes: cfg.hashes, ...extra },
    });
  const local = { ...cfg.doc, yaml: { ...cfg.doc.yaml, runner: "this-machine-host" } };
  const refused = await put(local);
  expect(refused.statusCode).toBe(400);
  expect(refused.body).toContain(ACK);
  expect((await put(local, { acknowledgedRisk: "codex-local" })).statusCode).toBe(200);
  expect(await stored("cx-form")).toContain("runner: this-machine-host");
  expect(await stored("cx-form")).not.toMatch(/acknowledged|codex-local/);

  await write("cl-form", "docker", "claude");
  const cl = await putFile(
    "cl-form",
    yaml("local").replace("codex", "claude"),
    await hashOf("cl-form"),
  );
  expect(cl.statusCode).toBe(200);
});

test("copying a local Codex profile is a new local profile: it needs it too", async () => {
  await write("cx-src", "local");
  await h.app.profiles.scanOne("cx-src");
  const copy = (name: string, extra: object = {}) =>
    h.app.inject({
      method: "POST",
      url: "/api/profiles",
      headers: { cookie },
      payload: { name, description: "copy", from: "cx-src", ...extra },
    });
  const refused = await copy("cx-copy");
  expect(refused.statusCode).toBe(400);
  expect(refused.body).toContain(ACK);
  expect((await copy("cx-copy", { acknowledgedRisk: "codex-local" })).statusCode).toBe(201);
  expect(await stored("cx-copy")).not.toMatch(/acknowledged|codex-local/);
});

test("importing a local Codex profile is a new local profile: it needs it too", async () => {
  const zip = Buffer.from(
    exportBundle("profile", "cx-imp", { "profile.yaml": yaml("local"), "AGENTS.md": "# Cx\n" }),
  );
  const post = (query = "") =>
    h.app.inject({
      method: "POST",
      url: `/api/profiles/import${query}`,
      headers: { cookie, "content-type": "application/zip" },
      payload: zip,
    });
  const refused = await post();
  expect(refused.statusCode).toBe(400);
  expect(refused.body).toContain(ACK);
  // The dialog titles itself from the archive's own name, not the downloaded file's.
  expect(refused.json().error.name).toBe("cx-imp");
  expect(await stored("cx-imp")).toBeUndefined();
  expect((await post("?acknowledgedRisk=codex-local")).statusCode).toBe(201);
  expect(await stored("cx-imp")).toBe(yaml("local"));
});

test("an agent actor's write to a local Codex profile is human-only", async () => {
  await write("cx-bot", "local");
  await h.app.profiles.scanOne("cx-bot");
  const bot = { kind: "agent", id: "a1", ref: "a1a1a1a1", handle: "bot" } as const;
  await expect(
    h.app.profiles.writeFile(
      "cx-bot",
      "AGENTS.md",
      "# changed\n",
      fileHash(Buffer.from("# Cx\n")),
      bot,
    ),
  ).rejects.toThrow(HUMAN_ONLY);
});

test("a raw edit onto a stored file naming no harness (runtime local) still needs the acknowledgement", async () => {
  const bare = "display_name: Cx\ndescription: d\nrunner: this-machine-host\n";
  await writeProfileFiles(h.app.db, h.home, "cx-bare", {
    "profile.yaml": bare,
    "AGENTS.md": "# Cx\n",
  });
  await h.app.profiles.scanOne("cx-bare");
  const res = await putFile("cx-bare", yaml("local"), fileHash(Buffer.from(bare)));
  expect(res.statusCode).toBe(400);
  expect(res.body).toContain(ACK);
  expect(await stored("cx-bare")).toBe(bare);
  const ok = await putFile("cx-bare", yaml("local"), fileHash(Buffer.from(bare)), {
    acknowledgedRisk: "codex-local",
  });
  expect(ok.statusCode).toBe(200);
});
