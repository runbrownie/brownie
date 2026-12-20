import { z } from "zod";
import { secretKeySchema } from "./names.ts";

/** What `browser.proxy.server` says when it is wrong: constant messages, never the value. */
export const BROWSER_PROXY_MSG = {
  scheme: "Use http:// or socks5://",
  https: "Use http:// or socks5:// for now",
  port: "Add a port, like :1080",
  userinfo: "Put the username in its own field",
  path: "Remove the path",
  /** tinyproxy's `upstream` line can't take a bracketed IPv6 host. */
  ipv6: "IPv6 hosts aren't supported yet",
  username: "No @, :, quotes or spaces",
  /** On the password field: tinyproxy rejects `upstream http user@host:port` (a username needs a password). */
  usernameAlone: "Add a password, or remove the username",
  /** At save, on the password field: the secret it names has a value tinyproxy can't take (spec §8.7). */
  passwordValue: "This secret has @, quotes or spaces",
} as const;

/** Why this setup can't run the browser (spec §4.5), as the Browser setting's note words it (spec §8.7). */
const UNSUPPORTED_WHY = {
  rootless: "Docker is rootless",
  root: "it runs as root",
} as const;

/** The Browser setting's config issue on a setup that can't run it (a warning: saving it on stays allowed, §8.7). */
export const browserUnsupportedMessage = (reason: keyof typeof UNSUPPORTED_WHY): string =>
  `This server can't run browsers: ${UNSUPPORTED_WHY[reason]}`;

export const PROXY_PASSWORD_REFUSED = "The proxy password can't contain @, quotes or spaces";

/** Whether a proxy password's value can sit in a proxy URL and the browser's auth fields: no `@`, quote or whitespace. */
export const proxyPasswordValueOk = (value: string): boolean => !/[@"'\s]/.test(value);

export type BrowserProxy = {
  scheme: "http" | "socks5";
  host: string;
  port: number;
  username?: string;
  /** A secret NAME, never the value. */
  password?: string;
};
export type BrowserConfig = { enabled: boolean; proxy?: BrowserProxy };

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s;

/** The parts of a proxy `server`, or the constant message that refuses it. */
export function parseProxyServer(
  server: string,
):
  | { ok: true; scheme: "http" | "socks5"; host: string; port: number }
  | { ok: false; message: string } {
  const m = SCHEME.exec(server);
  if (!m) return { ok: false, message: BROWSER_PROXY_MSG.scheme };
  const scheme = (m[1] as string).toLowerCase();
  if (scheme === "https") return { ok: false, message: BROWSER_PROXY_MSG.https };
  if (scheme !== "http" && scheme !== "socks5")
    return { ok: false, message: BROWSER_PROXY_MSG.scheme };
  const rest = m[2] as string;
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const tail = end === -1 ? "" : rest.slice(end);
  if (authority.includes("@")) return { ok: false, message: BROWSER_PROXY_MSG.userinfo };
  if (tail !== "" && tail !== "/") return { ok: false, message: BROWSER_PROXY_MSG.path };
  const hp = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/.exec(authority);
  const port = hp ? Number(hp[2]) : 0;
  if (hp?.[1]?.startsWith("[")) return { ok: false, message: BROWSER_PROXY_MSG.ipv6 };
  if (!hp || port < 1 || port > 65535) return { ok: false, message: BROWSER_PROXY_MSG.port };
  return { ok: true, scheme, host: hp[1] as string, port };
}

const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

/** `browser.proxy` as written in yaml. */
export const browserProxySchema = strictObject({
  server: z.string().superRefine((s, ctx) => {
    const r = parseProxyServer(s);
    if (!r.ok) ctx.addIssue({ code: "custom", message: r.message });
  }),
  username: z
    .string()
    .min(1)
    .max(255)
    .refine((u) => !/[@:"'\s]/.test(u), BROWSER_PROXY_MSG.username)
    .optional(),
  /** The NAME of a secret holding the password. */
  password: secretKeySchema.optional(),
}).superRefine((p, ctx) => {
  if (p.username !== undefined && p.password === undefined)
    ctx.addIssue({ code: "custom", path: ["password"], message: BROWSER_PROXY_MSG.usernameAlone });
});
export type BrowserProxyYaml = z.input<typeof browserProxySchema>;

/** The `browser:` key of agent.yaml and profile.yaml as written (snake_case, strict). */
export const browserYamlSchema = strictObject({
  enabled: z.boolean().optional(),
  proxy: browserProxySchema.optional(),
});
export type BrowserYaml = z.input<typeof browserYamlSchema>;

/** The written `browser:` key as BrowserConfig. */
export function toBrowserConfig(y: BrowserYaml | undefined): BrowserConfig {
  const proxy = y?.proxy;
  const p = proxy ? parseProxyServer(proxy.server) : undefined;
  return {
    enabled: y?.enabled ?? false,
    ...(proxy && p?.ok
      ? {
          proxy: {
            scheme: p.scheme,
            host: p.host,
            port: p.port,
            ...(proxy.username !== undefined ? { username: proxy.username } : {}),
            ...(proxy.password !== undefined ? { password: proxy.password } : {}),
          },
        }
      : {}),
  };
}

/** The shape stored on a config (`AgentYaml`, `ProfileConfig`). */
export const browserConfigSchema = z.object({
  enabled: z.boolean(),
  proxy: z
    .object({
      scheme: z.enum(["http", "socks5"]),
      host: z.string(),
      port: z.number().int().min(1).max(65535),
      username: z.string().optional(),
      password: z.string().optional(),
    })
    .optional(),
});

/**
 * A URL a person typed for the browser: trimmed, `https://` when it has no `scheme:`, and only http(s) with a host.
 * Everything else (`javascript:`, `file:`, `chrome:`, `data:`, `about:`, `view-source:`, a search phrase) is refused.
 */
export function normalizeBrowserUrl(input: string): { ok: true; url: string } | { ok: false } {
  const t = input.trim();
  if (t === "") return { ok: false };
  // `host:port` has a colon too, so a scheme is letters then `:` and not followed by a port number.
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:(?!\d+(?:[/?#]|$))/.test(t);
  // Chromium's parser turns spaces in a host into %20 where Node's refuses them: judge the raw authority instead.
  const rawAuthority =
    (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/(.*)$/s.exec(t)?.[1] ?? t).split(/[/?#]/, 1)[0] ?? "";
  if (/[\s%]/.test(rawAuthority.slice(rawAuthority.lastIndexOf("@") + 1))) return { ok: false };
  let u: URL;
  try {
    u = new URL(hasScheme ? t : `https://${t}`);
  } catch {
    return { ok: false };
  }
  if (
    (u.protocol !== "http:" && u.protocol !== "https:") ||
    u.hostname === "" ||
    /[\s%]/.test(u.hostname)
  )
    return { ok: false };
  // A phrase with spaces (`cats near me`) becomes a host with spaces, which `URL` refuses above; a lone word is a host.
  return { ok: true, url: u.href };
}
