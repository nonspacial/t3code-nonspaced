import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { findEnvironmentUpdate } from "./environment-maintenance";

afterEach(() => vi.unstubAllGlobals());

describe("environment release checks follow the server's release repository", () => {
  const signal = new AbortController().signal;
  const serveFeeds = (feeds: Readonly<Record<string, ReadonlyArray<string>>>) => {
    const requested: Array<string> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        requested.push(url);
        const tags = feeds[url];
        return tags === undefined
          ? new Response(null, { status: 404 })
          : new Response(
              tags
                .map((tag) => `<entry><id>tag:github.com,2008:Repository/1/${tag}</id></entry>`)
                .join(""),
            );
      }),
    );
    return requested;
  };

  it("checks a fork server against the fork's releases, and others against upstream's", async () => {
    const requested = serveFeeds({
      "https://github.com/nonspacial/t3code-nonspaced/releases.atom": [
        "v0.1.16-nightly.20261216.1",
      ],
      "https://github.com/pingdotgg/t3code/releases.atom": ["v0.1.16-nightly.20261216.9"],
    });

    expect(
      await findEnvironmentUpdate(
        "0.1.16-nightly.20261214.1",
        signal,
        "nonspacial/t3code-nonspaced",
      ),
    ).toBe("0.1.16-nightly.20261216.1");
    expect(await findEnvironmentUpdate("0.1.16-nightly.20261214.1", signal)).toBe(
      "0.1.16-nightly.20261216.9",
    );
    expect(requested).toEqual([
      "https://github.com/nonspacial/t3code-nonspaced/releases.atom",
      "https://github.com/pingdotgg/t3code/releases.atom",
    ]);
  });

  it("pages the fork's API index when its feed holds no release on the channel", async () => {
    const requested = serveFeeds({
      "https://github.com/nonspacial/t3code-nonspaced/releases.atom": [],
    });

    await expect(
      findEnvironmentUpdate("0.1.16-preview.20261214.1", signal, "nonspacial/t3code-nonspaced"),
    ).rejects.toThrow();
    expect(requested).toEqual([
      "https://github.com/nonspacial/t3code-nonspaced/releases.atom",
      "https://api.github.com/repos/nonspacial/t3code-nonspaced/releases?per_page=100&page=1",
    ]);
  });
});
