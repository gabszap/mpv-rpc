import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/core/config";
import type { MpvData } from "../src/integrations/mpv";

// Mock config so autoFetch.enabled is predictable.
vi.mock("../src/core/config", () => ({
    config: {
        syncDryRun: false,
        autoFetch: {
            enabled: true,
        },
    },
}));

// Mock node:fs so readSharedConfig returns a known config without touching disk.
vi.mock("node:fs", async () => {
    const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
    return {
        ...actual,
        readFileSync: vi.fn(),
        statSync: vi.fn(() => ({ mtimeMs: Date.now() })),
    };
});

const ENABLED_PROVIDERS = [{ id: "torrentio", name: "Torrentio", url: "https://provider.example", enabled: true }];

const SHARED_CONFIG = {
    stremioMeta: {
        imdbId: "tt1234567",
        name: "Test Show",
        season: 3,
        episode: 5,
        type: "series",
    },
    extraEpisodes: 2,
    providers: ENABLED_PROVIDERS,
};

function makeMpvData(overrides: Partial<MpvData> = {}): MpvData {
    return {
        media_title: "Test Show S03E05",
        series_title: "Test Show",
        season: 3,
        episode: 5,
        episode_title: null,
        filename: "Test.Show.S03E05.mkv",
        pause: false,
        percent_pos: 95,
        time_pos: 0,
        duration: 0,
        artist: "N/A",
        cover_image: null,
        mal_id: null,
        total_episodes: null,
        adjusted_episode: null,
        imdb_id: "tt1234567",
        type: "series",
        playlistPos: 0,
        playlistCount: 1,
        ...overrides,
    };
}

function mockJsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

async function importAutoFetchModule(): Promise<typeof import("../src/core/auto-fetch")> {
    vi.resetModules();
    return import("../src/core/auto-fetch");
}

describe("buildCurrentEpisodeKey", () => {
    it("builds a zero-padded key from imdb_id + season + episode", async () => {
        const { buildCurrentEpisodeKey } = await importAutoFetchModule();
        const data = makeMpvData({ imdb_id: "tt1234567", season: 3, episode: 5 });
        expect(buildCurrentEpisodeKey(data)).toBe("tt1234567:S03E05");
    });

    it("falls back to series_title when imdb_id is missing", async () => {
        const { buildCurrentEpisodeKey } = await importAutoFetchModule();
        const data = makeMpvData({ imdb_id: undefined, series_title: "Frieren", season: 2, episode: 12 });
        expect(buildCurrentEpisodeKey(data)).toBe("Frieren:S02E12");
    });

    it("collapses null season to S00", async () => {
        const { buildCurrentEpisodeKey } = await importAutoFetchModule();
        const data = makeMpvData({ season: null, episode: 7 });
        expect(buildCurrentEpisodeKey(data)).toBe("tt1234567:S00E07");
    });

    it("collapses null episode to E00", async () => {
        const { buildCurrentEpisodeKey } = await importAutoFetchModule();
        const data = makeMpvData({ season: 2, episode: null });
        expect(buildCurrentEpisodeKey(data)).toBe("tt1234567:S02E00");
    });

    it("is idempotent — same inputs always produce the same key", async () => {
        const { buildCurrentEpisodeKey } = await importAutoFetchModule();
        const data = makeMpvData();
        const k1 = buildCurrentEpisodeKey(data);
        const k2 = buildCurrentEpisodeKey(data);
        const k3 = buildCurrentEpisodeKey(makeMpvData());
        expect(k1).toBe(k2);
        expect(k2).toBe(k3);
    });
});

describe("checkAndTriggerAutoFetch — single-flight guard", () => {
    let readFileSyncMock: ReturnType<typeof vi.fn>;
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        config.syncDryRun = false;

        // Setup fs mock to return our shared config.
        const fs = await import("node:fs");
        readFileSyncMock = vi.mocked(fs.readFileSync);
        readFileSyncMock.mockReturnValue(JSON.stringify(SHARED_CONFIG));

        // Default fetch mock: bridge is healthy + auto-fetch succeeds.
        fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/health")) {
                return mockJsonResponse({ status: "ok" });
            }
            if (url.endsWith("/auto-fetch")) {
                return mockJsonResponse({ success: true, added: 2 });
            }
            return mockJsonResponse({}, 404);
        });
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("drops a legacy context cleared while the bridge health check is pending", async () => {
        fetchMock.mockImplementationOnce(async () => {
            readFileSyncMock.mockReturnValue(JSON.stringify({ providers: ENABLED_PROVIDERS }));
            return mockJsonResponse({ status: "ok", legacyContextRevision: "new-revision" });
        });
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();

        await checkAndTriggerAutoFetch(makeMpvData());

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends the revision reported by the bridge with a legacy AutoFetch request", async () => {
        fetchMock.mockResolvedValueOnce(mockJsonResponse({ status: "ok", legacyContextRevision: "current-revision" }));
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();

        await checkAndTriggerAutoFetch(makeMpvData());

        expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
            legacyContextRevision: "current-revision",
        });
    });

    it("calls fetch exactly once for the happy path", async () => {
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(makeMpvData());

        // Expect: 1 health check + 1 auto-fetch POST.
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const autoFetchCall = fetchMock.mock.calls.find(([u]) =>
            typeof u === "string" ? u.endsWith("/auto-fetch") : u.toString().endsWith("/auto-fetch"),
        );
        expect(autoFetchCall).toBeDefined();
    });

    it.each([
        "Tantei wa Mou, Shindeiru.",
        "Creed",
    ])("recovers the next Steel Ball Run episode when legacy metadata says %s", async (name) => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                ...SHARED_CONFIG,
                stremioMeta: {
                    libraryItemId: "mal:61469",
                    seriesId: "mal:61469",
                    imdbId: "tt2359704",
                    videoId: "tt2359704:6:11",
                    name,
                    type: "series",
                    season: 6,
                    episode: 11,
                },
            }),
        );
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                imdb_id: undefined,
                mal_id: 61469,
                series_title: "Steel Ball Run: JoJo's Bizarre Adventure",
                filename: "Steel.Ball.Run.S06E11.mkv",
                season: 6,
                episode: 11,
            }),
        );

        const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/auto-fetch"));
        expect(call).toBeDefined();
        expect(JSON.parse(String((call?.[1] as RequestInit).body))).toMatchObject({
            name: "Steel Ball Run: JoJo's Bizarre Adventure",
            libraryItemId: "mal:61469",
            imdbId: "tt2359704",
            videoId: "tt2359704:6:11",
            season: 6,
            episode: 11,
        });
    });

    it("rejects a conflicting MAL ID even when the title and IMDb match", async () => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                ...SHARED_CONFIG,
                stremioMeta: { ...SHARED_CONFIG.stremioMeta, libraryItemId: "mal:61469", seriesId: "mal:61469" },
            }),
        );
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(makeMpvData({ mal_id: 9999 }));
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not use IDs copied from bridge metadata to validate that same context", async () => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                ...SHARED_CONFIG,
                stremioMeta: { ...SHARED_CONFIG.stremioMeta, libraryItemId: "mal:61469", name: "Creed" },
            }),
        );
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                mal_id: 61469,
                stremioObservedIds: { mal_id: null },
            }),
        );
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("can recover an episode without seeking once its context becomes valid", async () => {
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                ...SHARED_CONFIG,
                stremioMeta: { ...SHARED_CONFIG.stremioMeta, imdbId: "tt9999999" },
            }),
        );
        await checkAndTriggerAutoFetch(makeMpvData());
        expect(fetchMock).not.toHaveBeenCalled();

        readFileSyncMock.mockReturnValue(JSON.stringify(SHARED_CONFIG));
        await checkAndTriggerAutoFetch(makeMpvData());
        expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/auto-fetch"))).toHaveLength(1);
    });

    it("sends configured providers with the auto-fetch request", async () => {
        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(makeMpvData());

        const autoFetchCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/auto-fetch"));
        expect(autoFetchCall).toBeDefined();
        const request = autoFetchCall?.[1] as RequestInit;
        expect(JSON.parse(String(request.body))).toMatchObject({
            providers: ENABLED_PROVIDERS,
        });
    });

    it("logs bridge in-progress responses without saying zero episodes were added", async () => {
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/health")) {
                return mockJsonResponse({ status: "ok" });
            }
            if (url.endsWith("/auto-fetch")) {
                return mockJsonResponse({ success: true, status: "in_progress", added: 0, skippedInFlight: 2 });
            }
            return mockJsonResponse({}, 404);
        });

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(makeMpvData());

        expect(consoleLogSpy).toHaveBeenCalledWith(
            "[AutoFetch] Auto-fetch already in progress for 2 target episode(s).",
        );
        expect(consoleLogSpy).not.toHaveBeenCalledWith("[AutoFetch] Added 0 episode(s) to playlist.");
        consoleLogSpy.mockRestore();
    });

    it("logs recently missing auto-fetch targets without saying zero episodes were added", async () => {
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/health")) {
                return mockJsonResponse({ status: "ok" });
            }
            if (url.endsWith("/auto-fetch")) {
                return mockJsonResponse({
                    success: true,
                    status: "no_new_episodes_recently",
                    added: 0,
                    skippedNotFound: 2,
                });
            }
            return mockJsonResponse({}, 404);
        });

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(makeMpvData());

        expect(consoleLogSpy).toHaveBeenCalledWith(
            "[AutoFetch] No new released episodes recently; bridge skipped 2 cached missing target(s).",
        );
        expect(consoleLogSpy).not.toHaveBeenCalledWith("[AutoFetch] Added 0 episode(s) to playlist.");
        consoleLogSpy.mockRestore();
    });

    it("logs newly confirmed unreleased auto-fetch targets without saying zero episodes were added", async () => {
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/health")) {
                return mockJsonResponse({ status: "ok" });
            }
            if (url.endsWith("/auto-fetch")) {
                return mockJsonResponse({
                    success: true,
                    status: "no_released_episodes",
                    added: 0,
                    newlyNotFound: 2,
                });
            }
            return mockJsonResponse({}, 404);
        });

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(makeMpvData());

        expect(consoleLogSpy).toHaveBeenCalledWith(
            "[AutoFetch] No released episodes found on enabled providers; cached 2 missing target(s) for retry later.",
        );
        expect(consoleLogSpy).not.toHaveBeenCalledWith("[AutoFetch] Added 0 episode(s) to playlist.");
        consoleLogSpy.mockRestore();
    });

    it("does not refire while playback stays above the threshold", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-06-12T00:00:00.000Z"));

        try {
            const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 95 }));
            expect(fetchMock).toHaveBeenCalledTimes(2);

            fetchMock.mockClear();
            vi.setSystemTime(new Date("2026-06-12T00:02:00.000Z"));
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 96 }));

            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("re-arms after playback drops below the threshold and crosses back above it", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-06-12T00:00:00.000Z"));

        try {
            const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 95 }));
            expect(fetchMock).toHaveBeenCalledTimes(2);

            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 50 }));
            fetchMock.mockClear();

            vi.setSystemTime(new Date("2026-06-12T00:01:01.000Z"));
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 95 }));

            expect(fetchMock).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps a per-episode cooldown floor after bridge no-release responses", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-06-12T00:00:00.000Z"));
        fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/health")) {
                return mockJsonResponse({ status: "ok" });
            }
            if (url.endsWith("/auto-fetch")) {
                return mockJsonResponse({ success: true, status: "no_released_episodes", newlyNotFound: 2 });
            }
            return mockJsonResponse({}, 404);
        });

        try {
            const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 95 }));
            expect(fetchMock).toHaveBeenCalledTimes(2);

            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 50 }));
            fetchMock.mockClear();

            vi.setSystemTime(new Date("2026-06-12T00:00:30.000Z"));
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 95 }));

            expect(fetchMock).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("uses Stremio metadata season and episode for split-part playback", async () => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                stremioMeta: {
                    imdbId: "tt9679542",
                    name: "Dr. Stone",
                    season: 4,
                    episode: 30,
                    type: "series",
                },
                extraEpisodes: 2,
            }),
        );

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                series_title: "Dr. Stone",
                season: null,
                episode: 6,
                filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                imdb_id: "tt9679542",
            }),
        );

        const autoFetchCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/auto-fetch"));
        expect(autoFetchCall).toBeDefined();
        const request = autoFetchCall?.[1] as RequestInit;
        expect(JSON.parse(String(request.body))).toMatchObject({
            season: 4,
            episode: 30,
        });
    });

    it("uses deterministic split-part canonical identity when Stremio metadata lacks season and episode", async () => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                stremioMeta: {
                    imdbId: "tt9679542",
                    name: "Dr. Stone",
                    type: "series",
                },
                extraEpisodes: 2,
            }),
        );

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                series_title: "Dr. Stone: Science Future Part 3",
                season: null,
                episode: 6,
                filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                imdb_id: "tt9679542",
            }),
        );

        const autoFetchCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/auto-fetch"));
        expect(autoFetchCall).toBeDefined();
        const request = autoFetchCall?.[1] as RequestInit;
        expect(JSON.parse(String(request.body))).toMatchObject({
            season: 4,
            episode: 30,
        });
    });

    it("uses Jujutsu Kaisen Stremio metadata as canonical for split-entry playback", async () => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                stremioMeta: {
                    seriesId: "mal:57658",
                    imdbId: "tt12343534",
                    libraryItemId: "mal:57658",
                    videoId: "tt12343534:3:5",
                    name: "Jujutsu Kaisen",
                    season: 3,
                    episode: 5,
                    type: "series",
                },
                extraEpisodes: 2,
            }),
        );

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                media_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - E05",
                series_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen",
                season: null,
                episode: 5,
                filename:
                    "[Erai-raws] Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - 05 [1080p CR WEB-DL AVC AAC][MultiSub][FDCB43F3].mkv",
                imdb_id: "tt12343534",
            }),
        );

        const autoFetchCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/auto-fetch"));
        expect(autoFetchCall).toBeDefined();
        const request = autoFetchCall?.[1] as RequestInit;
        expect(JSON.parse(String(request.body))).toMatchObject({
            season: 3,
            episode: 5,
        });
    });

    it("matches parenthesized year Stremio config title against part-prefixed playback title", async () => {
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                stremioMeta: {
                    imdbId: "tt2359704",
                    name: "JoJo's Bizarre Adventure (2012)",
                    season: 6,
                    episode: 1,
                    type: "series",
                },
                extraEpisodes: 2,
            }),
        );

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                media_title: "Steel Ball Run: JoJo's Bizarre Adventure - S06E01",
                series_title: "Steel Ball Run: JoJo's Bizarre Adventure",
                season: 6,
                episode: 1,
                filename: "JoJos.Bizarre.Adventure.S06E01.mkv",
                imdb_id: "tt2359704",
            }),
        );

        const autoFetchCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/auto-fetch"));
        expect(autoFetchCall).toBeDefined();
    });

    it("uses split-part canonical position atomically for dry-run next episodes", async () => {
        config.syncDryRun = true;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                stremioMeta: {
                    imdbId: "tt9679542",
                    name: "Dr. Stone",
                    season: 4,
                    episode: 6,
                    type: "series",
                },
                extraEpisodes: 2,
            }),
        );

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                media_title: "Dr Stone - Science Future Part 3 - Ep 06",
                series_title: "Dr. Stone: Science Future Part 3",
                season: null,
                episode: 6,
                filename: "Dr Stone - Science Future Part 3 - Ep 06.mkv",
                imdb_id: "tt9679542",
            }),
        );

        expect(consoleLogSpy).toHaveBeenCalledWith(
            expect.stringContaining("Would POST /auto-fetch: 2 episode(s) (S04E31, S04E32)"),
        );
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("S04E07"));
        expect(fetchMock).not.toHaveBeenCalledWith("http://localhost:9632/auto-fetch", expect.anything());
        consoleLogSpy.mockRestore();
    });

    it("keeps explicit canonical filename position ahead of MAL-local split episode", async () => {
        config.syncDryRun = true;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        readFileSyncMock.mockReturnValue(
            JSON.stringify({
                stremioMeta: {
                    imdbId: "tt9679542",
                    name: "Dr. Stone",
                    season: 4,
                    episode: 9,
                    type: "series",
                },
                extraEpisodes: 2,
            }),
        );

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        await checkAndTriggerAutoFetch(
            makeMpvData({
                media_title: "Dr.STONE.S04E33.Wanting.Everything",
                series_title: "Dr Stone: Science Future",
                season: 4,
                episode: 9,
                filename: "Dr.STONE.S04E33.Wanting.Everything.mkv",
                imdb_id: "tt9679542",
            }),
        );

        expect(consoleLogSpy).toHaveBeenCalledWith(
            expect.stringContaining("Would POST /auto-fetch: 2 episode(s) (S04E34, S04E35)"),
        );
        expect(fetchMock).not.toHaveBeenCalledWith("http://localhost:9632/auto-fetch", expect.anything());
        consoleLogSpy.mockRestore();
    });

    it("skips a second concurrent tick that hits the same episode identity", async () => {
        const postStarted = Promise.withResolvers<void>();
        const releasePost = Promise.withResolvers<void>();
        const slowFetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/health")) {
                return mockJsonResponse({ status: "ok" });
            }
            if (url.endsWith("/auto-fetch")) {
                postStarted.resolve();
                await releasePost.promise;
                return mockJsonResponse({ success: true, added: 2 });
            }
            return mockJsonResponse({}, 404);
        });
        vi.stubGlobal("fetch", slowFetch);

        const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
        const data = makeMpvData();

        const first = checkAndTriggerAutoFetch(data);
        try {
            await Promise.race([
                postStarted.promise,
                first.then(() => {
                    throw new Error("Expected the first AutoFetch POST to be pending");
                }),
            ]);
            await checkAndTriggerAutoFetch(data);
        } finally {
            releasePost.resolve();
        }
        await first;

        // health + auto-fetch = 2 calls (only the first tick reaches the POST).
        const autoFetchCalls = slowFetch.mock.calls.filter(([u]) => {
            const url = typeof u === "string" ? u : u.toString();
            return url.endsWith("/auto-fetch");
        });
        expect(autoFetchCalls).toHaveLength(1);
    });

    it("releases the in-flight slot on fetch failure so re-armed retries can proceed", async () => {
        // Use fake timers to cross the re-arm and 60s cooldown gates deterministically.
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-06-12T00:00:00.000Z"));
        try {
            // First call: bridge health returns 500 → triggers nothing.
            fetchMock.mockImplementation(async () => mockJsonResponse({}, 500));
            const { checkAndTriggerAutoFetch } = await importAutoFetchModule();
            const data = makeMpvData();

            await checkAndTriggerAutoFetch(data);
            expect(fetchMock).toHaveBeenCalledTimes(1); // health only

            // Drop below the threshold to re-arm, then advance past the cooldown.
            await checkAndTriggerAutoFetch(makeMpvData({ percent_pos: 50 }));
            vi.setSystemTime(new Date("2026-06-12T00:01:01.000Z"));

            // Now mock a healthy bridge + successful auto-fetch.
            fetchMock.mockClear();
            fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
                const url = typeof input === "string" ? input : input.toString();
                if (url.endsWith("/health")) {
                    return mockJsonResponse({ status: "ok" });
                }
                return mockJsonResponse({ success: true, added: 2 });
            });

            await checkAndTriggerAutoFetch(data);
            // The retry should reach the bridge (proving the in-flight slot was
            // released by the previous call's finally block). Without the finally
            // block, the in-flight Set would still contain the key.
            const healthCalls = fetchMock.mock.calls.filter(([u]) => {
                const url = typeof u === "string" ? u : u.toString();
                return url.endsWith("/health");
            });
            const postCalls = fetchMock.mock.calls.filter(([u]) => {
                const url = typeof u === "string" ? u : u.toString();
                return url.endsWith("/auto-fetch");
            });
            expect(healthCalls).toHaveLength(1);
            expect(postCalls).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
