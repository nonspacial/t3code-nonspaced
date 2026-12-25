import type { BlendPreview } from "@t3tools/contracts/blendPreview";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { formatAttachmentSize } from "../state/attachments.ts";

export interface BlendFactRow {
  readonly label: string;
  /** One value, or one per linked file. */
  readonly values: ReadonlyArray<string>;
  /** Paths, shown whole one per line rather than truncated. */
  readonly paths?: true;
}

/** The scene facts web and mobile list for a `.blend`. */
export function blendFactRows(
  preview: BlendPreview,
  resolve: M = mSource,
  locale?: string,
): ReadonlyArray<BlendFactRow> {
  const row = (label: string, ...values: string[]) => ({ label, values });
  const size = row(
    resolve(msg({ context: "file size" })`Size`),
    formatAttachmentSize(preview.byteLength, resolve, locale),
  );
  if (preview.partial === true) {
    return [
      row(
        resolve(msg({ context: "what a Blender file holds" })`Contents`),
        // A compressed file can stop being read before its size is known, and a small one with
        // many blocks can pass a read limit: neither is known to be large.
        preview.large === true && preview.sizeUnknown !== true
          ? resolve(msg("Not read for a file this large"))
          : resolve(msg("More than T3 Code reads for a preview")),
      ),
      size,
    ];
  }
  const rows: BlendFactRow[] = [];
  if (preview.scene) {
    rows.push(row(resolve(msg({ context: "a Blender scene" })`Scene`), preview.scene.name));
    rows.push(
      row(
        resolve(msg({ context: "an animation's frame range" })`Frames`),
        resolve(msg`${{ start: preview.scene.frameStart }}–${{ end: preview.scene.frameEnd }}`),
      ),
    );
  }
  if (preview.scenes > 1) rows.push(row(resolve(msg("Scenes")), preview.scenes.toLocaleString()));
  rows.push(
    row(resolve(msg({ context: "Blender objects" })`Objects`), preview.objects.toLocaleString()),
  );
  rows.push(row(resolve(msg("Meshes")), preview.meshes.toLocaleString()));
  rows.push(row(resolve(msg("Materials")), preview.materials.toLocaleString()));
  if (preview.libraries.length > 0)
    rows.push({
      label: resolve(msg("Linked files")),
      // As saved: `//` starts a path relative to the .blend, as Blender shows it.
      values: preview.libraries,
      paths: true,
    });
  rows.push(size);
  return rows;
}
