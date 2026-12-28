import { visibleControls } from "@/components/untrusted-text";

/** "a/b" → ["a", "b"]; "" → []. */
export const segmentsOf = (path: string): string[] => path.split("/").filter((s) => s !== "");

export const joinPath = (segments: string[]): string => segments.join("/");

/** "a/b" → "a"; "a" → "". */
export const parentOf = (path: string): string => joinPath(segmentsOf(path).slice(0, -1));

/** "a/b" → "b"; "" → "". */
export const nameOf = (path: string): string => segmentsOf(path).at(-1) ?? "";

/** "a/b/c" → ["", "a", "a/b"]: the root and each folder above the path, not the path itself. */
export const ancestorsOf = (path: string): string[] => {
  const segments = segmentsOf(path);
  return segments.map((_, i) => joinPath(segments.slice(0, i)));
};

/** The value for a `?path=` query parameter. */
export const apiPath = (path: string): string => encodeURIComponent(path);

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

/** `href` relative to the folder of `from`, inside the root; null when it escapes, is absolute, or has a
 *  scheme. Percent-escapes are decoded first (so `%2e%2e` is `..`); a `#fragment` is kept. */
export function resolveRelative(
  from: string,
  href: string,
): { path: string; hash?: string } | null {
  const hashAt = href.indexOf("#");
  const rawPath = hashAt < 0 ? href : href.slice(0, hashAt);
  const hash = hashAt < 0 ? "" : href.slice(hashAt + 1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return null;
  }
  if (!decoded || SCHEME.test(decoded) || SCHEME.test(rawPath)) return null;
  if (decoded.startsWith("/") || decoded.includes("\\") || decoded.includes("\0")) return null;
  const out = segmentsOf(from).slice(0, -1);
  for (const seg of decoded.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  const path = joinPath(out);
  return hash ? { path, hash } : { path };
}

/** A link's target as a person sees it: a drive path without its leading slash. */
export const shownTarget = (target: string): string => visibleControls(target.replace(/^\//, ""));
