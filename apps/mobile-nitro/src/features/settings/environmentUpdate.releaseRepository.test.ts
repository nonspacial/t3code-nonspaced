import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import { findEnvironmentUpdate } from "./environmentUpdate.logic.ts";

const github = (feeds: Readonly<Record<string, ReadonlyArray<string>>>) => {
  const requested: Array<string> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        requested.push(request.url);
        const tags = feeds[request.url];
        return HttpClientResponse.fromWeb(
          request,
          tags === undefined
            ? new Response(null, { status: 404 })
            : new Response(
                tags
                  .map((tag) => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id></entry>`)
                  .join(""),
              ),
        );
      }),
    ),
  );
  return { requested, layer };
};

describe("findEnvironmentUpdate", () => {
  it.effect(
    "checks a fork server against the fork's releases, and others against upstream's",
    () => {
      const { requested, layer } = github({
        "https://github.com/nonspacial/t3code-nonspaced/releases.atom": [
          "v0.1.16-nightly.20261216.1",
        ],
        "https://github.com/pingdotgg/t3code/releases.atom": ["v0.1.16-nightly.20261216.9"],
      });
      return Effect.gen(function* () {
        expect(
          yield* findEnvironmentUpdate({
            serverVersion: "0.1.16-nightly.20261214.1",
            releaseRepository: "nonspacial/t3code-nonspaced",
          }),
        ).toBe("0.1.16-nightly.20261216.1");
        expect(yield* findEnvironmentUpdate({ serverVersion: "0.1.16-nightly.20261214.1" })).toBe(
          "0.1.16-nightly.20261216.9",
        );
        expect(requested).toEqual([
          "https://github.com/nonspacial/t3code-nonspaced/releases.atom",
          "https://github.com/pingdotgg/t3code/releases.atom",
        ]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("pages the fork's API index when its feed holds no release on the channel", () => {
    const { requested, layer } = github({
      "https://github.com/nonspacial/t3code-nonspaced/releases.atom": [],
    });
    return Effect.gen(function* () {
      yield* Effect.flip(
        findEnvironmentUpdate({
          serverVersion: "0.1.16-preview.20261214.1",
          releaseRepository: "nonspacial/t3code-nonspaced",
        }),
      );
      expect(requested).toEqual([
        "https://github.com/nonspacial/t3code-nonspaced/releases.atom",
        "https://api.github.com/repos/nonspacial/t3code-nonspaced/releases?per_page=100&page=1",
      ]);
    }).pipe(Effect.provide(layer));
  });
});
