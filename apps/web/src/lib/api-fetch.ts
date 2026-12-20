import {
  type ApiFetchOptions,
  apiDownload as sharedApiDownload,
  apiFetch as sharedApiFetch,
} from "@brownie/shared";
import { bearerFetch } from "./auth-transport";

/** The web app's `apiFetch`: every API request goes through `bearerFetch` (an embedded frame's token). */
export function apiFetch<T>(path: string, opts: Omit<ApiFetchOptions<T>, "fetchImpl">): Promise<T> {
  return sharedApiFetch(path, { ...opts, fetchImpl: bearerFetch });
}

/** A file from the API (an export's zip), through `bearerFetch` like every other request. */
export function apiDownload(path: string): Promise<Blob> {
  return sharedApiDownload(path, { fetchImpl: bearerFetch });
}

/** Hands the browser `blob` as a download named `fileName`. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  // The click has started the download; the URL is no longer needed.
  setTimeout(() => URL.revokeObjectURL(url));
}
