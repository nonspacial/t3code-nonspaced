const TAIL_LINES = 40;
const TAIL_CHARS = 4000;

/** A progress line redrawn with \r keeps only its last state; a \r ending the line stays. */
const lastRedraw = (line: string, ended: boolean) => {
  const kept = ended && line.endsWith("\r") ? "\r" : "";
  const body = kept === "" ? line : line.slice(0, -1);
  return body.slice(body.lastIndexOf("\r") + 1) + kept;
};

/** The end of what a run printed, as the agent would see it at the bottom of a terminal. */
export const outputTail = (bytes: Uint8Array) => {
  const lines = new TextDecoder()
    .decode(bytes)
    .replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .split("\n");
  // One pass per line: a regex that backtracks over a long line without \r is quadratic.
  const text = lines.map((line, index) => lastRedraw(line, index < lines.length - 1)).join("\n");
  const tail = text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
  return tail.length <= TAIL_CHARS ? tail : `…${tail.slice(-TAIL_CHARS)}`;
};
