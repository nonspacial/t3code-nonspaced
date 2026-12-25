// An agent's copy-back of Blender objects without a hosted Blender: `blender -b` opens the master,
// appends the named objects from the working copy over it, and saves the result for T3 to put in
// the master's place. Kept as a string so it ships inside the server bundle.
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as HeavyRunQueue from "../heavyRun/HeavyRunQueue.ts";

const COPY_BACK_RESULT_PREFIX = "T3_COPY_BACK_RESULT ";

// Python, run with `--python` after the master loads. `args` comes after `--` as JSON.
const BLENDER_COPY_BACK_SOURCE = String.raw`
import json
import os
import sys

import bpy


def finish(result):
    print("${COPY_BACK_RESULT_PREFIX}" + json.dumps(result), flush=True)
    os._exit(0)


args = json.loads(sys.argv[sys.argv.index("--") + 1])
master, copy, names = args["master"], args["copy"], args["objects"]

# The file open is the master.
if os.path.realpath(bpy.data.filepath) != os.path.realpath(master):
    finish({"status": "notMaster", "open": bpy.data.filepath})

scene = bpy.data.scenes[0]

# No marker: this Blender only writes a file of its own beside the master. T3 checked before
# starting it that the master is still the version the copy was made from, or the one the user
# agreed to copy back over, and replaces the master only while it still is.
kinds = [
    p.identifier
    for p in bpy.data.bl_rna.properties
    if p.type == "COLLECTION"
    and p.identifier
    not in ("all_ids", "window_managers", "libraries", "workspaces", "screens", "scenes")
]

with bpy.data.libraries.load(copy, link=False) as (source, loaded):
    in_copy = {kind: set(getattr(source, kind, [])) for kind in kinds}
missing = [name for name in names if name not in in_copy["objects"]]
if missing:
    finish({"status": "notInCopy", "objects": missing})

# The master's datablocks named as one in the copy step aside first, so everything appended
# keeps its name in the copy, suffix and all, and is matched to the master's by that name.
aside = {}
for kind in kinds:
    for item in list(getattr(bpy.data, kind)):
        if item.library is None and item.name in in_copy[kind]:
            original = item.name
            item.name = "⁣t3-" + str(len(aside))
            aside[(kind, original)] = item
before = {kind: {item.as_pointer() for item in getattr(bpy.data, kind)} for kind in kinds}

with bpy.data.libraries.load(copy, link=False) as (source, loaded):
    loaded.objects = list(names)

# Each object's collections in the copy, by name; None is its scene's own collection.
places = {}
with bpy.data.temp_data() as temp:
    with temp.libraries.load(copy, link=True) as (source, linked):
        linked.scenes = list(source.scenes)
    for collection in temp.collections:
        for ob in collection.objects:
            places.setdefault(ob.name, []).append(collection.name)
    for each in temp.scenes:
        for ob in each.collection.objects:
            places.setdefault(ob.name, []).append(None)

# Everything the objects use comes with them. The master hasn't changed since the copy was
# made, so its datablock of the same name is the one the copy started from: the copy's replaces it.
arrived = [
    (kind, item)
    for kind in kinds
    for item in getattr(bpy.data, kind)
    if item.as_pointer() not in before[kind] and item.library is None
]
replaced, added, also = [], [], []
for kind, item in arrived:
    old = aside.pop((kind, item.name), None)
    if old is not None:
        old.user_remap(item)
        getattr(bpy.data, kind).remove(old)
        if kind == "objects" and item.name in names:
            replaced.append(item.name)
        else:
            also.append(kind + ":" + item.name)
    elif kind == "objects":
        added.append(item.name)
# The master's own that nothing replaced get their names back.
for (kind, original), item in aside.items():
    item.name = original

scene_collection = []
for kind, ob in arrived:
    if kind != "objects":
        continue
    original = ob.name
    wanted = places.get(original) or []
    targets = [
        scene.collection if name is None else bpy.data.collections.get(name) for name in wanted
    ]
    if wanted and None not in targets:
        for collection in list(ob.users_collection):
            if collection not in targets:
                collection.objects.unlink(ob)
        for collection in targets:
            if ob.name not in collection.objects:
                collection.objects.link(ob)
    elif not ob.users_collection:
        scene.collection.objects.link(ob)
        scene_collection.append(original)

for library in list(bpy.data.libraries):
    if os.path.realpath(bpy.path.abspath(library.filepath)) == os.path.realpath(copy):
        bpy.data.libraries.remove(library)

# No undo step: a headless Blender keeps no undo history. T3 keeps the master's last version
# beside it instead.
bpy.ops.wm.save_as_mainfile(
    filepath=args["out"], copy=True, relative_remap=False, check_existing=False
)
finish(
    {
        "status": "copied",
        "replaced": sorted(replaced),
        "added": sorted(added),
        "alsoReplaced": sorted(also),
        "sceneCollection": sorted(scene_collection),
    }
)
`;

const ScriptResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("copied"),
    replaced: Schema.Array(Schema.String),
    added: Schema.Array(Schema.String),
    alsoReplaced: Schema.Array(Schema.String),
    sceneCollection: Schema.Array(Schema.String),
  }),
  Schema.Struct({ status: Schema.Literal("notMaster"), open: Schema.String }),
  Schema.Struct({ status: Schema.Literal("notInCopy"), objects: Schema.Array(Schema.String) }),
]);
const decodeResult = Schema.decodeUnknownOption(Schema.fromJsonString(ScriptResult));

/** What the script reads after `--`. */
const encodeArgs = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      master: Schema.String,
      copy: Schema.String,
      objects: Schema.Array(Schema.String),
      out: Schema.String,
    }),
  ),
);

export type BlenderCopyBackReport = Extract<typeof ScriptResult.Type, { status: "copied" }>;

/** Why a copy-back stopped before anything replaced the master, each in the agent's words. */
export class BlenderCopyBackStopped extends Schema.TaggedError<BlenderCopyBackStopped>()(
  "BlenderCopyBackStopped",
  {
    reason: Schema.Literals([
      "scriptUnwritten",
      "sizeUnread",
      "argsUnencoded",
      "queueFailed",
      "cancelled",
      "blenderFailed",
      "notMaster",
      "notInCopy",
    ]),
    /** With `cancelled`: why the queue didn't start it. */
    refused: Schema.optionalKey(Schema.String),
    exitCode: Schema.optionalKey(Schema.Number),
    /** With `notMaster`: the file Blender opened. */
    open: Schema.optionalKey(Schema.String),
    /** With `notInCopy`: the names the working copy lacks. */
    objects: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * With `blenderFailed`: the end of Blender's output, at most 2,000 characters, so the agent
     * sees why it stopped (the one exception to keeping output out of errors).
     */
    output: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const couldNot = (what: string) =>
      `T3 couldn't run Blender to copy back (it couldn't ${what}), so the master is as it was.`;
    switch (this.reason) {
      case "scriptUnwritten":
        return couldNot("write the copy-back script beside the master");
      case "sizeUnread":
        return couldNot("read the size of the master or the working copy");
      case "argsUnencoded":
        return couldNot("encode what to copy back");
      case "queueFailed":
        return couldNot("queue or follow the run in the machine's heavy-run queue");
      case "cancelled":
        return this.refused === undefined
          ? "The copy-back was cancelled, so the master is as it was."
          : `The copy-back was cancelled before it started: ${this.refused}. The master is as it was.`;
      case "blenderFailed":
        return `Blender stopped before it saved (exit code ${this.exitCode ?? "unknown"}), so the master is as it was.`;
      case "notMaster":
        return `Blender opened ${this.open ?? "another file"}, not the master, so nothing was copied.`;
      case "notInCopy":
        return `Your working copy has no object named ${(this.objects ?? []).map((name) => `"${name}"`).join(", ")}, so nothing was copied. Pass the names as your working copy has them. Copy-back never deletes an object from the master: ask the user to do that.`;
    }
  }
}

const KEPT_OUTPUT = 2_000;

/**
 * The memory a copy-back holds: Blender itself, the master open, the copy read twice (its
 * objects appended, its collections linked to place them). Measured on Blender 5.3.1: 0.4 GB
 * for a 120 KB master, 1.8 GB for a 250 MB master and its copy.
 */
const copyBackBudget = (masterBytes: number, copyBytes: number) =>
  512 * 1024 ** 2 + 4 * (masterBytes + copyBytes);

/**
 * Runs the copy-back script on `master` through the machine's heavy-run queue, held by the
 * thread, and answers what it copied. The script and its saved file go in `out`'s folder.
 */
export const runBlenderCopyBack = Effect.fn("BlenderCopyBack.run")(function* (input: {
  readonly queue: Pick<HeavyRunQueue.HeavyRunQueue["Service"], "request">;
  readonly holder: ThreadId;
  readonly program: string;
  readonly master: string;
  readonly copy: string;
  readonly out: string;
  readonly objects: ReadonlyArray<string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stopped = (reason: BlenderCopyBackStopped["reason"]) => (cause: unknown) =>
    new BlenderCopyBackStopped({ reason, cause });
  const script = path.join(path.dirname(input.out), "t3_copy_back.py");
  yield* fileSystem
    .writeFileString(script, BLENDER_COPY_BACK_SOURCE)
    .pipe(Effect.mapError(stopped("scriptUnwritten")));
  const sizeOf = (file: string) =>
    fileSystem.stat(file).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.mapError(stopped("sizeUnread")),
    );
  const budgetBytes = copyBackBudget(yield* sizeOf(input.master), yield* sizeOf(input.copy));
  const args = yield* encodeArgs({
    master: input.master,
    copy: input.copy,
    objects: input.objects,
    out: input.out,
  }).pipe(Effect.mapError(stopped("argsUnencoded")));
  let output = "";
  const decoder = new TextDecoder();
  const ended = yield* input.queue
    .request({
      holder: input.holder,
      command: input.program,
      args: [
        "-b",
        // Nothing of the user's Blender runs: no add-ons, no startup file, no scripts in the file.
        "--factory-startup",
        "--disable-autoexec",
        "-noaudio",
        input.master,
        "--python-exit-code",
        "2",
        "--python",
        script,
        "--",
        args,
      ],
      cwd: path.dirname(input.master),
      budgetBytes,
      label: `copy back ${path.basename(input.master)}`,
      onOutput: (chunk) =>
        Effect.sync(() => {
          output = (output + decoder.decode(chunk, { stream: true })).slice(-64 * 1024);
        }),
    })
    .pipe(Stream.runLast, Effect.mapError(stopped("queueFailed")));
  const last = ended._tag === "Some" ? ended.value : undefined;
  if (last?.type !== "finished" || last.cancelled) {
    return yield* new BlenderCopyBackStopped({
      reason: "cancelled",
      ...(last?.type === "cancelled" && last.refused !== undefined
        ? { refused: last.refused }
        : {}),
    });
  }
  const line = output
    .split("\n")
    .findLast((each) => each.startsWith(COPY_BACK_RESULT_PREFIX))
    ?.slice(COPY_BACK_RESULT_PREFIX.length);
  const result = line === undefined ? undefined : decodeResult(line);
  if (result === undefined || result._tag === "None" || last.exitCode !== 0) {
    return yield* new BlenderCopyBackStopped({
      reason: "blenderFailed",
      exitCode: last.exitCode,
      output: output.slice(-KEPT_OUTPUT),
    });
  }
  const report = result.value;
  switch (report.status) {
    case "copied":
      return report;
    case "notMaster":
      return yield* new BlenderCopyBackStopped({ reason: "notMaster", open: report.open });
    case "notInCopy":
      return yield* new BlenderCopyBackStopped({ reason: "notInCopy", objects: report.objects });
  }
});
