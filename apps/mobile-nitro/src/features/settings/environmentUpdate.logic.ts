import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  cliReleasesPageUrl,
  newestCliReleaseVersion,
  UPSTREAM_RELEASE_REPOSITORY,
} from "@t3tools/shared/cliRelease";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

export const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
});
type Release = typeof Release.Type;

/** Tags in GitHub's releases Atom feed, newest first. */
export function releasesFromFeed(feed: string): ReadonlyArray<Release> {
  return Array.from(
    feed.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g),
    ([, tag_name = ""]) => ({ tag_name }),
  );
}

/** The newest release on `currentVersion`'s channel when newer; null when current; undefined when none is listed. */
export function newerRelease(
  currentVersion: string,
  releases: ReadonlyArray<Release>,
): string | null | undefined {
  const version = newestCliReleaseVersion(releases, cliReleaseChannelOf(currentVersion));
  if (version === undefined) return undefined;
  return compareSemverVersions(version, currentVersion) > 0 ? version : null;
}

export class ReleaseNotFoundError extends Schema.TaggedError<ReleaseNotFoundError>()(
  "ReleaseNotFoundError",
  { channel: Schema.String },
) {
  override get message() {
    return m(msg`No ${{ channel: this.channel }} release was found.`);
  }
}

export type EnvironmentReleaseSource = Pick<
  ExecutionEnvironmentDescriptor,
  "serverVersion" | "releaseRepository"
>;

const get = (url: string, accept: string) =>
  HttpClient.get(url, { headers: { Accept: accept } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
  );

/**
 * A server's release lookup: public release pages first, which avoid the anonymous API quota
 * shared by devices on one network, then the API index when the feed holds no release on the channel.
 * It reads the releases of the repository the server reports it updates from, else upstream's.
 */
export const findEnvironmentUpdate = Effect.fn("NitroSettings.findEnvironmentUpdate")(function* ({
  serverVersion: currentVersion,
  releaseRepository = UPSTREAM_RELEASE_REPOSITORY,
}: EnvironmentReleaseSource) {
  const releasesPage = cliReleasesPageUrl(releaseRepository);
  const stable = cliReleaseChannelOf(currentVersion) === "stable";
  const first = stable
    ? [
        yield* get(`${releasesPage}/latest`, "application/json").pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(Release)),
        ),
      ]
    : releasesFromFeed(
        yield* get(`${releasesPage}.atom`, "application/atom+xml").pipe(
          Effect.flatMap((response) => response.text),
        ),
      );
  let result = newerRelease(currentVersion, first);
  for (let page = 1; result === undefined; page++) {
    const releases = yield* get(
      cliReleaseIndexPageUrl(page, 100, releaseRepository),
      "application/vnd.github+json",
    ).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Array(Release))));
    result = newerRelease(currentVersion, releases);
    if (releases.length < 100) break;
  }
  if (result === undefined) {
    return yield* new ReleaseNotFoundError({ channel: cliReleaseChannelOf(currentVersion) });
  }
  return result;
});
