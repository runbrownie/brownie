import ssh2 from "ssh2";
import { expect, test } from "vitest";
import { ed25519KeyPair } from "./key-pair.ts";

// About one pair in 300 as ssh2 makes them can't be read back (#480), so this many would surely hold some.
test("every Ed25519 pair can be read back, private and public", () => {
  const unreadable = Array.from({ length: 3000 }, () => ed25519KeyPair("c")).filter((pair) =>
    [pair.private, pair.public].some((key) => {
      try {
        return ssh2.utils.parseKey(key) instanceof Error;
      } catch {
        return true;
      }
    }),
  );

  expect(unreadable).toHaveLength(0);
});
