// oxlint-disable effecttsgo/node-builtin-import -- each kept frame gets its own random name.
import * as NodeCrypto from "node:crypto";

import type {
  HostedProgramProfileId,
  HostedProgramTestScreenshot,
  HostedProgramTested,
} from "@t3tools/contracts/hostedProgram";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ProgramTest } from "./HostedProgram.ts";
import * as HostedBlenderSetup from "./HostedBlenderSetup.ts";
import { HostedProgramProfiles, testedNow, testedProgramOf } from "./HostedProgramProfiles.ts";
import { revisionOf } from "./profileConfirmation.ts";
import { stateRootOf } from "./stateDirs.ts";

/**
 * T3's tested marks: a launch that showed a window its rule matched and then answered a close
 * marks its profile tested, never an agent's word. A mark is of one revision and one program, so
 * any change to the profile drops it (`HostedProgramProfiles` does on every write).
 */
export class ProgramTestMarks extends Context.Service<
  ProgramTestMarks,
  {
    /** Marks the test's profile tested, if the test ran the profile as it is now. */
    readonly mark: (test: ProgramTest) => Effect.Effect<void>;
    /** The screenshot kept with the profile's current mark; null without one. */
    readonly screenshot: (
      profile: HostedProgramProfileId,
    ) => Effect.Effect<HostedProgramTestScreenshot>;
  }
>()("t3/hostedProgram/ProgramTestMarks") {}

const make = Effect.gen(function* () {
  const profileService = yield* HostedProgramProfiles;
  // Blender's mark is of the Blender its setup found, which the profiles read from setup.
  const setup = yield* Effect.serviceOption(HostedBlenderSetup.HostedBlenderSetup);
  const withSetup = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Option.isSome(setup)
      ? effect.pipe(Effect.provideService(HostedBlenderSetup.HostedBlenderSetup, setup.value))
      : effect;
  const resolve = (id: HostedProgramProfileId) => withSetup(profileService.get(id));
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dirOf = (id: string) => stateRootOf(path, config.stateDir, id);
  const framePath = (id: string, frame: string) => path.join(dirOf(id), `tested-${frame}.png`);
  // One mark at a time: a frame is written, referenced and the others removed in one turn.
  const lock = yield* Semaphore.make(1);

  /** Removes the profile's frames but `keep`, the one its mark references now. */
  const dropFramesBut = (id: string, keep: string | undefined) =>
    fileSystem.readDirectory(dirOf(id)).pipe(
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter(
            (name) =>
              name.startsWith("tested") &&
              name.endsWith(".png") &&
              name !== (keep === undefined ? "" : `tested-${keep}.png`),
          ),
          (name) => fileSystem.remove(path.join(dirOf(id), name), { force: true }),
          { discard: true },
        ),
      ),
      Effect.ignore,
    );

  /** The frame under its own name, which only this test's mark references; none if not kept. */
  const keepFrame = Effect.fn("ProgramTestMarks.keepFrame")(
    function* (id: string, png: Uint8Array) {
      const frame = NodeCrypto.randomUUID();
      const file = framePath(id, frame);
      yield* fileSystem.makeDirectory(dirOf(id), { recursive: true });
      yield* fileSystem.writeFile(`${file}.tmp`, png);
      yield* fileSystem.rename(`${file}.tmp`, file);
      return frame;
    },
    Effect.catch((cause) =>
      Effect.logWarning("couldn't keep a tested profile's screenshot", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  const mark: ProgramTestMarks["Service"]["mark"] = Effect.fn("ProgramTestMarks.mark")(
    function* (test) {
      const id = test.profile.id;
      const resolved = yield* resolve(id);
      if (resolved === undefined) return;
      // A plugin's word counts only for a profile a person stands behind: an agent's profile can
      // name a plugin its agent wrote. T3's own sight of a prompt or a clean exit always counts.
      if (test.evidence === "hook" && !resolved.confirmed) return;
      const revision = revisionOf(test.profile);
      // A test of an earlier version, or of another program than the profile runs now, marks
      // nothing: the profile, or the program it runs (a built-in's version as the launch found
      // it), changed while it ran.
      if (revision !== resolved.revision) return;
      const program = testedProgramOf(resolved);
      if (program.program === undefined || program.program !== test.program) return;
      if (program.version !== test.version) return;
      const at = DateTime.formatIso(yield* DateTime.now);
      const earlier = (yield* settings.getSettings).hostedPrograms.tested?.[id];
      // A routine close with no screenshot, of the build a screenshot-backed mark is of, keeps it.
      if (
        test.frame === null &&
        earlier?.frame !== undefined &&
        earlier.revision === revision &&
        earlier.program === program.program &&
        earlier.version === program.version
      ) {
        yield* settings.updateHostedProgramProfiles((current) =>
          Effect.succeed({ tested: { ...current.tested, [id]: { ...earlier, at } } }),
        );
        return;
      }
      const frame = test.frame === null ? undefined : yield* keepFrame(id, test.frame.png);
      const tested: HostedProgramTested = {
        at,
        revision,
        ...program,
        threadId: test.threadId,
        screenshot: frame !== undefined,
        ...(frame === undefined ? {} : { frame }),
      };
      yield* settings.updateHostedProgramProfiles((current) =>
        Effect.succeed({ tested: { ...current.tested, [id]: tested } }),
      );
      yield* dropFramesBut(id, frame);
    },
    (effect) => lock.withPermits(1)(effect),
    Effect.catchCause((cause) =>
      Effect.logWarning("couldn't mark a hosted program profile tested", { cause }),
    ),
  );

  const screenshot: ProgramTestMarks["Service"]["screenshot"] = Effect.fn(
    "ProgramTestMarks.screenshot",
  )(
    function* (id) {
      // Chosen and read under the lock a mark publishes its frame under; reading changes nothing.
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* settings.getSettings;
          const resolved = yield* resolve(id);
          const tested = current.hostedPrograms.tested?.[id];
          if (
            resolved === undefined ||
            tested?.frame === undefined ||
            !testedNow(resolved, tested)
          ) {
            return { screenshot: null };
          }
          const png = yield* fileSystem.readFile(framePath(id, tested.frame));
          return {
            screenshot: {
              mimeType: "image/png" as const,
              data: Buffer.from(png).toString("base64"),
            },
          };
        }),
      );
    },
    Effect.orElseSucceed((): HostedProgramTestScreenshot => ({ screenshot: null })),
  );

  // A mark a profile's change cleared, or one replaced, takes its frame with it.
  yield* forkParked(
    Stream.unwrap(settings.subscribeChanges).pipe(
      Stream.map((next) => next.hostedPrograms.tested ?? {}),
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
      // The marks as stored once the lock is held, never as this event saw them: a newer mark
      // may have published its frame since.
      Stream.runForEach(() =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const latest = (yield* settings.getSettings).hostedPrograms.tested ?? {};
            const ids = yield* fileSystem
              .readDirectory(path.join(config.stateDir, "hosted-programs"))
              .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
            yield* Effect.forEach(ids, (id) => dropFramesBut(id, latest[id]?.frame), {
              discard: true,
            });
          }),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("tested marks stopped following settings", { cause }),
      ),
    ),
  );

  return ProgramTestMarks.of({ mark, screenshot });
});

export const layer = Layer.effect(ProgramTestMarks, make);
