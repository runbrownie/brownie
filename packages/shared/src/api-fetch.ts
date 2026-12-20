import type { z } from "zod";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** The whole parsed `error` object: extra fields such as `fields`, `currentHash`, `usedBy`, `output`. */
    public readonly body: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiFetchOptions<T> {
  baseUrl?: string;
  token?: string;
  method?: string;
  body?: unknown;
  /** Sent raw as `text/plain; charset=utf-8`. Exclusive with `body`. */
  text?: string;
  /** Sent raw as `application/zip` (an export being imported). Exclusive with `body` and `text`. */
  zip?: Blob;
  schema: z.ZodType<T>;
  fetchImpl?: typeof fetch;
  /** Aborts the request (React Query passes one so a query nobody watches any more is cancelled). */
  signal?: AbortSignal;
}

type RequestOptions = Omit<ApiFetchOptions<unknown>, "schema">;

function send(path: string, opts: RequestOptions): Promise<Response> {
  if ([opts.body, opts.text, opts.zip].filter((b) => b !== undefined).length > 1) {
    throw new Error("apiFetch takes one of body, text or zip");
  }
  const headers = new Headers();
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  if (opts.text !== undefined) headers.set("content-type", "text/plain; charset=utf-8");
  if (opts.zip !== undefined) headers.set("content-type", "application/zip");
  return (opts.fetchImpl ?? fetch)(`${opts.baseUrl ?? ""}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body:
      opts.text ?? opts.zip ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    credentials: "include",
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

const parse = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
};

function failure(res: Response, data: unknown): ApiError {
  const d = data as
    | {
        error?: { code?: string; message?: string } & Record<string, unknown>;
        code?: string;
        message?: string;
      }
    | undefined;
  const code = d?.error?.code ?? d?.code ?? `http_${res.status}`;
  const message = d?.error?.message ?? d?.message ?? (res.statusText || `HTTP ${res.status}`);
  return new ApiError(res.status, code, message, d?.error ?? {});
}

export async function apiFetch<T>(path: string, opts: ApiFetchOptions<T>): Promise<T> {
  const res = await send(path, opts);
  const data = parse(await res.text());
  if (!res.ok) throw failure(res, data);
  return opts.schema.parse(data);
}

/** A GET whose answer is a file (an export's zip): its bytes, or the `ApiError` of a refusal. */
export async function apiDownload(
  path: string,
  opts: Omit<RequestOptions, "body" | "text" | "zip" | "method"> = {},
): Promise<Blob> {
  const res = await send(path, opts);
  if (!res.ok) throw failure(res, parse(await res.text()));
  return res.blob();
}
