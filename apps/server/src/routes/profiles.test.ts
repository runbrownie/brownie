import { afterAll, beforeAll, expect, test } from "vitest";
import { ConfigDocuments } from "../config-docs/documents.ts";
import { DRIVE_OUTSIDE_FOLDER } from "../drive/client.ts";
import { agentFolder, profileFolder } from "../drive/layout.ts";
import { writeKitFiles } from "../kits/testing/kit-files.ts";
import { profileDoc, writeProfileFiles } from "../profiles/testing/profile-files.ts";
import { makeTestApp } from "../test/helpers.ts";

let h: Awaited<ReturnType<typeof makeTestApp>>;
let cookie: string;

beforeAll(async () => {
  h = await makeTestApp();
  cookie = (await h.signUpUser()).cookie;
});
afterAll(() => h.close());

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
  h.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
const get = (url: string) => call("GET", url);
const put = (url: string, payload: object) => call("PUT", url, payload);
const post = (url: string, payload: object) => call("POST", url, payload);
const del = (url: string) => call("DELETE", url);
/** A profile's documents (and tree files) as they are, past the index's checks. */
const seedProfile = (name: string, files: Record<string, string>) =>
  writeProfileFiles(h.app.db, h.home, name, files);

test("list rescans; summaries carry counts and optional fields for unparseable profiles", async () => {
  await seedProfile("broken", { "profile.yaml": "name: [" });
  const r = await get("/api/profiles");
  expect(r.statusCode).toBe(200);
  expect(r.json().profiles.find((t: { name: string }) => t.name === "broken")).toMatchObject({
    errors: 2,
    warnings: 0,
  });
});

test("summaries carry secretEnvNames: the sorted env names of the profile's own secrets map", async () => {
  await seedProfile("designer", {
    "profile.yaml":
      "description: Designs.\nharness: claude\nrunner: this-machine-docker\nsecrets:\n  FIGMA_TOKEN: figma-bot-token\n  ABC_KEY: abc-key\n",
    "AGENTS.md": "# designer\n",
  });
  const rows = (await get("/api/profiles")).json().profiles as {
    name: string;
    secretEnvNames: string[];
  }[];
  expect(rows.find((p) => p.name === "designer")?.secretEnvNames).toEqual([
    "ABC_KEY",
    "FIGMA_TOKEN",
  ]);
  expect(rows.find((p) => p.name === "broken")?.secretEnvNames).toEqual([]);
});

test("summaries carry the profile's harness (absent for one that doesn't parse)", async () => {
  await seedProfile("hsummary", { "profile.yaml": "description: H.\nharness: claude\n" });
  const rows = (await get("/api/profiles")).json().profiles as { name: string; harness?: string }[];
  expect(rows.find((p) => p.name === "hsummary")?.harness).toBe("claude");
  expect(rows.find((p) => p.name === "broken")?.harness).toBeUndefined();
});

test("secretEnvNames adds the env names of the profile's kits; the default kit's aren't among them (its kits: can't list default)", async () => {
  for (const [n, yaml] of [
    ["design", "description: Design.\nsecrets:\n  FIGMA_TOKEN: figma-bot-token\n"],
    ["default", "secrets:\n  DEFAULT_ONLY: default-key\n"],
  ] as const)
    await writeKitFiles(h.app.db, h.home, n, { "kit.yaml": yaml });
  expect((await get("/api/kits")).statusCode).toBe(200);
  await seedProfile("kitted", {
    "profile.yaml":
      "description: Kitted.\nharness: claude\nrunner: this-machine-docker\nkits:\n  - design\nsecrets:\n  ABC_KEY: abc-key\n  FIGMA_TOKEN: figma-bot-token\n",
    "AGENTS.md": "# kitted\n",
  });
  const rows = (await get("/api/profiles")).json().profiles as {
    name: string;
    secretEnvNames: string[];
  }[];
  expect(rows.find((p) => p.name === "kitted")?.secretEnvNames).toEqual(["ABC_KEY", "FIGMA_TOKEN"]);
  await seedProfile("kitted", {
    "profile.yaml":
      "description: Kitted.\nharness: claude\nrunner: this-machine-docker\nkits:\n  - design\n",
  });
  const again = (await get("/api/profiles")).json().profiles as typeof rows;
  expect(again.find((p) => p.name === "kitted")?.secretEnvNames).toEqual(["FIGMA_TOKEN"]);
});

test("traversal and bad names never reach the filesystem", async () => {
  for (const url of ["/api/profiles/..%2F..%2Fetc", "/api/profiles/%2Ftmp"])
    expect((await del(url)).statusCode).toBe(400);
  expect(
    (await put("/api/profiles/lead/files/..%2Fsecret", { content: "", baseHash: null })).statusCode,
  ).toBe(400);
  expect(
    (await put("/api/profiles/lead/files/other.txt", { content: "", baseHash: null })).statusCode,
  ).toBe(400);
});

test("404 on a missing profile for detail, save and validate", async () => {
  for (const r of [
    await get("/api/profiles/gone"),
    await put("/api/profiles/gone/files/AGENTS.md", { content: "", baseHash: null }),
    await post("/api/profiles/gone/validate", { file: "AGENTS.md", content: "" }),
  ])
    expect(r.json().error.code).toBe("profile_not_found");
});

test("save conflict returns currentHash; create conflict 409", async () => {
  expect(
    (
      await post("/api/profiles", {
        harness: "claude",
        name: "lead",
        displayName: "Lead",
        description: "Leads.",
      })
    ).statusCode,
  ).toBe(201);
  const d = (await get("/api/profiles/lead")).json().profile;
  const agentsMd = d.files.find((f: { file: string }) => f.file === "AGENTS.md");
  // Another writer saves first.
  await seedProfile("lead", { "AGENTS.md": "# Changed elsewhere\n" });
  const r = await put("/api/profiles/lead/files/AGENTS.md", {
    content: "# Mine\n",
    baseHash: agentsMd.hash,
  });
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toMatchObject({
    code: "changed_on_disk",
    currentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  const again = await put("/api/profiles/lead/files/AGENTS.md", {
    content: "# Mine\n",
    baseHash: r.json().error.currentHash,
  });
  expect(again.statusCode).toBe(200);
  expect(again.json()).toMatchObject({ hash: expect.any(String), issues: expect.any(Array) });
  expect(
    (
      await post("/api/profiles", {
        harness: "claude",
        name: "lead",
        displayName: "Lead",
        description: "Leads.",
      })
    ).json().error.code,
  ).toBe("folder_exists");
});

test("validate reports a YAML syntax error with its file and line and writes nothing; delete removes the profile", async () => {
  expect(
    (
      await post("/api/profiles", {
        harness: "claude",
        name: "vdel",
        displayName: "Vdel",
        description: "Vdel.",
      })
    ).statusCode,
  ).toBe(201);
  const before = await profileDoc(h.app.db, "vdel", "profile.yaml");
  const v = await post("/api/profiles/vdel/validate", {
    file: "profile.yaml",
    content: "name: [",
  });
  expect(v.statusCode).toBe(200);
  expect(v.json().issues).toContainEqual(
    expect.objectContaining({
      severity: "error",
      file: "profile.yaml",
      message: expect.stringMatching(/YAML/),
      line: expect.any(Number),
    }),
  );
  // Validation is a dry run on the given content: the stored document is as it was.
  expect(await profileDoc(h.app.db, "vdel", "profile.yaml")).toEqual(before);
  expect((await del("/api/profiles/vdel")).statusCode).toBe(204);
  expect(await profileDoc(h.app.db, "vdel", "profile.yaml")).toBeNull();
  expect((await get("/api/profiles/vdel")).statusCode).toBe(404);
});

test("the names the web routes use are reserved: POST rejects them; a stored profile with one still lists", async () => {
  for (const name of ["new"]) {
    const r = await post("/api/profiles", {
      harness: "claude",
      name,
      displayName: "X",
      description: "X.",
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatchObject({
      code: "validation_error",
      message: "That name is reserved.",
      fields: { name: "That name is reserved." },
    });
  }
  // Stored past the create's checks (an import, an older server): the list and its detail don't crash on it.
  for (const name of ["new"])
    await seedProfile(name, {
      "profile.yaml": "harness: claude\ndisplay_name: X\ndescription: X.\n",
    });
  const list = await get("/api/profiles");
  expect(list.statusCode).toBe(200);
  const names = list.json().profiles.map((t: { name: string }) => t.name);
  expect(names).toEqual(expect.arrayContaining(["new"]));
  expect((await get("/api/profiles/new")).statusCode).toBe(200);
  for (const name of ["new"])
    await new ConfigDocuments(h.app.db).removeOwner({ kind: "profile", id: name });
});

test.each([
  ["GET", "/api/profiles"],
  ["GET", "/api/profiles/dev"],
  ["GET", "/api/profiles/dev/config"],
  ["PUT", "/api/profiles/dev/config"],
] as const)("%s %s needs a signed-in user", async (method, url) => {
  expect((await h.app.inject({ method, url, payload: {} })).statusCode).toBe(401);
});

test("avatar route: headers, 404 when absent, 400 invalid name, 404 unknown", async () => {
  expect(
    (
      await post("/api/profiles", {
        harness: "claude",
        name: "test",
        displayName: "Test",
        description: "Test.",
      })
    ).statusCode,
  ).toBe(201);
  expect((await get("/api/profiles/test/avatar.svg")).statusCode).toBe(404);
  expect((await get("/api/profiles/test")).json().profile.avatar).toEqual({
    version: null,
    tooLarge: false,
  });

  // The avatar is in the profile's folder of trees on the drive.
  await writeProfileFiles(h.app.db, h.home, "test", {
    "avatar.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
  });
  const r = await get("/api/profiles/test/avatar.svg");
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toMatch(/^image\/svg\+xml/);
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["content-security-policy"]).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'",
  );
  expect(r.headers["cache-control"]).toBe("private, max-age=60");
  const version = (await get("/api/profiles/test")).json().profile.avatar.version;
  expect(version).toMatch(/^[0-9a-f]{12}-\d+$/);
  expect(r.headers.etag).toBe(`"${version}"`);
  expect(r.body).toBe("<svg xmlns='http://www.w3.org/2000/svg'/>");

  expect((await get("/api/profiles/nope/avatar.svg")).statusCode).toBe(404);
  for (const url of [
    "/api/profiles/..%2Fx/avatar.svg",
    "/api/profiles/..%2F..%2Fetc/avatar.svg",
    "/api/profiles/%2Ftmp/avatar.svg",
    "/api/profiles/Test/avatar.svg",
  ])
    expect((await get(url)).statusCode).toBe(400);
  expect(
    (await h.app.inject({ method: "GET", url: "/api/profiles/test/avatar.svg" })).statusCode,
  ).toBe(401);

  // A link, whatever it points at, is absent: 404, and the detail's version is null.
  const avatar = "/profiles/test/avatar.svg";
  await h.drive.write("/profiles/test/inside.svg", Buffer.from("<svg>secret</svg>"));
  await h.drive.write("/elsewhere/secret.svg", Buffer.from("<svg>secret</svg>"));
  for (const target of ["/elsewhere/secret.svg", "/profiles/test/inside.svg"]) {
    await h.drive.remove(avatar);
    await h.drive.unlink(avatar).catch(() => {});
    await h.drive.link(avatar, target);
    const s = await get("/api/profiles/test/avatar.svg");
    expect(s.statusCode).toBe(404);
    expect(s.body).not.toContain("secret");
    expect((await get("/api/profiles/test")).json().profile.avatar.version).toBeNull();
  }

  // Too large: 404, version null, tooLarge on the detail.
  await h.drive.unlink(avatar);
  await h.drive.write(avatar, Buffer.from("x".repeat(256 * 1024 + 1)));
  expect((await get("/api/profiles/test/avatar.svg")).statusCode).toBe(404);
  expect((await get("/api/profiles/test")).json().profile.avatar).toEqual({
    version: null,
    tooLarge: true,
  });
});

test("the list shows each profile's display name and how many agents may spawn it", async () => {
  expect(
    (
      await post("/api/profiles", {
        harness: "claude",
        name: "scout",
        displayName: "Scout",
        description: "Scouts.",
      })
    ).statusCode,
  ).toBe(201);
  expect(
    (await post("/api/profiles", { harness: "claude", name: "plain", description: "Plain." }))
      .statusCode,
  ).toBe(201);
  await h.seedAgent({
    handle: "boss",
    yaml: { runner: "this-machine-docker", may_spawn: ["scout"] },
  });
  await h.seedAgent({
    handle: "boss2",
    yaml: { runner: "this-machine-docker", may_spawn: ["scout"] },
  });
  const list = (await get("/api/profiles")).json().profiles as {
    name: string;
    displayName: string;
    description: string;
    spawnableBy: number;
  }[];
  expect(list.find((p) => p.name === "scout")).toMatchObject({
    displayName: "Scout",
    description: "Scouts.",
    spawnableBy: 2,
  });
  // No display_name: the folder name; nobody names it: zero.
  expect(list.find((p) => p.name === "plain")).toMatchObject({
    displayName: "plain",
    spawnableBy: 0,
  });
  const detail = (await get("/api/profiles/scout")).json().profile;
  expect(detail.spawnableBy.map((a: { handle: string }) => a.handle)).toEqual(["boss", "boss2"]);
});

test("DELETE of a profile an agent may spawn is 409 profile_in_use with the agents; nothing is deleted", async () => {
  expect(
    (await post("/api/profiles", { harness: "claude", name: "held", description: "Held." }))
      .statusCode,
  ).toBe(201);
  const lead = await h.seedAgent({
    handle: "holder",
    yaml: { runner: "this-machine-docker", may_spawn: ["held"] },
  });
  const r = await del("/api/profiles/held");
  expect(r.statusCode).toBe(409);
  expect(r.json().error).toEqual({
    code: "profile_in_use",
    message: `Can't delete held: <@${lead.ref}|holder> may spawn it. Remove it from their Spawning first.`,
    agents: [{ ref: lead.ref, handle: "holder", archived: false }],
  });
  expect(await profileDoc(h.app.db, "held", "profile.yaml")).not.toBeNull();
});

test("POST with from copies a profile; with fromAgent saves an agent as a profile", async () => {
  expect(
    (await post("/api/profiles", { harness: "claude", name: "origin", description: "Origin." }))
      .statusCode,
  ).toBe(201);
  const copy = await post("/api/profiles", {
    name: "copy",
    description: "A copy.",
    from: "origin",
  });
  expect(copy.statusCode).toBe(201);
  expect(copy.json().profile).toMatchObject({ name: "copy", config: { description: "A copy." } });

  const agent = await h.seedAgent({
    handle: "saved",
    yaml: { runner: "this-machine-docker", model: "opus" },
  });
  const r = await post("/api/profiles", {
    name: "from-saved",
    description: "Saved from an agent.",
    fromAgent: agent.ref,
  });
  expect(r.statusCode).toBe(201);
  expect(r.json().profile).toMatchObject({
    name: "from-saved",
    config: { description: "Saved from an agent.", model: "opus", runner: "this-machine-docker" },
  });
  const yaml = (await profileDoc(h.app.db, "from-saved", "profile.yaml"))?.content;
  expect(yaml).not.toMatch(/^credential:/m);

  const both = await post("/api/profiles", {
    name: "both",
    description: "Both.",
    from: "origin",
    fromAgent: agent.ref,
  });
  expect(both.statusCode).toBe(400);
});

test("saving an agent as a profile, refused in the agent's folder: a message, and nothing is left", async () => {
  const agent = await h.seedAgent({ handle: "refused", yaml: { runner: "this-machine-docker" } });
  const skills = `${agentFolder(agent.ref)}/skills`;
  for (const p of [`${skills}/one`, `${skills}/two`, "/elsewhere"])
    await h.drive.write(`${p}/SKILL.md`, Buffer.from("---\ndescription: d\n---\n"));
  const copy = h.drive.copy;
  h.drive.copy = async (from, to, o) => {
    await copy(from, to, o);
    await h.drive.removeFolder(`${skills}/two`);
    await h.drive.link(`${skills}/two`, "/elsewhere");
  };
  try {
    const r = await post("/api/profiles", {
      name: "from-refused",
      description: "D.",
      fromAgent: agent.ref,
    });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toEqual({ code: "outside_folder", message: DRIVE_OUTSIDE_FOLDER });
  } finally {
    h.drive.copy = copy;
  }
  expect(await h.drive.stat(profileFolder("from-refused"))).toBeUndefined();
  expect((await get("/api/profiles/from-refused")).statusCode).toBe(404);
});
