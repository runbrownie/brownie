import { ApiError, uploadedFileSchema } from "@brownie/shared";
import { segmentsOf } from "@/features/files/paths";
import { authHeaders } from "@/lib/auth-transport";

const url = (path: string) =>
  ["/api/team-files", ...segmentsOf(path).map(encodeURIComponent)].join("/");

/** A raw upload with progress; a refusal rejects with an `ApiError` carrying the server's code and message. */
export function uploadToTeam(
  path: string,
  file: File,
  o: { replace: boolean; onProgress?(sent: number): void },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `${url(path)}${o.replace ? "?replace=1" : ""}`);
    xhr.withCredentials = false;
    for (const [name, value] of Object.entries(authHeaders())) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.upload.onprogress = (p) => o.onProgress?.(p.loaded);
    xhr.onload = () => {
      let body: { error?: { code?: string; message?: string } } | undefined;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = undefined;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        // Thrown in a handler, a schema mismatch would be lost and the upload would never settle.
        const parsed = uploadedFileSchema.safeParse(body);
        if (parsed.success) resolve();
        else reject(parsed.error);
        return;
      }
      reject(
        new ApiError(
          xhr.status,
          body?.error?.code ?? `http_${xhr.status}`,
          body?.error?.message ?? `The upload failed (HTTP ${xhr.status}).`,
          body?.error ?? {},
        ),
      );
    };
    xhr.onerror = () => reject(new TypeError("network"));
    xhr.send(file);
  });
}
