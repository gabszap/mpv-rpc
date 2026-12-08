import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMPVClick, openStremioDirectLink } from "../stremio-mpv-bridge/userscript/src/playback.js";
import { showResumeDialog } from "../stremio-mpv-bridge/userscript/src/toasts.js";

const bridge = vi.hoisted(() => ({
    checkServer: vi.fn(async () => true),
    readPlaylistHistory: vi.fn(),
    sendToMPV: vi.fn(async (_playlist: Array<{ episode: number }>) => false),
}));
const openingPreferences = vi.hoisted(() => ({ resume: "never" }));

vi.mock("../stremio-mpv-bridge/userscript/src/bridge-api.js", () => bridge);
vi.mock("../stremio-mpv-bridge/userscript/src/config-modal.js", () => ({ createConfigModal: vi.fn() }));
vi.mock("../stremio-mpv-bridge/userscript/src/toasts.js", () => ({
    notify: vi.fn(),
    showNowPlayingWidget: vi.fn(),
    showResumeDialog: vi.fn(),
    showToast: vi.fn(),
}));
vi.mock("../stremio-mpv-bridge/userscript/src/logging.js", () => ({ log: vi.fn() }));
vi.mock("../stremio-mpv-bridge/userscript/src/settings.js", () => ({
    readStremioPreferences: () => ({ playlistHistoryMode: "unwatched", stremioSettings: { ...openingPreferences } }),
    settings: {
        providers: [{ enabled: true, url: "https://addon.test" }],
        extraEpisodes: 2,
        playlistMode: "batch",
        preferredGroup: "",
        preferredQuality: "",
    },
}));

const event = { preventDefault() {}, stopPropagation() {} };
const episodes = [9, 10, 11, 12, 13];

afterEach(() => {
    openingPreferences.resume = "never";
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe("userscript history playlist", () => {
    it.each([
        { watched: ["tt0436992:4:9", "tt0436992:4:10"], expected: [9, 11, 12] },
        { watched: null, expected: [9, 10, 11] },
        { watched: ["tt0436992:4:10"], missing: 11, expected: [9, 12, 13] },
        { watched: ["tt0436992:4:10"], switchProfile: true, expected: null },
        { watched: null, resume: "ask", profileBound: true, hint: true, expected: [9, 10, 11] },
        { watched: null, resume: "ask", profileBound: false, expected: [9, 10, 11] },
        { watched: null, resume: "always", profileBound: true, expected: [9, 10, 11] },
    ])("opens the chosen episode first and fills the queue using $watched (resume=$resume)", async ({
        watched,
        expected,
        missing,
        switchProfile,
        resume,
        profileBound,
        hint,
    }) => {
        openingPreferences.resume = resume ?? "never";
        bridge.sendToMPV.mockResolvedValue(profileBound ?? false);
        vi.stubGlobal("window", {
            location: { hash: "#/detail/series/tt0436992/tt0436992:4:9" },
            addEventListener() {},
            removeEventListener() {},
        });
        vi.stubGlobal("document", { getElementById: () => ({ classList: { add() {}, remove() {} } }) });
        let profile = "a";
        vi.stubGlobal("localStorage", {
            getItem: () => JSON.stringify({ auth: { user: { _id: `profile-${profile}` }, key: `key-${profile}` } }),
        });
        vi.stubGlobal("GM_xmlhttpRequest", ({ url, onload }: { url: string; onload: (r: object) => void }) => {
            const episode = Number(url.match(/:4:(\d+)\.json$/)?.[1]);
            const response = url.includes("/meta/")
                ? {
                      meta: {
                          id: "tt0436992",
                          type: "series",
                          name: "Doctor Who",
                          videos: episodes.map((n) => ({ id: `tt0436992:4:${n}` })),
                      },
                  }
                : {
                      streams:
                          episode === missing
                              ? []
                              : [
                                    {
                                        url: `https://media.test/${episode}`,
                                        title: `Doctor.Who.S04E${String(episode).padStart(2, "0")}.1080p`,
                                    },
                                ],
                  };
            onload({ status: 200, responseText: JSON.stringify(response) });
        });
        bridge.readPlaylistHistory.mockImplementation(async () => {
            if (switchProfile) profile = "b";
            return watched ? { watchedVideoIds: watched, videoIds: null } : null;
        });
        await handleMPVClick(event);
        if (!expected) {
            expect(bridge.sendToMPV).not.toHaveBeenCalled();
            return;
        }
        expect(bridge.sendToMPV).toHaveBeenCalledOnce();
        expect(bridge.sendToMPV.mock.calls[0][0].map((item: { episode: number }) => item.episode)).toEqual(expected);
        expect(showResumeDialog).toHaveBeenCalledTimes(hint ? 1 : 0);
    });

    it("uses the addon catalog's exact Kitsu ids when the stream addon offers no metadata", async () => {
        vi.stubGlobal("window", {
            location: { hash: "#/detail/series/kitsu:123/kitsu:123:9" },
            addEventListener() {},
            removeEventListener() {},
        });
        vi.stubGlobal("document", { getElementById: () => ({ classList: { add() {}, remove() {} } }) });
        vi.stubGlobal("localStorage", {
            getItem: () => JSON.stringify({ auth: { user: { _id: "profile-a" }, key: "key-a" } }),
        });
        const requested: string[] = [];
        vi.stubGlobal("GM_xmlhttpRequest", ({ url, onload }: { url: string; onload: (r: object) => void }) => {
            if (url.includes("/meta/")) return onload({ status: 404, responseText: "{}" });
            const id = url.split("/").at(-1)?.slice(0, -5) ?? "";
            requested.push(id);
            onload({
                status: 200,
                responseText: JSON.stringify({
                    streams: [{ url: `https://media.test/${id}`, title: `Sample S01E${id.split(":").at(-1)} 1080p` }],
                }),
            });
        });
        bridge.readPlaylistHistory.mockResolvedValue({
            watchedVideoIds: ["kitsu:123:9", "kitsu:123:10"],
            videoIds: ["kitsu:123:9", "kitsu:123:10", "kitsu:123:1:11", "kitsu:123:12"],
        });
        await handleMPVClick(event);
        expect(bridge.sendToMPV.mock.calls[0][0].map((item) => item.episode)).toEqual([9, 11, 12]);
        expect(requested).toEqual(["kitsu:123:9", "kitsu:123:1:11", "kitsu:123:12"]);
    });
});

it.each([
    { series: "tt50001", result: "linked" },
    { series: "tt50002", result: "unverified" },
    { series: "tt50003", result: "navigated" },
])("routes a manual URL for the selected episode ($result)", async ({ series, result }) => {
    const videoId = `${series}:1:3`;
    const route = `#/detail/series/${series}/${videoId}`;
    const location = { hash: route };
    const url = "https://media.test/opaque-stream.mp4";
    vi.stubGlobal("window", { location, addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal("localStorage", {
        getItem: () => JSON.stringify({ auth: { user: { _id: "profile-a" }, key: "test-key" } }),
    });
    vi.stubGlobal("GM_xmlhttpRequest", ({ url, onload }: { url: string; onload: (r: object) => void }) => {
        expect(url).toContain("/meta/series/");
        if (result === "navigated") location.hash = "#/search";
        const status = result === "unverified" ? 404 : 200;
        onload({
            status,
            responseText: JSON.stringify({
                meta: { id: series, type: "series", name: "Example", videos: [{ id: videoId }] },
            }),
        });
    });
    bridge.sendToMPV.mockResolvedValue(true);

    if (result !== "linked") {
        await expect(openStremioDirectLink(url, route)).rejects.toThrow(result === "navigated" ? /changed/ : /verify/);
        expect(bridge.sendToMPV).not.toHaveBeenCalled();
        return;
    }
    await openStremioDirectLink(url, route);
    expect(bridge.sendToMPV).toHaveBeenCalledExactlyOnceWith(
        [expect.objectContaining({ url, title: "Example S01E03", videoId })],
        expect.objectContaining({ libraryItemId: series, videoId, playlistHistoryMode: "unwatched" }),
        expect.any(Function),
    );
});
