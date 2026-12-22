import { expect, test } from "vitest";
import { fingerprintText, hostKeyText } from "./host-key-format";

test("a stored host key reads as its fingerprint, then its type in brackets", () => {
  expect(hostKeyText("ssh-ed25519 SHA256:abc+/123")).toBe("SHA256:abc+/123 (ssh-ed25519)");
  expect(hostKeyText("ecdsa-sha2-nistp256 SHA256:xyz")).toBe("SHA256:xyz (ecdsa-sha2-nistp256)");
});

test("the pin step's key reads the same way", () => {
  expect(fingerprintText("SHA256:abc", "ssh-ed25519")).toBe(hostKeyText("ssh-ed25519 SHA256:abc"));
});

test("anything that isn't a type and a SHA256 fingerprint is shown as it came", () => {
  expect(hostKeyText("something else")).toBe("something else");
});
