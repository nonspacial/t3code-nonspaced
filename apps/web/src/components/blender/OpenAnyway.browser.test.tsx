import "~/index.css";

import { HostedBlenderError } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { useOpenAnyway } from "./OpenAnyway";

/** An open refused for memory, as the server says it: who holds how much. */
const refused = new HostedBlenderError({
  reason: "notEnoughMemory",
  memoryHolders: ["thread-9 (Blender (city.blend)) is a hosted program using 30.0 GB"],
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
      "Not enough memory: thread-9 (Blender (city.blend)) is a hosted program using 30.0 GB. Open anyway?",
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
