import "~/index.css";

import { HostedBlenderError } from "@t3tools/contracts/hostedBlender";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useOpenAnyway } from "./OpenAnyway";

/** An open refused for memory, as the server says it: who holds how much. */
const refused = new HostedBlenderError({
  reason: "notEnoughMemory",
  memoryShort: "memory",
  memoryHolders: [
    { kind: "program", name: "Blender (city.blend)", holder: "thread-9", bytes: 30 * 1024 ** 3 },
    { kind: "heavyRun", name: "render.py", holder: "thread-4", bytes: 12 * 1024 ** 3 },
  ],
});

function Opener(props: {
  readonly error: unknown;
  readonly openAnyway: () => void;
  readonly onCancel: () => void;
  readonly asked: (asked: boolean) => void;
}) {
  const memory = useOpenAnyway();
  return (
    <>
      <button
        type="button"
        onClick={() => props.asked(memory.ask(props.error, props.openAnyway, props.onCancel))}
      >
        Open
      </button>
      {memory.dialog}
    </>
  );
}

it("asks the person who holds the memory, and opens anyway only on their yes", async () => {
  const openAnyway = vi.fn();
  const onCancel = vi.fn();
  const asked = vi.fn();
  await using screen = await render(
    <Opener error={refused} openAnyway={openAnyway} onCancel={onCancel} asked={asked} />,
  );
  await screen.getByRole("button", { name: "Open" }).click();
  expect(asked).toHaveBeenLastCalledWith(true);
  const dialog = page.getByRole("alertdialog");
  await expect
    .element(dialog)
    .toMatchTextContent(
      "Not enough memory: Blender (city.blend) holds 30.0 GB and render.py holds 12.0 GB. Open anyway?",
    );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(onCancel).toHaveBeenCalledOnce();
  expect(openAnyway).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Open" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Open anyway" }).click();
  expect(openAnyway).toHaveBeenCalledOnce();
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
});

it("says when it is GPU memory that is short, and who holds it", async () => {
  const asked = vi.fn();
  await using screen = await render(
    <Opener
      error={
        new HostedBlenderError({
          reason: "notEnoughMemory",
          memoryShort: "gpuMemory",
          memoryHolders: [
            {
              kind: "program",
              name: "Blender (city.blend)",
              holder: "thread-9",
              bytes: 4 * 1024 ** 3,
              gpuBytes: 3 * 1024 ** 3,
            },
          ],
        })
      }
      openAnyway={vi.fn()}
      onCancel={vi.fn()}
      asked={asked}
    />,
  );
  await screen.getByRole("button", { name: "Open" }).click();
  await expect
    .element(page.getByRole("alertdialog"))
    .toMatchTextContent(
      "Not enough GPU memory: Blender (city.blend) holds 3.00 GB of GPU memory. Open anyway?",
    );
});

it("leaves every other refusal to its caller", async () => {
  const asked = vi.fn();
  await using screen = await render(
    <Opener
      error={new HostedBlenderError({ reason: "desktopOpen" })}
      openAnyway={vi.fn()}
      onCancel={vi.fn()}
      asked={asked}
    />,
  );
  await screen.getByRole("button", { name: "Open" }).click();
  expect(asked).toHaveBeenLastCalledWith(false);
  await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
});
