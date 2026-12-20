import { BROWSER_PROXY_MSG, PROXY_PASSWORD_REFUSED, proxyPasswordValueOk } from "@brownie/shared";

/**
 * The one rule for a proxy password value (`@`, quotes, whitespace refused: tinyproxy's `upstream` parser, F10); the
 * save-time check and `renderProxyConf` both call it. Undefined when the value is fine. Never names the value.
 */
export function proxyPasswordProblem(value: string): string | undefined {
  return proxyPasswordValueOk(value) ? undefined : PROXY_PASSWORD_REFUSED;
}

/** A refused proxy: its message is constant, never a value. */
export class ProxyConfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyConfError";
  }
}

/** The host and username also land on the `upstream` line: anything that could end or split it is refused. */
const SAFE = /^[^\s@"']+$/;

/**
 * tinyproxy's config for the browser's proxy helper (spec §10): it listens on 127.0.0.1:8118 inside the container and
 * sends everything upstream. The password is in this text only: never log it.
 */
export function renderProxyConf(p: {
  scheme: "http" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
}): string {
  if (p.password !== undefined) {
    const problem = proxyPasswordProblem(p.password);
    if (problem) throw new ProxyConfError(problem);
  }
  if (!SAFE.test(p.host)) throw new ProxyConfError("The proxy host can't be written");
  if (p.host.startsWith("[")) throw new ProxyConfError(BROWSER_PROXY_MSG.ipv6);
  // tinyproxy rejects `upstream http u@host:port` ("Syntax error"): never write a line it can't parse.
  if (p.username !== undefined && p.password === undefined)
    throw new ProxyConfError(BROWSER_PROXY_MSG.usernameAlone);
  if (p.username !== undefined && (!SAFE.test(p.username) || p.username.includes(":")))
    throw new ProxyConfError("The proxy username can't be written");
  const auth = p.password !== undefined ? `${p.username ?? ""}:${p.password}@` : "";
  return [
    "Port 8118",
    "Listen 127.0.0.1",
    "Timeout 600",
    'PidFile "/tmp/tinyproxy.pid"',
    `upstream ${p.scheme} ${auth}${p.host}:${p.port}`,
    "",
  ].join("\n");
}
