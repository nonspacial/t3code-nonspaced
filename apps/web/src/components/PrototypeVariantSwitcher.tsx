/**
 * PROTOTYPE switcher, throwaway. A floating bar that cycles `?variant=` on the current route with
 * ←/→ (buttons or arrow keys). Hidden in production builds. `children` adds per-prototype toggles.
 */
/* oxlint-disable t3code/no-untranslated-copy -- prototype stub data and dev-only switcher chrome */
import { useLocation, useRouter } from "@tanstack/react-router";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent } from "react";

import { PROTOTYPES_ENABLED } from "./hostedPrograms/hostedProgramsPrototypeStore";

function typingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.closest("input, textarea, select, [contenteditable], [role=menu], [role=dialog]") !==
      null
  );
}

export function PrototypeVariantSwitcher(props: {
  variants: readonly string[];
  current: string;
  names: Readonly<Record<string, string>>;
  children?: ReactNode;
  status?: ReactNode;
}) {
  const router = useRouter();
  const location = useLocation();
  const go = (step: number) => {
    const index = props.variants.indexOf(props.current);
    const next =
      props.variants[(index + step + props.variants.length) % props.variants.length] ??
      props.current;
    const params = new URLSearchParams(location.searchStr);
    params.set("variant", next);
    router.history.replace(
      `${location.pathname}?${params.toString()}${location.hash ? `#${location.hash}` : ""}`,
    );
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (typingTarget(event.target)) return;
    event.preventDefault();
    go(event.key === "ArrowLeft" ? -1 : 1);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- PROTOTYPE: global ←/→ to cycle variants
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  if (!PROTOTYPES_ENABLED) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[1000] flex justify-center px-4">
      <div className="pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-full bg-foreground px-2 py-1.5 text-background text-xs shadow-lg ring-1 ring-black/20">
        <button
          type="button"
          aria-label="Previous variant"
          className="flex size-6 cursor-pointer items-center justify-center rounded-full hover:bg-background/15"
          onClick={() => go(-1)}
        >
          <ChevronLeftIcon className="size-4" />
        </button>
        <span className="font-medium tabular-nums">
          {props.current} · {props.names[props.current] ?? ""}
        </span>
        <button
          type="button"
          aria-label="Next variant"
          className="flex size-6 cursor-pointer items-center justify-center rounded-full hover:bg-background/15"
          onClick={() => go(1)}
        >
          <ChevronRightIcon className="size-4" />
        </button>
        {props.children}
        {props.status ? (
          <span className="max-w-72 truncate border-background/20 border-l ps-2 opacity-70">
            {props.status}
          </span>
        ) : null}
      </div>
    </div>
  );
}
