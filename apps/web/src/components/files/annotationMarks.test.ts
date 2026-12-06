import { describe, expect, it } from "vite-plus/test";

import { arrowHead, markTargets, touchesMark } from "./annotationMarks";
import { markSamples } from "./modelAnnotation";

const size = { width: 400, height: 300 };

describe("markTargets", () => {
  it("sends a line and an arrow as strokes, the arrow's samples starting at its tip", () => {
    const tail = { x: 20, y: 150 };
    const tip = { x: 380, y: 150 };
    const { regions, strokes } = markTargets([
      {
        id: "stroke_1",
        drawing: { kind: "line", points: [tail, tip], color: "#ef4444", width: 4 },
      },
      {
        id: "stroke_2",
        drawing: { kind: "arrow", points: [tail, tip], color: "#d946ef", width: 4 },
      },
    ]);
    expect(regions).toEqual([]);
    expect(strokes.map((stroke) => stroke.color)).toEqual(["#ef4444", "#d946ef"]);

    const lineSamples = markSamples(strokes[0]!.bounds, size, strokes[0]!.points);
    // A two-point line is cast all along it, not only at its ends.
    expect(lineSamples.length).toBeGreaterThan(50);
    expect(lineSamples[0]).toEqual({ x: 20 / 400, y: 0.5 });
    expect(lineSamples.at(-1)).toEqual({ x: 380 / 400, y: 0.5 });

    const arrowSamples = markSamples(strokes[1]!.bounds, size, strokes[1]!.points);
    expect(arrowSamples[0]).toEqual({ x: 380 / 400, y: 0.5 });
    // The arrowhead is inside the box the agent is told the drawing covers.
    const box = strokes[1]!.bounds;
    expect(box.y).toBeLessThan(150 - 18 * 0.6);
    expect(box.y + box.height).toBeGreaterThan(150 + 18 * 0.6);

    const short = markTargets([
      {
        id: "stroke_3",
        drawing: {
          kind: "arrow",
          points: [
            { x: 100, y: 100 },
            { x: 104, y: 100 },
          ],
          color: "#d946ef",
          width: 4,
        },
      },
    ]).strokes[0]!;
    expect(
      markSamples(short.bounds, size, short.points)[0],
      "a short arrow starts at its tip, not the middle of its box",
    ).toEqual({ x: 104 / 400, y: 100 / 300 });
  });
});

describe("touchesMark", () => {
  it("erases the mark under the pointer, keeping marks inside an outlined region reachable", () => {
    const line = {
      kind: "line" as const,
      points: [
        { x: 0, y: 0 },
        { x: 200, y: 0 },
      ],
      color: "#ef4444",
      width: 4,
    };
    expect(touchesMark(line, { x: 100, y: 5 }), "a line anywhere along it").toBe(true);
    expect(touchesMark(line, { x: 100, y: 20 }), "beside a line").toBe(false);

    const rect = { x: 100, y: 100, width: 100, height: 100 };
    const outlined = { kind: "region" as const, rect, color: "#ef4444", width: 4, filled: false };
    expect(touchesMark(outlined, { x: 150, y: 150 }), "inside an outlined region").toBe(false);
    expect(touchesMark(outlined, { x: 103, y: 150 }), "an outlined region's outline").toBe(true);
    expect(touchesMark({ ...outlined, filled: true }, { x: 150, y: 150 }), "a filled region").toBe(
      true,
    );

    const arrow = {
      kind: "arrow" as const,
      points: [
        { x: 0, y: 100 },
        { x: 200, y: 100 },
      ],
      color: "#ef4444",
      width: 4,
    };
    const { left } = arrowHead(arrow.points[0]!, arrow.points[1]!);
    expect(touchesMark(arrow, left), "an arrowhead's corner").toBe(true);
    expect(touchesMark(arrow, { x: 186, y: 100 - 9.5 }), "an arrowhead's side").toBe(true);
  });
});
