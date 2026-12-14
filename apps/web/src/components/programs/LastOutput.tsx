import { T } from "gt-react";

/** A program's last lines of output as it exited, which usually say why it didn't start. */
export function LastOutput(props: { readonly lines: ReadonlyArray<string> }) {
  return (
    <div className="mt-2">
      <T>Its last output:</T>
      <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap text-left font-mono text-xs">
        {props.lines.join("\n")}
      </pre>
    </div>
  );
}
