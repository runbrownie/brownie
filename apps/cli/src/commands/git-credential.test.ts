// `bwn git-credential` end to end: a stub agent listener on port 0 stands in for POST /api/git-credential.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type Io, run } from "../commands.ts";

const PASSWORD = "synthetic-gh-0123456789";
const TOKEN = "synthetic-token-abcdefgh";

let server: Server;
let url: string;
let seen: { auth: string | undefined; body: unknown }[];
let answer: { status: number; body: unknown };

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(text) });
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen = [];
  answer = { status: 200, body: { username: "x-access-token", password: PASSWORD } };
});

function harness(stdin: string, env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ask: async () => "",
    askHidden: async () => "",
    stdin: async () => stdin,
    env: { BROWNIE_URL: url, BROWNIE_AGENT_TOKEN: TOKEN, ...env },
    fetch,
  };
  return { io, out, err };
}

const GET = "protocol=https\nhost=github.com\npath=or/repo.git\n\n";

test("the CLI prints git's key=value lines and nothing on a refusal", async () => {
  const ok = harness(GET);
  expect(await run(["git-credential", "get"], ok.io)).toBe(0);
  expect(ok.out).toEqual(["username=x-access-token", `password=${PASSWORD}`]);
  expect(seen).toEqual([
    {
      auth: `Bearer ${TOKEN}`,
      body: { protocol: "https", host: "github.com", path: "or/repo.git" },
    },
  ]);

  answer = { status: 404, body: { error: { code: "no_credential", message: "No credential" } } };
  const refused = harness(GET);
  expect(await run(["git-credential", "get"], refused.io)).toBe(0);
  expect(refused.out).toEqual([]);
  expect(refused.err).toEqual([]);

  const unreachable = harness(GET, { BROWNIE_URL: "http://127.0.0.1:1" });
  expect(await run(["git-credential", "get"], unreachable.io)).toBe(0);
  expect(unreachable.out).toEqual([]);
});

test("a value with a line break in the answer is never printed", async () => {
  answer = { status: 200, body: { username: "x-access-token", password: "a\nusername=evil" } };
  const h = harness(GET);
  expect(await run(["git-credential", "get"], h.io)).toBe(0);
  expect(h.out).toEqual([]);
});

test("store and erase are no-ops that exit 0", async () => {
  for (const verb of ["store", "erase"]) {
    const h = harness(`${GET}username=x\npassword=${PASSWORD}\n\n`);
    expect(await run(["git-credential", verb], h.io)).toBe(0);
    expect(h.out).toEqual([]);
    expect(h.err).toEqual([]);
  }
  expect(seen).toEqual([]);
});

test("outside a Brownie agent there is nothing to ask", async () => {
  const h = harness(GET, { BROWNIE_AGENT_TOKEN: "" });
  expect(await run(["git-credential", "get"], h.io)).toBe(0);
  expect(h.out).toEqual([]);
  expect(seen).toEqual([]);
});
