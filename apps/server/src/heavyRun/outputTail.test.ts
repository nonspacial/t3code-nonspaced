// oxlint-disable effecttsgo/node-builtin-import -- Runs the tail in its own Node, so a quadratic one is stopped instead of stalling the suite.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";

import { outputTail } from "./outputTail.ts";

const encode = (text: string) => new TextEncoder().encode(text);

/** The tail of `text`, worked out by a separate Node that is killed after `limitMs`. */
const tailWithin = (text: string, limitMs: number) =>
  NodeChildProcess.spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { outputTail } = await import(process.argv[1]);
       const text = await new Response(process.stdin).text();
       process.stdout.write(outputTail(new TextEncoder().encode(text)));`,
      NodeURL.fileURLToPath(new URL("./outputTail.ts", import.meta.url)),
    ],
    { input: text, encoding: "utf8", timeout: limitMs },
  );

describe("outputTail", () => {
  it("keeps only a redrawn line's last state, and a \\r that ends a line", () => {
    expect(outputTail(encode("a\r\nloading 10%\rloading 99%\rdone\nnext\r"))).toBe("a\r\ndone");
    const redraws = Array.from({ length: 8000 }, (_, index) => `${index}%`).join("\r");
    expect(outputTail(encode(`${redraws}\nend`))).toBe("7999%\nend");
  });

  it("works through 64 KiB of one line in one linear pass", () => {
    // The quadratic regex took about 7 s here; a linear pass, a few milliseconds plus Node's start.
    const done = tailWithin("x".repeat(64 * 1024), 3_000);
    expect(done.error).toBeUndefined();
    expect(done.stdout).toBe(`…${"x".repeat(4000)}`);
  });
});
