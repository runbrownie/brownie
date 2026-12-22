import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, createServer, type Rollup, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { bundleWorker, serviceWorkerPlugin } from "./sw-plugin.ts";

const pushWorker = resolve(import.meta.dirname, "../src/push-worker/index.ts");

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sw-plugin-"));
  writeFileSync(join(dir, "greeting.ts"), `export const greeting = "first";\n`);
  writeFileSync(
    join(dir, "entry.ts"),
    [
      `import { installWorker } from ${JSON.stringify(pushWorker)};`,
      `import { greeting } from "./greeting.ts";`,
      `declare const self: ServiceWorkerGlobalScope;`,
      `declare const __BUILD__: string;`,
      `installWorker(self, {`,
      `  base: "",`,
      `  api: (p, i) => fetch(p, i),`,
      `  offline: { kind: "page", cache: "c", url: "/offline.html" },`,
      `  title: async (p) => p.title + greeting + __BUILD__,`,
      `  push: true,`,
      `});`,
    ].join("\n"),
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs a bundle as a classic script with `self` bound to a fake scope; returns the event types it listens to. */
function listenedEvents(code: string): string[] {
  const types: string[] = [];
  const self = { addEventListener: (type: string) => types.push(type) };
  new Function("self", code)(self);
  return types;
}

describe("the service worker build", () => {
  test("the build emits one self-contained sw.js", async () => {
    const { code } = await bundleWorker({
      entry: join(dir, "entry.ts"),
      root: dir,
      define: { __BUILD__: JSON.stringify("b42") },
    });
    expect(code).not.toMatch(/\bimport\s*[\s{*("'`]/);
    expect(() => new Function(code)).not.toThrow();
    expect(code).toContain("b42");
    expect(listenedEvents(code).sort()).toEqual(
      [
        "activate",
        "fetch",
        "install",
        "message",
        "notificationclick",
        "notificationclose",
        "push",
      ].sort(),
    );
  });

  test("a build hands the files it writes to `define`, and emits the worker last", async () => {
    const app = join(dir, "app");
    mkdirSync(join(app, "public", "icons"), { recursive: true });
    writeFileSync(join(app, "public", "theme-boot.js"), "void 0;\n");
    writeFileSync(join(app, "public", "icons", "a.png"), "png");
    writeFileSync(join(app, "main.ts"), `console.log("app");\n`);
    const seen: string[][] = [];
    const result = (await build({
      configFile: false,
      root: app,
      logLevel: "silent",
      build: { write: false, rollupOptions: { input: join(app, "main.ts") } },
      plugins: [
        serviceWorkerPlugin({
          entry: "../entry.ts",
          define: (files) => {
            seen.push(files);
            return { __BUILD__: JSON.stringify(files.join(",")) };
          },
        }),
        {
          // A plugin after it that emits in generateBundle: its file is listed too.
          name: "late-asset",
          generateBundle() {
            this.emitFile({ type: "asset", fileName: "late.txt", source: "x" });
          },
        },
      ],
    })) as Rollup.RollupOutput;
    const files = seen[0] ?? [];
    expect(seen).toHaveLength(1);
    expect(files).toContain("/theme-boot.js");
    expect(files).toContain("/icons/a.png");
    expect(files).toContain("/late.txt");
    expect(files.some((f) => /^\/assets\/main-[\w-]+\.js$/.test(f))).toBe(true);
    expect(files).not.toContain("/sw.js");
    const sw = result.output.find((o) => o.fileName === "sw.js");
    expect(sw?.type).toBe("asset");
    expect(String(sw?.type === "asset" ? sw.source : "")).toContain("/theme-boot.js");
  });

  describe("in dev", () => {
    let server: ViteDevServer;
    let origin: string;

    beforeAll(async () => {
      server = await createServer({
        configFile: false,
        root: dir,
        logLevel: "silent",
        plugins: [
          serviceWorkerPlugin({
            entry: "entry.ts",
            // In dev there is no build output: the list is empty.
            define: (files) => ({ __BUILD__: JSON.stringify(`dev${files.length}`) }),
          }),
        ],
        server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
      });
      await server.listen();
      const address = server.httpServer?.address() as AddressInfo;
      origin = `http://127.0.0.1:${address.port}`;
    });

    afterAll(() => server.close());

    test("the dev server serves the worker at /sw.js as JavaScript, never cached", async () => {
      const res = await fetch(`${origin}/sw.js?v=1`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/javascript");
      expect(res.headers.get("cache-control")).toBe("no-store");
      const code = await res.text();
      expect(code).toContain("dev0");
      expect(() => new Function(code)).not.toThrow();
      expect(listenedEvents(code)).toContain("push");
    });

    test("a change to a file the worker imports rebuilds it", async () => {
      expect(await (await fetch(`${origin}/sw.js`)).text()).toContain("first");
      const file = join(dir, "greeting.ts");
      writeFileSync(file, `export const greeting = "second";\n`);
      server.watcher.emit("change", file);
      const code = await (await fetch(`${origin}/sw.js`)).text();
      expect(code).toContain("second");
      expect(code).not.toContain("first");
    });
  });
});
