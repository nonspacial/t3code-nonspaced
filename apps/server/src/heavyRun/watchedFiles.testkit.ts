import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

export type FileOp = "write" | "rename" | "remove";

/**
 * The real file system, telling `seen` of each write, rename (by its new path) and removal
 * once it has succeeded or failed, so a test waits on that instead of polling for files.
 */
export const watchedFiles = (seen: (op: FileOp, path: string) => Effect.Effect<unknown>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return {
        ...fs,
        writeFileString: (path, data, options) =>
          fs.writeFileString(path, data, options).pipe(Effect.ensuring(seen("write", path))),
        rename: (from, to) => fs.rename(from, to).pipe(Effect.ensuring(seen("rename", to))),
        remove: (path, options) =>
          fs.remove(path, options).pipe(Effect.ensuring(seen("remove", path))),
      } satisfies FileSystem.FileSystem;
    }),
  );
