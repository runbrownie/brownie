import { describe, expect, it } from "vitest";
import { FakeTransport } from "../testing/fake-transport.ts";
import { RpcClient } from "./jsonrpc.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("RpcClient wire format", () => {
  it("with jsonrpc, a request carries jsonrpc 2.0", async () => {
    const t = new FakeTransport();
    const rpc = new RpcClient(t, undefined, {}, { jsonrpc: true });
    void rpc.request("x", {}, 1000).catch(() => {});
    await tick();
    expect(t.writes[0]).toBe('{"jsonrpc":"2.0","id":1,"method":"x","params":{}}');
    expect(Object.keys(JSON.parse(t.writes[0] ?? ""))[0]).toBe("jsonrpc");
    rpc.close();
  });

  it("with jsonrpc, a server request's answer carries jsonrpc 2.0", async () => {
    const t = new FakeTransport();
    const rpc = new RpcClient(t, undefined, {}, { jsonrpc: true });
    rpc.onServerRequest(async () => ({ ok: true }));
    t.emitStdout('{"jsonrpc":"2.0","id":7,"method":"fs/read","params":{}}');
    await tick();
    expect(t.writes[0]).toBe('{"jsonrpc":"2.0","id":7,"result":{"ok":true}}');
    rpc.close();
  });

  it("without it, Codex's lines are unchanged", async () => {
    const t = new FakeTransport();
    const rpc = new RpcClient(t);
    void rpc.request("x", {}, 1000).catch(() => {});
    await tick();
    expect(t.writes[0]).toBe('{"id":1,"method":"x","params":{}}');
    rpc.close();
  });
});
