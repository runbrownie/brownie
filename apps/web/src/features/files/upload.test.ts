import { afterEach, expect, test, vi } from "vitest";
import { ZodError } from "zod";
import { uploadFile } from "./upload";

/** An XMLHttpRequest that answers `status` with `body` once sent. */
function fakeXhr(status: number, body: string) {
  return class {
    status = 0;
    responseText = "";
    upload: { onprogress?: (p: { loaded: number }) => void } = {};
    onload?: () => void;
    onerror?: () => void;
    withCredentials = false;
    open() {}
    setRequestHeader() {}
    send() {
      queueMicrotask(() => {
        this.status = status;
        this.responseText = body;
        try {
          this.onload?.();
        } catch {
          // A browser drops what the handler throws: the caller is never told.
        }
      });
    }
  };
}

afterEach(() => vi.unstubAllGlobals());

test("an upload whose answer isn't an uploaded file rejects instead of hanging", async () => {
  vi.stubGlobal("XMLHttpRequest", fakeXhr(200, JSON.stringify({ unexpected: true })));
  await expect(
    uploadFile("/api/projects/everyone/files", "report.pdf", new File(["x"], "report.pdf"), {
      replace: false,
    }),
  ).rejects.toBeInstanceOf(ZodError);
});
