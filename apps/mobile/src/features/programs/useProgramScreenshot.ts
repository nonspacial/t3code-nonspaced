import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { hostedProgramEnvironment } from "../../state/hostedBlender";
import { useAtomCommand } from "../../state/use-atom-command";
import { mergeComposerDraftContent } from "../../state/use-composer-drafts";

/** A frame as a PNG data URL, in stream pixels. */
export interface ProgramFrame {
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

const BASE64_PREFIX = /^data:[^;,]+;base64,/;

/** A PNG frame as an image in the thread's message, named for the file it shows. */
const frameAttachment = (frame: ProgramFrame, name: string): DraftComposerImageAttachment => {
  const base64 = frame.dataUrl.replace(BASE64_PREFIX, "");
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return {
    id: uuidv4(),
    type: "image",
    name: `${name}.png`,
    mimeType: "image/png",
    sizeBytes: Math.floor((base64.length * 3) / 4) - padding,
    dataUrl: frame.dataUrl,
    previewUri: frame.dataUrl,
  };
};

/**
 * Screenshot, as web's: Blender's own render of its viewport, or the stream's frame when Blender
 * can't answer (as while an agent holds it), added to the thread's message to send.
 */
export function useProgramScreenshot(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly role?: "master";
  /** The file shown, which names the image. */
  readonly name: string;
  /** The stream's frame now; null without one. */
  readonly streamFrame: () => Promise<ProgramFrame | null>;
}) {
  const gt = useGT();
  const captureView = useAtomCommand(hostedProgramEnvironment.captureView, {
    reportFailure: false,
  });
  const [taking, setTaking] = useState(false);
  const [added, setAdded] = useState(false);
  const take = async () => {
    setTaking(true);
    setAdded(false);
    const result = await captureView({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        ...(props.role === undefined ? {} : { role: props.role }),
      },
    });
    const frame = result._tag === "Success" ? result.value.screenshot : await props.streamFrame();
    if (frame === null) {
      setTaking(false);
      return Dialog.alert(
        gt`Couldn't take a screenshot`,
        gt`The stream has no picture yet. Try again once it shows the program.`,
      );
    }
    const merged = await mergeComposerDraftContent(
      scopedThreadKey(props.environmentId, props.threadId),
      { text: "", attachments: [frameAttachment(frame, props.name)] },
    ).finally(() => setTaking(false));
    if (merged.skippedAttachmentCount > 0) {
      return Dialog.alert(
        gt`Couldn't add the screenshot`,
        gt`The message already has as many attachments as it can take.`,
      );
    }
    setAdded(true);
  };
  return { taking, added, dismiss: () => setAdded(false), take: () => void take() };
}
