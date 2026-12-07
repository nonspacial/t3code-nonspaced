import type {
  HostedProgramProfileId,
  HostedProgramTestScreenshot,
  HostedProgramTested,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ProgramTest } from "./HostedBlender.ts";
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
>()("t3/hostedBlender/ProgramTestMarks") {}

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
  const screenshotPath = (id: string) =>
    path.join(stateRootOf(path, config.stateDir, id), "tested.png");

  const keepScreenshot = Effect.fn("ProgramTestMarks.keepScreenshot")(
    function* (id: string, png: Uint8Array | null) {
      const file = screenshotPath(id);
      if (png === null) {
        yield* fileSystem.remove(file, { force: true });
        return false;
      }
      yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
      const staging = `${file}.${process.pid}.tmp`;
      yield* fileSystem.writeFile(staging, png);
      yield* fileSystem.rename(staging, file);
      return true;
    },
    Effect.catch((cause) =>
      Effect.logWarning("couldn't keep a tested profile's screenshot", { cause }).pipe(
        Effect.as(false),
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
      // nothing: the profile, or the program it runs, changed while it ran.
      if (revision !== resolved.revision) return;
      const program = testedProgramOf(resolved);
      if (program.program === undefined || program.program !== test.program) return;
      const screenshot = yield* keepScreenshot(id, test.frame?.png ?? null);
      const tested: HostedProgramTested = {
        at: DateTime.formatIso(yield* DateTime.now),
        revision,
        ...program,
        threadId: test.threadId,
        screenshot,
      };
      yield* settings.updateHostedProgramProfiles((current) =>
        Effect.succeed({ tested: { ...current.tested, [id]: tested } }),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("couldn't mark a hosted program profile tested", { cause }),
    ),
  );

  const screenshot: ProgramTestMarks["Service"]["screenshot"] = Effect.fn(
    "ProgramTestMarks.screenshot",
  )(
    function* (id) {
      const current = yield* settings.getSettings;
      const resolved = yield* resolve(id);
      const tested = current.hostedPrograms.tested?.[id];
      if (resolved === undefined || tested?.screenshot !== true || !testedNow(resolved, tested)) {
        return { screenshot: null };
      }
      const png = yield* fileSystem.readFile(screenshotPath(id));
      return {
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(png).toString("base64"),
        },
      };
    },
    Effect.orElseSucceed((): HostedProgramTestScreenshot => ({ screenshot: null })),
  );

  return ProgramTestMarks.of({ mark, screenshot });
});

export const layer = Layer.effect(ProgramTestMarks, make);
