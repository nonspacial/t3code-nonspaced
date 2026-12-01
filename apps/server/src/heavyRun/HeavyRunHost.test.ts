import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";

import * as HeavyRunHost from "./HeavyRunHost.ts";

describe("directCommand", () => {
  it.effect("starts a Windows batch file through cmd, and anything else as it is", () =>
    Effect.gen(function* () {
      const windows = (found: string) =>
        HeavyRunHost.directCommand("render", ["scene one.blend"], { PATH: "C:\\tools" }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(SpawnExecutableResolution, async () => found),
        );
      const batch = yield* windows("C:\\tools\\render.cmd");
      // One cmd line, each word escaped for cmd.
      expect(batch).toEqual({
        command: '^"C:\\tools\\render.cmd^" ^"scene^ one.blend^"',
        args: [],
        shell: true,
      });
      expect(yield* windows("C:\\tools\\render.exe")).toEqual({
        command: "C:\\tools\\render.exe",
        args: ["scene one.blend"],
        shell: false,
      });
      const linux = yield* HeavyRunHost.directCommand("./render.sh", ["x"], {}).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(linux).toEqual({ command: "./render.sh", args: ["x"], shell: false });
    }),
  );
});
