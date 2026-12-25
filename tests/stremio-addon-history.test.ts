import { afterEach, expect, it, vi } from "vitest";
import { encodeWatched } from "../src/stremio-sync/bitset";
import { readPlaylistHistory } from "../stremio-mpv-bridge/playlist-history.js";

const profile = { authKey: "fixture-token", profileId: "fixture-profile" };
const target = { libraryItemId: "mal:61469", videoId: "tt2359704:6:9" };
const videos = [11, 9, 10, 12].map((episode) => ({ id: `tt2359704:6:${episode}`, season: 6, episode }));
const watched = encodeWatched({ anchorVideoId: "tt2359704:6:10", anchorLength: 2, watchedEpisodes: [false, true] });

function addonFixture({ conflict = false, unavailable = false, tied = false, anchor = watched } = {}) {
    const manifests = [
        ...["one", "two"].map((name) => ({
            transportUrl: `https://${name}.addon.test/private-config/manifest.json`,
            manifest: { resources: [{ name: "meta", types: ["series"] }], types: ["movie"], idPrefixes: ["kitsu:"] },
        })),
        {
            transportUrl: "https://unrelated.test/manifest.json",
            manifest: { resources: ["meta"], types: ["series"], idPrefixes: ["kitsu:"] },
        },
        {
            transportUrl: "https://unrelated.test/manifest.json",
            manifest: { resources: [{ name: "meta", idPrefixes: ["mal:"] }], types: ["series"] },
        },
    ];
    const request = vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.origin === "https://api.strem.io") {
            expect(JSON.parse(String(init?.body)).authKey).toBe(profile.authKey);
            if (url.pathname.endsWith("/getUser")) return Response.json({ result: { _id: profile.profileId } });
            if (url.pathname.endsWith("/addonCollectionGet")) {
                expect(JSON.parse(String(init?.body))).toMatchObject({ type: "AddonCollectionGet", update: false });
                return Response.json({ result: { addons: manifests } });
            }
            return Response.json({
                result: [{ _id: "mal:61469", type: "series", state: { watched: anchor } }],
            });
        }
        expect(url.hostname).toMatch(/^(one|two)\.addon\.test$/);
        expect(url.pathname).toBe("/private-config/meta/series/mal:61469.json");
        expect(init?.body).toBeUndefined();
        expect(init?.redirect).toBe("error");
        if (url.hostname.startsWith("two") && unavailable) return new Response(null, { status: 503 });
        const list = url.hostname.startsWith("one") ? videos : [...videos].reverse();
        return Response.json({
            meta: {
                id: "mal:61469",
                type: "series",
                videos: tied
                    ? list.map(({ id }) => ({ id }))
                    : conflict && url.hostname.startsWith("two")
                      ? list.slice(1)
                      : list,
            },
        });
    });
    vi.stubGlobal("fetch", request);
    return request;
}

afterEach(() => vi.unstubAllGlobals());

it("uses the profile's installed addon catalog in Stremio's watched order", async () => {
    const request = addonFixture();
    await expect(readPlaylistHistory(profile, target)).resolves.toEqual({
        watchedVideoIds: ["tt2359704:6:10"],
        videoIds: [9, 10, 11, 12].map((episode) => `tt2359704:6:${episode}`),
    });
    expect(request).toHaveBeenCalledTimes(5);
});

it.each([
    { conflict: true },
    { unavailable: true },
    { tied: true },
])("keeps queue order when catalogs cannot agree (%j)", async (options) => {
    addonFixture(options);
    await expect(readPlaylistHistory(profile, target)).resolves.toBeNull();
});

it("does not request addon settings after the profile is revoked during the library read", async () => {
    let current = true;
    const request = vi.fn(async (url: string) => {
        if (url.endsWith("/getUser")) return Response.json({ result: { _id: profile.profileId } });
        current = false;
        return Response.json({ result: [] });
    });
    vi.stubGlobal("fetch", request);
    await expect(readPlaylistHistory(profile, target, () => current)).resolves.toBeNull();
    expect(request.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/api/getUser", "/api/datastoreGet"]);
});
