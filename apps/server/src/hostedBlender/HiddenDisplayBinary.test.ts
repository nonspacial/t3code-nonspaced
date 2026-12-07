import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as HiddenDisplayBinary from "./HiddenDisplayBinary.ts";

const writeBinary = Effect.fn(function* (binaryPath: string, mode: number) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(binaryPath), { recursive: true });
  yield* fileSystem.writeFileString(binaryPath, "binary");
  yield* fileSystem.chmod(binaryPath, mode);
});

const makeService = (
  projectDirectory: string,
  baseDir: string,
  host: {
    readonly platform: NodeJS.Platform;
    readonly libc?: "gnu" | "musl";
    readonly env?: NodeJS.ProcessEnv;
    readonly configPath?: string;
  },
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return yield* HiddenDisplayBinary.make().pipe(
      Effect.provideService(ServerConfig.ServerConfig, {
        ...config,
        hiddenDisplayPath: host.configPath,
      }),
    );
  }).pipe(
    Effect.provide(ServerConfig.layerTest(projectDirectory, baseDir)),
    Effect.provideService(HostProcess.Platform, host.platform),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.LinuxLibc, host.libc ?? "gnu"),
    Effect.provideService(HostProcess.Environment, host.env ?? {}),
  );

describe("HiddenDisplayBinary", () => {
  it.effect("resolves the helper staged beside the standalone CLI", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hidden-display-" });
      const cliDirectory = path.join(baseDir, "t3-linux-x64");
      const binaryPath = path.join(cliDirectory, "hidden-display/linux-x64/t3-hidden-display");
      yield* writeBinary(binaryPath, 0o755);

      const service = yield* makeService(baseDir, baseDir, { platform: "linux" }).pipe(
        Effect.provideService(Path.Path, {
          ...path,
          resolve: (...segments) =>
            path.resolve(
              ...segments.map((segment) =>
                segment === import.meta.dirname ? cliDirectory : segment,
              ),
            ),
        }),
      );
      assert.equal(yield* service.resolve, binaryPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
