import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/core/config";
import type { MpvData } from "../src/integrations/mpv";
import * as api from "../src/stremio-sync/api";
import * as auth from "../src/stremio-sync/auth";
import { encodeWatched } from "../src/stremio-sync/bitset";
import * as context from "../src/stremio-sync/context";
import { logStremioSkipDetail } from "../src/stremio-sync/logging";
import * as meta from "../src/stremio-sync/meta";
import {
    captureStremioPlayback,
    readStremioResumePosition,
    resetStremioSyncStateForTests,
    trySyncStremio,
} from "../src/stremio-sync/sync";

vi.mock("../src/core/config", () => ({
    config: {
        debug: false,
        syncDryRun: false,
        stremio: {
            enabled: true,
            syncThreshold: 85,
            progressIntervalMs: 30000,
        },
    },
}));

vi.mock("../src/stremio-sync/api", () => ({
    getAuthenticatedStremioProfileId: vi.fn(),
    getLibraryItem: vi.fn(),
    getLibraryItemForCreation: vi.fn(),
    putLibraryItem: vi.fn(),
    nowTimestamp: () => "2026-05-11T20:00:00.000-04:00",
}));

vi.mock("../src/stremio-sync/auth", () => ({
    getStremioAuth: vi.fn(),
}));

vi.mock("../src/stremio-sync/context", () => ({
    readStremioPlaybackContext: vi.fn(),
}));

vi.mock("../src/stremio-sync/meta", () => ({
    fetchVideoIds: vi.fn(),
    fetchCinemetaLibraryPreview: vi.fn(),
}));

const TEST_AUTH = {
    authKey: "auth-key",
    profileId: "profile-a",
    generation: "generation-a",
    sessionId: "session-a",
    savedAt: "2026-05-11T20:00:00Z",
};
const PROFILE_SCOPE = createHash("sha256").update(TEST_AUTH.profileId).digest("hex");

function mockPlaybackContext(playback: context.StremioPlaybackContext | null): void {
    vi.mocked(context.readStremioPlaybackContext).mockReturnValue(
        playback ? { profileScope: PROFILE_SCOPE, authGeneration: TEST_AUTH.generation, ...playback } : null,
    );
}

function createMpvData(overrides: Partial<MpvData> = {}): MpvData {
    return {
        media_title: "Example",
        series_title: "Example",
        season: 1,
        episode: 2,
        episode_title: null,
        filename: "Example S01E02.mkv",
        pause: false,
        percent_pos: 50,
        time_pos: 123,
        duration: 1500,
        artist: "",
        cover_image: null,
        mal_id: null,
        total_episodes: null,
        adjusted_episode: null,
        playlistPos: 0,
        playlistCount: 1,
        ...overrides,
    };
}

describe("Stremio sync MVP", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        resetStremioSyncStateForTests();
        config.debug = false;
        config.syncDryRun = false;
        config.stremio.libraryCreation = "off";
        config.stremio.history = false;
        vi.mocked(auth.getStremioAuth).mockReturnValue(TEST_AUTH);
        vi.mocked(api.getAuthenticatedStremioProfileId).mockResolvedValue(TEST_AUTH.profileId);
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567:1:2",
            name: "Example",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
        });
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockResolvedValue(null);
        vi.mocked(api.getLibraryItemForCreation).mockResolvedValue(null);
        vi.mocked(api.getLibraryItem).mockImplementation(async (_id) => ({
            _id,
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                timeWatched: 111,
                overallTimeWatched: 222,
                timesWatched: 3,
                flaggedWatched: 1,
                watched: "existing-watched",
            },
        }));
        vi.mocked(api.putLibraryItem).mockResolvedValue();
    });

    function resumeSnapshot(stremioSettings?: context.StremioPlaybackContext["stremioSettings"]) {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567:1:2",
            name: "Example",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
            sessionId: "session-a",
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            catalogVideoIds: ["tt1234567:1:1", "tt1234567:1:2"],
            ...(stremioSettings ? { stremioSettings } : {}),
        });
        return captureStremioPlayback(createMpvData({ time_pos: 0, percent_pos: 0 }));
    }

    describe("opt-in history reconciliation", () => {
        const episode1 = "tt1234567:1:1";
        const episode2 = "tt1234567:1:2";
        const item: api.LibraryItem = {
            _id: "tt1234567",
            type: "series",
            state: { video_id: episode2, timeOffset: 300000, duration: 1500000, watched: null },
        };

        async function open(initial: api.LibraryItem | null = item) {
            config.stremio.history = true;
            const snapshot = resumeSnapshot();
            vi.mocked(api.getLibraryItem).mockResolvedValue(initial);
            await trySyncStremio(snapshot.data, { snapshot });
            return snapshot;
        }

        it("reads only the active item once at opening below the write threshold", async () => {
            const snapshot = await open();
            await trySyncStremio(snapshot.data, { snapshot });
            expect(api.getLibraryItem).toHaveBeenCalledTimes(1);
            expect(api.getLibraryItem).toHaveBeenCalledWith(item._id, TEST_AUTH.authKey);
            expect(api.putLibraryItem).not.toHaveBeenCalled();
        });

        it("keeps remote progress through subsequent ticks and flush after another client switches episodes", async () => {
            const snapshot = await open();
            vi.mocked(api.getLibraryItem).mockResolvedValue({
                ...item,
                state: { ...item.state, video_id: episode1, timeOffset: 400000 },
            });
            for (const time_pos of [320, 325, 330]) {
                const data = createMpvData({ time_pos });
                await trySyncStremio(data, { snapshot: { ...snapshot, data }, flush: time_pos === 330 });
            }
            expect(api.putLibraryItem).not.toHaveBeenCalled();
        });

        it("uses the resume read as the opening observation before the first progress write", async () => {
            config.stremio.history = true;
            const snapshot = resumeSnapshot();
            vi.mocked(api.getLibraryItem).mockResolvedValue(item);
            await expect(readStremioResumePosition(snapshot)).resolves.toMatchObject({ seconds: 300 });

            vi.mocked(api.getLibraryItem).mockResolvedValue({ ...item, state: { ...item.state, timeOffset: 450000 } });
            const data = createMpvData({ time_pos: 310 });
            await trySyncStremio(data, { snapshot: { ...snapshot, data } });
            expect(api.putLibraryItem).not.toHaveBeenCalled();
        });

        it("applies only the local watched mark to the latest item when remote progress changed", async () => {
            const snapshot = await open();
            const watched = encodeWatched({ anchorVideoId: episode1, anchorLength: 1, watchedEpisodes: [true, false] });
            vi.mocked(api.getLibraryItem).mockResolvedValue({
                ...item,
                state: { ...item.state, video_id: episode1, timeOffset: 400000, watched },
            });
            const data = createMpvData({ time_pos: 1400, percent_pos: 93 });
            await trySyncStremio(data, { snapshot: { ...snapshot, data } });
            const updated = vi.mocked(api.putLibraryItem).mock.calls[0]?.[0];
            expect(updated?.state).toMatchObject({ video_id: episode1, timeOffset: 400000 });
            expect(updated?.state?.watched).toBe(
                encodeWatched({ anchorVideoId: episode2, anchorLength: 2, watchedEpisodes: [true, true] }),
            );
        });

        it("keeps a manual unmark of the current episode while saving normal progress", async () => {
            const watched = encodeWatched({ anchorVideoId: episode2, anchorLength: 2, watchedEpisodes: [true, true] });
            const snapshot = await open({ ...item, state: { ...item.state, watched, timesWatched: 2 } });
            const remoteWatched = encodeWatched({
                anchorVideoId: episode1,
                anchorLength: 1,
                watchedEpisodes: [true, false],
            });
            vi.mocked(api.getLibraryItem).mockResolvedValue({
                ...item,
                state: { ...item.state, watched: remoteWatched, timesWatched: 1 },
            });
            const data = createMpvData({ time_pos: 1400, percent_pos: 93 });
            await trySyncStremio(data, { snapshot: { ...snapshot, data } });
            expect(api.putLibraryItem).toHaveBeenCalledWith(
                expect.objectContaining({
                    state: expect.objectContaining({ timeOffset: 1400000, watched: remoteWatched, timesWatched: 1 }),
                }),
                TEST_AUTH.authKey,
            );
        });

        it("does not write a removed record with library creation disabled", async () => {
            const snapshot = await open();
            vi.mocked(api.getLibraryItem).mockResolvedValue({ ...item, removed: true, temp: false });
            const data = createMpvData({ time_pos: 1400, percent_pos: 93 });
            await trySyncStremio(data, { snapshot: { ...snapshot, data } });
            const next = createMpvData({ time_pos: 1410, percent_pos: 94 });
            await trySyncStremio(next, { snapshot: { ...snapshot, data: next } });
            expect(api.putLibraryItem).not.toHaveBeenCalled();
            expect(api.getLibraryItem).toHaveBeenCalledTimes(2);
        });

        it("does not replace an acknowledged watched bitset with an older read", async () => {
            const stale = { ...item, _mtime: "2026-03-15T10:00:00.000Z" };
            const snapshot = await open(stale);
            const data = createMpvData({ time_pos: 1400, percent_pos: 93 });
            await trySyncStremio(data, { snapshot: { ...snapshot, data } });
            const confirmed = vi.mocked(api.putLibraryItem).mock.calls[0][0];
            vi.mocked(api.getLibraryItem).mockResolvedValue({ ...stale, state: { ...confirmed.state, watched: null } });
            const next = createMpvData({ time_pos: 1410, percent_pos: 94 });
            await trySyncStremio(next, { snapshot: { ...snapshot, data: next }, flush: true });
            expect(api.putLibraryItem).toHaveBeenCalledTimes(1);

            vi.mocked(api.getLibraryItem).mockResolvedValue(confirmed);
            await trySyncStremio(next, { snapshot: { ...snapshot, data: next }, flush: true });
            expect(vi.mocked(api.putLibraryItem).mock.calls[1]?.[0].state?.watched).toBe(confirmed.state?.watched);
        });

        it("continues saving progress if its own timed-out write is visible on the next read", async () => {
            const snapshot = await open();
            const data = createMpvData({ time_pos: 1400, percent_pos: 93 });
            vi.mocked(api.putLibraryItem).mockImplementationOnce(async (written) => {
                vi.mocked(api.getLibraryItem).mockResolvedValue(written);
                throw new Error("Datastore timed out after applying the write");
            });
            await expect(trySyncStremio(data, { snapshot: { ...snapshot, data } })).resolves.toMatchObject({
                status: "error",
            });
            const next = createMpvData({ time_pos: 1410, percent_pos: 94 });
            await trySyncStremio(next, { snapshot: { ...snapshot, data: next }, flush: true });
            expect(vi.mocked(api.putLibraryItem).mock.calls[1]?.[0].state?.timeOffset).toBe(1410000);
        });

        it("starts with independent history after switching credentials for the same library item", async () => {
            const profileASnapshot = await open();
            const originalContext = profileASnapshot.context;
            if (!originalContext) throw new Error("Expected a versioned playback context");
            const profileB = { ...TEST_AUTH, authKey: "key-b", profileId: "profile-b", generation: "generation-b" };
            vi.mocked(auth.getStremioAuth).mockReturnValue(profileB);
            vi.mocked(api.getAuthenticatedStremioProfileId).mockResolvedValue(profileB.profileId);
            mockPlaybackContext({
                ...originalContext,
                accountId: createHash("sha256").update(profileB.authKey).digest("hex"),
                authGeneration: profileB.generation,
                profileScope: createHash("sha256").update(profileB.profileId).digest("hex"),
            });
            vi.mocked(api.getLibraryItem).mockResolvedValue({ ...item, state: { ...item.state, timeOffset: 350000 } });
            const data = createMpvData({ time_pos: 420 });
            await trySyncStremio(data, { snapshot: captureStremioPlayback(data) });
            expect(api.putLibraryItem).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ state: expect.objectContaining({ timeOffset: 420000 }) }),
                profileB.authKey,
            );
        });

        it("preserves the watched episode IDs when the same bitset is read against a reordered catalog", async () => {
            const episode3 = "tt1234567:1:3";
            const episode4 = "tt1234567:1:4";
            const watched = encodeWatched({
                anchorVideoId: episode3,
                anchorLength: 3,
                watchedEpisodes: [true, false, true, false],
            });
            config.stremio.history = true;
            const initial = resumeSnapshot();
            const originalContext = initial.context;
            if (!originalContext) throw new Error("Expected a versioned playback context");
            const setCatalog = (catalogVideoIds: string[]) =>
                mockPlaybackContext({ ...originalContext, catalogVideoIds });
            setCatalog([episode1, episode2, episode3, episode4]);
            vi.mocked(api.getLibraryItem).mockResolvedValue({ ...item, state: { ...item.state, watched } });
            await trySyncStremio(initial.data, { snapshot: captureStremioPlayback(initial.data) });

            setCatalog([episode2, episode1, episode3, episode4]);
            const data = createMpvData({ time_pos: 1400, percent_pos: 93 });
            await trySyncStremio(data, { snapshot: captureStremioPlayback(data) });
            expect(vi.mocked(api.putLibraryItem).mock.calls[0]?.[0].state?.watched).toBe(
                encodeWatched({ anchorVideoId: episode3, anchorLength: 3, watchedEpisodes: [true, true, true, false] }),
            );
        });
    });

    const resumeItem = {
        _id: "tt1234567",
        type: "series",
        state: { video_id: "tt1234567:1:2", duration: 1500000, timeOffset: 864000 },
    };

    it("reads the scoped offset for the exact episode without writing to the library", async () => {
        vi.mocked(api.getLibraryItem).mockResolvedValue(resumeItem);
        await expect(readStremioResumePosition(resumeSnapshot())).resolves.toMatchObject({ seconds: 864 });
        expect(api.getAuthenticatedStremioProfileId).toHaveBeenCalledWith(TEST_AUTH.authKey, expect.any(AbortSignal));
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("gives the watched catalog its own deadline after reading the library", async () => {
        vi.useFakeTimers();
        const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(), ms);
            return controller.signal;
        });
        const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const videoIds = ["tt1234567:1:1", "tt1234567:1:2"];
        const watched = encodeWatched({
            anchorVideoId: videoIds[0],
            anchorLength: 1,
            watchedEpisodes: [true, false],
        });
        vi.mocked(api.getAuthenticatedStremioProfileId).mockImplementationOnce(async () => {
            await delay(800);
            return TEST_AUTH.profileId;
        });
        vi.mocked(api.getLibraryItem).mockImplementationOnce(async () => {
            await delay(450);
            return { ...resumeItem, state: { ...resumeItem.state, watched } };
        });
        vi.mocked(meta.fetchVideoIds).mockImplementationOnce(async (_imdbId, signal) => {
            await delay(2500);
            return signal?.aborted ? null : videoIds;
        });

        try {
            const snapshot = resumeSnapshot();
            if (!snapshot.context) throw new Error("Expected a versioned playback context");
            mockPlaybackContext({ ...snapshot.context, catalogVideoIds: undefined });
            const position = readStremioResumePosition(captureStremioPlayback(snapshot.data));
            await vi.advanceTimersByTimeAsync(3750);
            await expect(position).resolves.toMatchObject({ seconds: 864 });
            expect(meta.fetchVideoIds).toHaveBeenCalledOnce();
        } finally {
            timeout.mockRestore();
            vi.useRealTimers();
        }
    });

    it("resumes a native temporary item even though it is outside the saved library", async () => {
        vi.mocked(api.getLibraryItem).mockResolvedValue({ ...resumeItem, temp: true, removed: true });
        await expect(readStremioResumePosition(resumeSnapshot())).resolves.toMatchObject({ seconds: 864 });
    });

    const preview = {
        name: "Verified Example",
        poster: "https://example.test/poster.jpg",
        posterShape: "poster" as const,
    };

    it.each([
        ["continue-watching", true, "RPC"],
        ["add-to-library", false, "RPC"],
        ["continue-watching", true, "opening"],
    ] as const)("creates an absent scoped item with the %s policy from the %s settings", async (policy, temporary, source) => {
        config.stremio.libraryCreation = source === "opening" ? "off" : policy;
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockResolvedValue(preview);
        vi.mocked(api.putLibraryItem).mockImplementationOnce(async (item) => {
            vi.mocked(api.getLibraryItemForCreation).mockResolvedValue(item);
        });
        const data = createMpvData();
        const snapshot = { ...resumeSnapshot(source === "opening" ? { libraryCreation: policy } : undefined), data };
        await expect(trySyncStremio(data, { snapshot })).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });
        expect(api.getLibraryItemForCreation).toHaveBeenCalledTimes(2);
        expect(api.putLibraryItem).toHaveBeenCalledWith(
            expect.objectContaining({
                ...preview,
                _id: "tt1234567",
                _ctime: expect.any(String),
                temp: temporary,
                removed: temporary,
                state: expect.objectContaining({ video_id: "tt1234567:1:2", timeOffset: 123000, timesWatched: 0 }),
            }),
            TEST_AUTH.authKey,
        );
    });

    it("preserves a removed item discovered before creation", async () => {
        config.stremio.libraryCreation = "add-to-library";
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockResolvedValue(preview);
        vi.mocked(api.getLibraryItemForCreation).mockResolvedValue({ ...resumeItem, removed: true, temp: false });
        const data = createMpvData();
        const snapshot = { ...resumeSnapshot(), data };
        await expect(trySyncStremio(data, { snapshot })).resolves.toMatchObject({ status: "skipped" });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("keeps a record another device creates with newer progress during the lookup", async () => {
        config.stremio.libraryCreation = "continue-watching";
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockResolvedValue(preview);
        vi.mocked(api.getLibraryItemForCreation).mockResolvedValue({
            ...resumeItem,
            _mtime: new Date().toISOString(),
            removed: false,
            temp: false,
        });
        const data = createMpvData();
        const snapshot = { ...resumeSnapshot(), data, capturedAt: Date.now() - 1_000 };
        await expect(trySyncStremio(data, { snapshot })).resolves.toMatchObject({ status: "skipped" });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("previews a conditional creation during dry-run without contacting Stremio", async () => {
        config.syncDryRun = true;
        config.stremio.libraryCreation = "continue-watching";
        const logger = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const data = createMpvData();
        const snapshot = { ...resumeSnapshot(), data };
        await trySyncStremio(data, { snapshot });
        expect(logger).toHaveBeenCalledWith(
            "[Stremio][dry-run] If absent, create tt1234567 (tt1234567:1:2) with continue-watching",
        );
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.getLibraryItemForCreation).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
        logger.mockRestore();
    });

    it("does not confirm a watched mark when the creation readback drops the bitset", async () => {
        config.stremio.libraryCreation = "continue-watching";
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockResolvedValue(preview);
        vi.mocked(api.putLibraryItem).mockImplementationOnce(async (item) => {
            expect(item.state?.watched).toEqual(expect.any(String));
            vi.mocked(api.getLibraryItemForCreation).mockResolvedValue({
                ...item,
                state: { ...item.state, watched: null },
            });
        });
        const data = createMpvData({ percent_pos: 90, time_pos: 1350 });
        const snapshot = { ...resumeSnapshot(), data };
        await expect(trySyncStremio(data, { snapshot })).resolves.toEqual({
            status: "error",
            reason: "library-creation-not-confirmed",
        });
    });

    it("stops before a creation write when the profile changes during metadata lookup", async () => {
        config.stremio.libraryCreation = "continue-watching";
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockImplementationOnce(async () => {
            vi.mocked(auth.getStremioAuth).mockReturnValue(null);
            return preview;
        });
        const data = createMpvData();
        const snapshot = { ...resumeSnapshot(), data };
        await expect(trySyncStremio(data, { snapshot })).resolves.toMatchObject({ status: "skipped" });
        expect(api.getLibraryItemForCreation).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("does not create after an IPC playback transition during the final read", async () => {
        config.stremio.libraryCreation = "continue-watching";
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);
        vi.mocked(meta.fetchCinemetaLibraryPreview).mockResolvedValue(preview);
        let unchanged = true;
        vi.mocked(api.getLibraryItemForCreation).mockImplementationOnce(async () => {
            unchanged = false;
            return null;
        });
        const data = createMpvData();
        const snapshot = { ...resumeSnapshot(), data };
        await expect(trySyncStremio(data, { snapshot, isPlaybackUnchanged: () => unchanged })).resolves.toMatchObject({
            status: "skipped",
        });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("reads the offset of an exact movie item", async () => {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567",
            name: "Example",
            type: "movie",
            season: null,
            episode: null,
            episodesInSeason: null,
            sessionId: "session-a",
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
        });
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            type: "movie",
            state: { video_id: "tt1234567", duration: 1500000, timeOffset: 864000 },
        });
        const data = createMpvData({ filename: "Example.mkv", season: null, episode: null, time_pos: 0 });
        await expect(readStremioResumePosition(captureStremioPlayback(data))).resolves.toMatchObject({ seconds: 864 });
    });

    it.each([
        { video_id: "tt1234567:1:1" },
        { timeOffset: "864000" },
        { timeOffset: 1499999 },
        { duration: 1320000 },
        { flaggedWatched: 1 },
        { watched: "unknown-format" },
        {
            watched: encodeWatched({
                anchorVideoId: "tt1234567:1:2",
                anchorLength: 2,
                watchedEpisodes: [false, true],
            }),
        },
    ])("does not resume an invalid or completed remote position %j", async (state) => {
        vi.mocked(api.getLibraryItem).mockResolvedValue({ ...resumeItem, state: { ...resumeItem.state, ...state } });
        await expect(readStremioResumePosition(resumeSnapshot())).resolves.toBeNull();
    });

    it("discards a delayed library read after the scoped credentials are revoked", async () => {
        vi.mocked(api.getLibraryItem).mockImplementationOnce(async () => {
            vi.mocked(auth.getStremioAuth).mockReturnValue(null);
            return resumeItem;
        });
        await expect(readStremioResumePosition(resumeSnapshot())).resolves.toBeNull();
    });

    it("does not read remote progress in dry-run", async () => {
        config.syncDryRun = true;
        await expect(readStremioResumePosition(resumeSnapshot())).resolves.toBeNull();
        expect(api.getLibraryItem).not.toHaveBeenCalled();
    });

    it("skips when auth is missing", async () => {
        vi.mocked(auth.getStremioAuth).mockReturnValue(null);

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({ status: "skipped", reason: "missing-auth" });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
    });

    it("blocks a token that the API associates with a different profile", async () => {
        vi.mocked(api.getAuthenticatedStremioProfileId).mockResolvedValue("profile-b");
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "profile-credential-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
    });

    it("drops a write if the profile changes while the library item is loading", async () => {
        vi.mocked(api.getLibraryItem).mockImplementationOnce(async (_id) => {
            vi.mocked(auth.getStremioAuth).mockReturnValue({
                ...TEST_AUTH,
                profileId: "profile-b",
                authKey: "other-key",
            });
            return { _id, state: {} };
        });
        await expect(trySyncStremio(createMpvData())).resolves.toMatchObject({ status: "skipped" });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("requires a playback context recaptured from a verified profile", async () => {
        const contextValue = context.readStremioPlaybackContext();
        expect(contextValue).not.toBeNull();
        if (!contextValue) throw new Error("Missing test fixture");
        mockPlaybackContext({ ...contextValue, profileScope: null });
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "unscoped-profile",
        });
        expect(api.getAuthenticatedStremioProfileId).not.toHaveBeenCalled();
    });

    it("does not revive old playback authorization after the same profile signs in again", async () => {
        vi.mocked(auth.getStremioAuth).mockReturnValue({ ...TEST_AUTH, generation: "generation-b" });
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "account-changed",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
    });

    it("retries a watched mark after the datastore write fails", async () => {
        const data = createMpvData({ percent_pos: 95 });
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(["tt1234567:1:1", "tt1234567:1:2"]);
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            state: { times_watched: 3 },
        });
        vi.mocked(api.putLibraryItem).mockRejectedValueOnce(new Error("connection closed"));

        await expect(trySyncStremio(data)).resolves.toMatchObject({ status: "error" });
        await expect(trySyncStremio(data)).resolves.toMatchObject({ status: "synced" });
        expect(vi.mocked(api.putLibraryItem).mock.calls[1]?.[0].state).toMatchObject({
            times_watched: 4,
            watched: expect.any(String),
        });
    });

    it("skips when context is missing or invalid", async () => {
        mockPlaybackContext(null);

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "missing-or-invalid-context",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
    });

    it("treats empty datastoreGet as a controlled skip", async () => {
        vi.mocked(api.getLibraryItem).mockResolvedValue(null);

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "library-item-not-found",
        });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("syncs Continue Watching below the future watched threshold", async () => {
        await expect(trySyncStremio(createMpvData({ percent_pos: 10 }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("returns a controlled interval skip for changed progress after a successful progress write", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });
        await expect(trySyncStremio(createMpvData({ percent_pos: 51, time_pos: 130 }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-interval",
        });

        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("flushes the last verified snapshot during the progress interval after the bridge context changes", async () => {
        const data = createMpvData({ percent_pos: 55, time_pos: 140 });
        const snapshot = {
            data,
            context: vi.mocked(context.readStremioPlaybackContext).getMockImplementation()?.(data) ?? null,
            authKey: "auth-key",
            capturedAt: Date.now(),
        };
        await trySyncStremio(createMpvData());
        mockPlaybackContext(null);
        await expect(trySyncStremio(data, { snapshot, flush: true })).resolves.toMatchObject({ status: "synced" });
        const [item] = vi.mocked(api.putLibraryItem).mock.calls[1];
        expect(item.state).toMatchObject({ timeOffset: 140000, video_id: "tt1234567:1:2" });
    });

    it("silently skips repeated unchanged progress after a successful progress write", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        for (const _ of [1, 2, 3]) {
            await expect(trySyncStremio(createMpvData({ pause: true }))).resolves.toEqual({
                status: "skipped",
                reason: "unchanged-progress",
                silent: true,
            });
        }

        expect(api.getLibraryItem).toHaveBeenCalledTimes(1);
        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("allows changed progress to use interval gating and sync again after the interval", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-06-07T10:00:00.000Z"));

        try {
            await expect(trySyncStremio(createMpvData())).resolves.toEqual({
                status: "synced",
                libraryItemId: "tt1234567",
            });
            await expect(trySyncStremio(createMpvData({ percent_pos: 51, time_pos: 130 }))).resolves.toEqual({
                status: "skipped",
                reason: "progress-interval",
            });

            vi.setSystemTime(new Date("2026-06-07T10:00:31.000Z"));

            await expect(trySyncStremio(createMpvData({ percent_pos: 51, time_pos: 130 }))).resolves.toEqual({
                status: "synced",
                libraryItemId: "tt1234567",
            });
        } finally {
            vi.useRealTimers();
        }

        expect(api.putLibraryItem).toHaveBeenCalledTimes(2);
    });

    it("silently skips repeated unchanged interval-gated progress after the first interval skip", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });
        await expect(trySyncStremio(createMpvData({ percent_pos: 51, time_pos: 130 }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-interval",
        });
        await expect(trySyncStremio(createMpvData({ percent_pos: 51, time_pos: 130 }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-interval",
            silent: true,
        });

        expect(api.getLibraryItem).toHaveBeenCalledTimes(1);
        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("marks watched at the threshold even when Continue Watching is interval-throttled", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-06-07T10:00:00.000Z"));
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(["tt1234567:1:1", "tt1234567:1:2", "tt1234567:1:3"]);
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                flagged_watched: 0,
                times_watched: 0,
            },
        });

        try {
            await expect(trySyncStremio(createMpvData({ percent_pos: 10, time_pos: 60 }))).resolves.toEqual({
                status: "synced",
                libraryItemId: "tt1234567",
            });
            await expect(trySyncStremio(createMpvData({ percent_pos: 90, time_pos: 1350 }))).resolves.toEqual({
                status: "synced",
                libraryItemId: "tt1234567",
            });
            await expect(trySyncStremio(createMpvData({ percent_pos: 90, time_pos: 1350 }))).resolves.toEqual({
                status: "skipped",
                reason: "progress-interval",
                silent: true,
            });
        } finally {
            vi.useRealTimers();
        }

        expect(api.putLibraryItem).toHaveBeenCalledTimes(2);
        const [watchedOnlyItem] = vi.mocked(api.putLibraryItem).mock.calls[1];
        expect(typeof watchedOnlyItem.state?.watched).toBe("string");
        expect(watchedOnlyItem.state?.flagged_watched).toBe(1);
        expect(watchedOnlyItem.state?.times_watched).toBe(1);
        expect(watchedOnlyItem.state?.timeOffset).toBeUndefined();
    });

    it("does not silently suppress unchanged progress after a playback file change", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        await expect(trySyncStremio(createMpvData({ filename: "Example S01E02 alternate.mkv" }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-interval",
        });

        expect(api.getLibraryItem).toHaveBeenCalledTimes(1);
        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("does not silently suppress unchanged progress after a Stremio context change", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });
        mockPlaybackContext({
            libraryItemId: "tt7654321",
            imdbId: "tt7654321",
            videoId: "tt7654321:1:2",
            name: "Example",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
        });

        await expect(trySyncStremio(createMpvData({ imdb_id: "tt7654321" }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt7654321",
        });

        expect(api.getLibraryItem).toHaveBeenCalledTimes(2);
        expect(api.putLibraryItem).toHaveBeenCalledTimes(2);
    });

    it("skips without datastore calls when progress is at zero percent", async () => {
        await expect(trySyncStremio(createMpvData({ percent_pos: 0, time_pos: 0, duration: 1500 }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-too-low",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("does not throttle useful progress after a zero percent skip", async () => {
        await expect(trySyncStremio(createMpvData({ percent_pos: 0, time_pos: 0, duration: 1500 }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-too-low",
        });
        await expect(trySyncStremio(createMpvData({ percent_pos: 2, time_pos: 30, duration: 1500 }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        expect(api.getLibraryItem).toHaveBeenCalledTimes(1);
        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("skips without datastore calls when elapsed time is below useful progress minimum", async () => {
        await expect(trySyncStremio(createMpvData({ percent_pos: 2, time_pos: 4, duration: 1500 }))).resolves.toEqual({
            status: "skipped",
            reason: "progress-too-low",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips stale series context when season does not match current playback", async () => {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567:2:2",
            name: "Example",
            type: "series",
            season: 2,
            episode: 2,
            episodesInSeason: 12,
        });

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips stale series context when episode does not match current playback", async () => {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567:1:3",
            name: "Example",
            type: "series",
            season: 1,
            episode: 3,
            episodesInSeason: 12,
        });

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("logs canonical Stremio identity in dry-run when parser season is missing", async () => {
        config.syncDryRun = true;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:30",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 30,
            episodesInSeason: 30,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                    series_title: "Dr. Stone",
                    season: null,
                    episode: 6,
                    filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                    imdb_id: "tt9679542",
                }),
            ),
        ).resolves.toEqual({ status: "skipped", reason: "dry-run" });

        expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("S04E30"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("S00E06"));
        expect(api.putLibraryItem).not.toHaveBeenCalled();
        consoleLogSpy.mockRestore();
    });

    it("logs deterministic split-part canonical identity in dry-run without Stremio context", async () => {
        config.syncDryRun = true;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        mockPlaybackContext(null);

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                    series_title: "Dr. Stone: Science Future Part 3",
                    season: null,
                    episode: 6,
                    filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                    imdb_id: "tt9679542",
                }),
            ),
        ).resolves.toEqual({ status: "skipped", reason: "dry-run" });

        expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("S04E30"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("S00E06"));
        consoleLogSpy.mockRestore();
    });

    it("does not log placeholder dry-run identity or debug detail when debug is disabled", async () => {
        config.syncDryRun = true;
        config.debug = false;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);
        mockPlaybackContext(null);

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "N/A",
                    series_title: "N/A",
                    season: 0,
                    episode: 0,
                    filename: "stremio-playlist.m3u8",
                    percent_pos: 0,
                    time_pos: 0,
                }),
            ),
        ).resolves.toEqual({ status: "skipped", reason: "dry-run" });
        logStremioSkipDetail("dry-run");

        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("N/A S00E00"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("S00E00"));
        expect(consoleDebugSpy).not.toHaveBeenCalledWith(expect.stringContaining("[Stremio][debug]"));
        consoleLogSpy.mockRestore();
        consoleDebugSpy.mockRestore();
    });

    it("allows Stremio skip detail when debug is enabled", () => {
        config.debug = true;
        const consoleDebugSpy = vi.spyOn(console, "debug").mockImplementation(() => undefined);

        logStremioSkipDetail("dry-run");

        expect(consoleDebugSpy).toHaveBeenCalledWith(expect.stringContaining("[Stremio][debug] Skip detail: dry-run"));
        consoleDebugSpy.mockRestore();
    });

    it("keeps first useful dry-run log when canonical identity exists", async () => {
        config.syncDryRun = true;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:33",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 33,
            episodesInSeason: 35,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr.STONE.S04E33.Wanting.Everything",
                    series_title: "Dr Stone: Science Future",
                    season: 4,
                    episode: 33,
                    filename: "Dr.STONE.S04E33.Wanting.Everything.mkv",
                    imdb_id: "tt9679542",
                    percent_pos: 85,
                }),
            ),
        ).resolves.toEqual({ status: "skipped", reason: "dry-run" });

        expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Dr. Stone S04E33 85%"));
        consoleLogSpy.mockRestore();
    });

    it("dedupes dry-run continue-watching logs by identity and coarse milestone", async () => {
        config.syncDryRun = true;
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:33",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 33,
            episodesInSeason: 35,
        });

        const createDryRunData = (percent_pos: number): MpvData =>
            createMpvData({
                media_title: "Dr.STONE.S04E33.Wanting.Everything",
                series_title: "Dr Stone: Science Future",
                season: 4,
                episode: 33,
                filename: "Dr.STONE.S04E33.Wanting.Everything.mkv",
                imdb_id: "tt9679542",
                percent_pos,
                time_pos: percent_pos * 15,
            });

        for (const percent of [0, 0, 5, 12, 15, 20, 25, 25, 86, 86, 90, 90, 100, 100]) {
            await expect(trySyncStremio(createDryRunData(percent))).resolves.toEqual({
                status: "skipped",
                reason: "dry-run",
            });
        }

        expect(consoleLogSpy).toHaveBeenCalledTimes(5);
        expect(consoleLogSpy).toHaveBeenNthCalledWith(1, expect.stringContaining("Dr. Stone S04E33 0%"));
        expect(consoleLogSpy).toHaveBeenNthCalledWith(2, expect.stringContaining("Dr. Stone S04E33 25%"));
        expect(consoleLogSpy).toHaveBeenNthCalledWith(3, expect.stringContaining("Dr. Stone S04E33 80%"));
        expect(consoleLogSpy).toHaveBeenNthCalledWith(4, expect.stringContaining("Dr. Stone S04E33 90%"));
        expect(consoleLogSpy).toHaveBeenNthCalledWith(5, expect.stringContaining("Dr. Stone S04E33 100%"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dr. Stone S04E33 5%"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dr. Stone S04E33 12%"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dr. Stone S04E33 15%"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dr. Stone S04E33 20%"));
        expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining("Dr. Stone S04E33 86%"));
        expect(
            consoleLogSpy.mock.calls.filter(([message]) => String(message).includes("Dr. Stone S04E33 80%")),
        ).toHaveLength(1);
        consoleLogSpy.mockRestore();
    });

    it("syncs canonical Stremio identity when parser has local split-part episode", async () => {
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:30",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 30,
            episodesInSeason: 30,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                    series_title: "Dr. Stone",
                    season: null,
                    episode: 6,
                    filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                    imdb_id: "tt9679542",
                    percent_pos: 10,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt9679542",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 4,
            episode: 30,
            video_id: "tt9679542:4:30",
        });
    });

    it("accepts Dr. Stone split-part context when canonical video id and position match despite arc title", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:48549",
            seriesId: "mal:48549",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:34",
            name: "Dr. STONE",
            type: "series",
            season: 4,
            episode: 34,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr Stone - Science Future Part 3 - Countdown",
                    series_title: "Dr Stone - Science Future Part 3",
                    season: null,
                    episode: 10,
                    filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 10.mkv",
                    imdb_id: undefined,
                    mal_id: 62568,
                    percent_pos: 10,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "mal:48549",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 4,
            episode: 34,
            video_id: "tt9679542:4:34",
        });
    });

    it("syncs bridge canonical identity for Jujutsu Kaisen split-entry playback", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:57658",
            seriesId: "mal:57658",
            imdbId: "tt12343534",
            videoId: "tt12343534:3:5",
            name: "Jujutsu Kaisen",
            type: "series",
            season: 3,
            episode: 5,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - E05",
                    series_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen",
                    season: null,
                    episode: 5,
                    filename:
                        "[Erai-raws] Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - 05 [1080p CR WEB-DL AVC AAC][MultiSub][FDCB43F3].mkv",
                    imdb_id: undefined,
                    mal_id: 57658,
                    percent_pos: 10,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "mal:57658",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 3,
            episode: 5,
            video_id: "tt12343534:3:5",
        });
        expect(updatedItem.state).not.toMatchObject({
            season: 1,
            episode: 5,
        });
    });

    it("syncs older same-episode Stremio context when secure IDs and position still match", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:57658",
            seriesId: "mal:57658",
            imdbId: "tt12343534",
            videoId: "tt12343534:3:5",
            name: "Jujutsu Kaisen",
            type: "series",
            season: 3,
            episode: 5,
            episodesInSeason: null,
            isFresh: false,
            savedAtMs: Date.parse("2026-06-05T23:58:21.008Z"),
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - E05",
                    series_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen",
                    season: null,
                    episode: 5,
                    filename:
                        "[Erai-raws] Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - 05 [1080p CR WEB-DL AVC AAC][MultiSub][FDCB43F3].mkv",
                    imdb_id: undefined,
                    mal_id: 57658,
                    percent_pos: 13,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "mal:57658",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 3,
            episode: 5,
            video_id: "tt12343534:3:5",
        });
    });

    it("rejects stale Jujutsu Kaisen context when the bridge episode differs", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:57658",
            seriesId: "mal:57658",
            imdbId: "tt12343534",
            videoId: "tt12343534:3:6",
            name: "Jujutsu Kaisen",
            type: "series",
            season: 3,
            episode: 6,
            episodesInSeason: null,
            isFresh: false,
            savedAtMs: Date.parse("2026-06-05T23:58:21.008Z"),
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - E05",
                    series_title: "Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen",
                    season: null,
                    episode: 5,
                    filename:
                        "[Erai-raws] Jujutsu Kaisen - Shimetsu Kaiyuu - Zenpen - 05 [1080p CR WEB-DL AVC AAC][MultiSub][FDCB43F3].mkv",
                    imdb_id: undefined,
                    mal_id: 57658,
                    percent_pos: 10,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("rejects older same-position context without secure matching identifiers", async () => {
        mockPlaybackContext({
            libraryItemId: "tt7654321",
            imdbId: null,
            videoId: "tt7654321:1:2",
            name: "Example",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
            isFresh: false,
            savedAtMs: Date.parse("2026-06-05T23:58:21.008Z"),
        });

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("keeps explicit canonical filename position when MAL overflow data is local to a split part", async () => {
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:33",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 33,
            episodesInSeason: 35,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr.STONE.S04E33.Wanting.Everything",
                    series_title: "Dr Stone: Science Future",
                    season: 4,
                    episode: 9,
                    filename: "Dr.STONE.S04E33.Wanting.Everything.mkv",
                    imdb_id: "tt9679542",
                    percent_pos: 80,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt9679542",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 4,
            episode: 33,
            video_id: "tt9679542:4:33",
        });
    });

    it("matches overflow-resolved playback by secure IMDb identity even when titles differ", async () => {
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:35",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 35,
            episodesInSeason: 35,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr.STONE.S04E35.Giant.Step",
                    series_title: "Dr. Stone: Science Future Part 3",
                    season: 4,
                    episode: 35,
                    adjusted_episode: 11,
                    filename: "Dr.STONE.S04E35.Giant.Step.mkv",
                    imdb_id: "tt9679542",
                    percent_pos: 80,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt9679542",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 4,
            episode: 35,
            video_id: "tt9679542:4:35",
        });
    });

    it("accepts MAL root versus sequel mismatch when secure IMDb and source position match", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:48549",
            seriesId: "mal:48549",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:35",
            name: "Dr. STONE",
            type: "series",
            season: 4,
            episode: 35,
            episodesInSeason: 35,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr.STONE.S04E35.Giant.Step",
                    series_title: "Dr. Stone: Science Future Part 3",
                    season: 4,
                    episode: 35,
                    adjusted_episode: 11,
                    filename: "Dr.STONE.S04E35.Giant.Step.mkv",
                    imdb_id: "tt9679542",
                    mal_id: 62568,
                    percent_pos: 80,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "mal:48549",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 4,
            episode: 35,
            video_id: "tt9679542:4:35",
        });
    });

    it("rejects different IMDb IDs even when names and source position match", async () => {
        mockPlaybackContext({
            libraryItemId: "tt0000001",
            imdbId: "tt0000001",
            videoId: "tt0000001:4:35",
            name: "Dr. Stone: Science Future Part 3",
            type: "series",
            season: 4,
            episode: 35,
            episodesInSeason: 35,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr.STONE.S04E35.Giant.Step",
                    series_title: "Dr. Stone: Science Future Part 3",
                    season: 4,
                    episode: 35,
                    filename: "Dr.STONE.S04E35.Giant.Step.mkv",
                    imdb_id: "tt9679542",
                    percent_pos: 80,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("rejects provider ID conflict when no IMDb match is available", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:111",
            seriesId: "mal:111",
            imdbId: null,
            videoId: "mal:111:4:35",
            name: "Dr. Stone: Science Future Part 3",
            type: "series",
            season: 4,
            episode: 35,
            episodesInSeason: 35,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Dr.STONE.S04E35.Giant.Step",
                    series_title: "Dr. Stone: Science Future Part 3",
                    season: 4,
                    episode: 35,
                    filename: "Dr.STONE.S04E35.Giant.Step.mkv",
                    imdb_id: undefined,
                    mal_id: 222,
                    percent_pos: 80,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("accepts verified aggregate IMDb catalog session when MAL season ID differs from library container ID", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:54595",
            seriesId: "mal:54595",
            imdbId: "tt14115938",
            videoId: "tt14115938:1:4",
            name: "Kage no Jitsuryokusha ni Naritakute!",
            nameSource: "metadata-by-id",
            metadataOrigin: "addon",
            mappingVerified: true,
            catalogVideoIds: ["tt14115938:1:1", "tt14115938:1:4", "tt14115938:2:1"],
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            type: "series",
            season: 1,
            episode: 4,
            episodesInSeason: null,
        });
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "mal:54595",
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                timeWatched: 0,
                overallTimeWatched: 0,
                timesWatched: 0,
                flaggedWatched: 0,
                video_id: "tt14115938:1:3",
            },
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "The.Eminence.in.Shadow.S01E04.1080p.DSNP.WEB-DL.DDP2.0.H.264-VARYG",
                    series_title: "The Eminence in Shadow",
                    season: 1,
                    episode: 4,
                    filename: "The.Eminence.in.Shadow.S01E04.1080p.DSNP.WEB-DL.DDP2.0.H.264-VARYG.mkv",
                    imdb_id: undefined,
                    mal_id: 48316,
                    stremioObservedIds: { mal_id: 48316 },
                    percent_pos: 50,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "mal:54595",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 1,
            episode: 4,
            video_id: "tt14115938:1:4",
        });
    });

    it("accepts verified aggregate IMDb catalog session when Kitsu season ID differs from library container ID", async () => {
        mockPlaybackContext({
            libraryItemId: "kitsu:47144",
            seriesId: "kitsu:47144",
            imdbId: "tt14115938",
            videoId: "tt14115938:1:4",
            name: "Kage no Jitsuryokusha ni Naritakute!",
            nameSource: "metadata-by-id",
            metadataOrigin: "addon",
            mappingVerified: true,
            catalogVideoIds: ["tt14115938:1:1", "tt14115938:1:4", "tt14115938:2:1"],
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            type: "series",
            season: 1,
            episode: 4,
            episodesInSeason: null,
        });
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "kitsu:47144",
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                timeWatched: 0,
                overallTimeWatched: 0,
                timesWatched: 0,
                flaggedWatched: 0,
            },
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "The.Eminence.in.Shadow.S01E04.1080p.DSNP.WEB-DL.DDP2.0.H.264-VARYG",
                    series_title: "The Eminence in Shadow",
                    season: 1,
                    episode: 4,
                    filename: "The.Eminence.in.Shadow.S01E04.1080p.DSNP.WEB-DL.DDP2.0.H.264-VARYG.mkv",
                    imdb_id: undefined,
                    kitsu_id: 44061,
                    stremioObservedIds: { mal_id: null, kitsu_id: 44061 },
                    percent_pos: 50,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "kitsu:47144",
        });
    });

    it("rejects differing MAL ID in a session when the IMDb catalog mapping is not verified", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:54595",
            seriesId: "mal:54595",
            imdbId: "tt14115938",
            videoId: "tt14115938:1:4",
            name: "Kage no Jitsuryokusha ni Naritakute!",
            mappingVerified: false,
            catalogVideoIds: ["tt14115938:1:4"],
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            type: "series",
            season: 1,
            episode: 4,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    series_title: "The Eminence in Shadow",
                    season: 1,
                    episode: 4,
                    filename: "The.Eminence.in.Shadow.S01E04.mkv",
                    imdb_id: undefined,
                    mal_id: 48316,
                    stremioObservedIds: { mal_id: 48316 },
                    percent_pos: 50,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("rejects differing MAL ID in a native non-IMDb session", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:54595",
            seriesId: "mal:54595",
            imdbId: null,
            videoId: "mal:54595:1:4",
            name: "Kage no Jitsuryokusha ni Naritakute!",
            mappingVerified: true,
            catalogVideoIds: ["mal:54595:1:4"],
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            type: "series",
            season: 1,
            episode: 4,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    series_title: "The Eminence in Shadow",
                    season: 1,
                    episode: 4,
                    filename: "The.Eminence.in.Shadow.S01E04.mkv",
                    imdb_id: undefined,
                    mal_id: 48316,
                    stremioObservedIds: { mal_id: 48316 },
                    percent_pos: 50,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("still rejects conflicting observed IMDb or TVDB IDs in a verified aggregate IMDb catalog session", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:54595",
            seriesId: "mal:54595",
            imdbId: "tt14115938",
            videoId: "tt14115938:1:4",
            name: "Kage no Jitsuryokusha ni Naritakute!",
            mappingVerified: true,
            catalogVideoIds: ["tt14115938:1:4"],
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            type: "series",
            season: 1,
            episode: 4,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    series_title: "The Eminence in Shadow",
                    season: 1,
                    episode: 4,
                    filename: "The.Eminence.in.Shadow.S01E04.mkv",
                    imdb_id: "tt9999999",
                    mal_id: 48316,
                    stremioObservedIds: { imdb_id: "tt9999999", mal_id: 48316 },
                    percent_pos: 50,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        mockPlaybackContext({
            libraryItemId: "tvdb:111",
            seriesId: "tvdb:111",
            imdbId: "tt14115938",
            videoId: "tt14115938:1:4",
            name: "Kage no Jitsuryokusha ni Naritakute!",
            mappingVerified: true,
            catalogVideoIds: ["tt14115938:1:4"],
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
            type: "series",
            season: 1,
            episode: 4,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    series_title: "The Eminence in Shadow",
                    season: 1,
                    episode: 4,
                    filename: "The.Eminence.in.Shadow.S01E04.mkv",
                    imdb_id: undefined,
                    tvdb_id: 222,
                    stremioObservedIds: { mal_id: null, tvdb_id: 222 },
                    percent_pos: 50,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("dedupes repeated playback-context-mismatch detail logs for the same fingerprint", async () => {
        const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
        mockPlaybackContext({
            libraryItemId: "tt7654321",
            imdbId: "tt7654321",
            videoId: "tt7654321:1:2",
            name: "Old Show",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
        });

        for (const _ of [1, 2, 3]) {
            await expect(
                trySyncStremio(
                    createMpvData({
                        media_title: "New Show",
                        series_title: "New Show",
                        filename: "New Show S01E02.mkv",
                        imdb_id: "tt9999999",
                    }),
                ),
            ).resolves.toEqual({
                status: "skipped",
                reason: "playback-context-mismatch",
            });
        }

        expect(
            consoleLogSpy.mock.calls.filter(([message]) => String(message).includes("playback-context-mismatch")),
        ).toHaveLength(1);
        consoleLogSpy.mockRestore();
    });

    it("skips stale same-title split-part context when canonical episode differs", async () => {
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: "tt9679542",
            videoId: "tt9679542:4:29",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 29,
            episodesInSeason: 30,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                    series_title: "Dr. Stone",
                    season: null,
                    episode: 6,
                    filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                    imdb_id: "tt9679542",
                    percent_pos: 10,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips canonical mismatch when title and IMDb identity are stale", async () => {
        mockPlaybackContext({
            libraryItemId: "tt9679542",
            imdbId: null,
            videoId: "tt9679542:4:30",
            name: "Dr. Stone",
            type: "series",
            season: 4,
            episode: 30,
            episodesInSeason: 30,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Another Show - 06",
                    series_title: "Another Show",
                    season: null,
                    episode: 6,
                    filename: "Another Show - 06.mkv",
                    imdb_id: undefined,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("rejects stale Jujutsu Kaisen context during Dr. Stone playback", async () => {
        mockPlaybackContext({
            libraryItemId: "mal:57658",
            seriesId: "mal:57658",
            imdbId: "tt12343534",
            videoId: "tt12343534:3:5",
            name: "Jujutsu Kaisen",
            type: "series",
            season: 3,
            episode: 5,
            episodesInSeason: null,
            isFresh: false,
            savedAtMs: Date.parse("2026-06-05T23:58:21.008Z"),
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "[Erai-raws] Dr Stone - Science Future Part 3 - 06",
                    series_title: "Dr. Stone",
                    season: null,
                    episode: 6,
                    filename: "[Erai-raws] Dr Stone - Science Future Part 3 - 06.mkv",
                    imdb_id: "tt9679542",
                    mal_id: 62568,
                    percent_pos: 10,
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });

        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("uses filename episode parsing when parsed MPV fields are unavailable", async () => {
        await expect(trySyncStremio(createMpvData({ season: null, episode: null }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("skips partial series context when season is missing", async () => {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567:1:2",
            name: "Example",
            type: "series",
            season: null,
            episode: 2,
            episodesInSeason: 12,
        });

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips partial series context when episode is missing", async () => {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567:1:2",
            name: "Example",
            type: "series",
            season: 1,
            episode: null,
            episodesInSeason: 12,
        });

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips same-position series context when title identity does not match", async () => {
        mockPlaybackContext({
            libraryItemId: "tt7654321",
            imdbId: null,
            videoId: "tt7654321:1:2",
            name: "Old Show",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "New Show",
                    series_title: "New Show",
                    filename: "New Show S01E02.mkv",
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips same-position generic context name that is only a substring of playback title", async () => {
        mockPlaybackContext({
            libraryItemId: "tt7654321",
            imdbId: null,
            videoId: "tt7654321:1:2",
            name: "Show",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "New Show - Episode 2",
                    series_title: "New Show",
                    filename: "New Show S01E02.mkv",
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("skips same-position tiny context name contained in unrelated playback fields", async () => {
        mockPlaybackContext({
            libraryItemId: "tt7654321",
            imdbId: null,
            videoId: "tt7654321:1:2",
            name: "It",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 12,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Little Witch - Episode 2",
                    series_title: "Little Witch",
                    filename: "Little Witch S01E02.mkv",
                }),
            ),
        ).resolves.toEqual({
            status: "skipped",
            reason: "playback-context-mismatch",
        });
        expect(api.getLibraryItem).not.toHaveBeenCalled();
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("syncs same-position series context when exact normalized title identity matches", async () => {
        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "Example - Episode 2",
                    series_title: "Example",
                    filename: "Example S01E02.mkv",
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("syncs same-position series context when localized conjunction differs (e.g. Rick e Morty vs Rick and Morty)", async () => {
        mockPlaybackContext({
            libraryItemId: "tt2861424",
            imdbId: "tt2861424",
            videoId: "tt2861424:1:2",
            name: "Rick e Morty",
            type: "series",
            season: 1,
            episode: 2,
            episodesInSeason: 11,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    media_title: "[DB] Rick and Morty - S01E02 [1080p][HEVC].mkv",
                    series_title: "Rick and Morty",
                    season: 1,
                    episode: 2,
                    filename: "[DB] Rick and Morty - S01E02 [1080p][HEVC].mkv",
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt2861424",
        });

        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("preserves the remote offset while local playback from the same episode is behind", async () => {
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            state: { video_id: "tt1234567:1:2", timeOffset: 500_000 },
        });
        await expect(trySyncStremio(createMpvData(), { preserveHigherProgress: true })).resolves.toEqual({
            status: "skipped",
            reason: "remote-progress-preserved",
        });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("preserves a higher position when the offered restart has no remote version", async () => {
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            state: { video_id: "tt1234567:1:2", timeOffset: 500_000 },
        });
        const result = await trySyncStremio(createMpvData(), {
            preserveHigherProgress: true,
            restartFrom: { seconds: 500 },
        });
        expect(result.status).toBe("skipped");
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it.each([
        [500_000, "version-a", "synced"],
        [600_000, "version-a", "skipped"],
        [500_000, "version-b", "skipped"],
    ])("compares the offered state before restarting from %i ms, version %s", async (offset, mtime, status) => {
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            _mtime: mtime,
            state: { video_id: "tt1234567:1:2", timeOffset: offset },
        });
        const result = await trySyncStremio(createMpvData(), {
            preserveHigherProgress: true,
            restartFrom: { seconds: 500, mtime: "version-a" },
        });
        expect(result.status).toBe(status);
        if (status === "synced") {
            expect(api.putLibraryItem).toHaveBeenCalledWith(
                expect.objectContaining({ state: expect.objectContaining({ timeOffset: 123_000 }) }),
                TEST_AUTH.authKey,
            );
        } else {
            expect(api.putLibraryItem).not.toHaveBeenCalled();
        }
    });

    it("updates only Continue Watching MVP fields", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];

        expect(updatedItem.state).toMatchObject({
            timeOffset: 123000,
            duration: 1500000,
            video_id: "tt1234567:1:2",
            season: 1,
            episode: 2,
            timeWatched: 111,
            overallTimeWatched: 222,
            timesWatched: 3,
            flaggedWatched: 1,
            watched: "existing-watched",
        });
        expect(typeof updatedItem.state?.lastWatched).toBe("string");
    });

    it("updates _mtime to current time in put payload", async () => {
        const beforeSync = new Date();

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const afterSync = new Date();
        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];

        expect(updatedItem._mtime).toBeDefined();
        const mtimeMs = Date.parse(updatedItem._mtime as string);
        expect(mtimeMs).toBeGreaterThanOrEqual(beforeSync.getTime());
        expect(mtimeMs).toBeLessThanOrEqual(afterSync.getTime());
    });

    it("sets season and episode for series items", async () => {
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).toMatchObject({
            season: 1,
            episode: 2,
        });
    });

    it("does not set season/episode for movie items", async () => {
        mockPlaybackContext({
            libraryItemId: "tt1234567",
            imdbId: "tt1234567",
            videoId: "tt1234567",
            name: "Example Movie",
            type: "movie",
            season: null,
            episode: null,
            episodesInSeason: null,
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    season: null,
                    episode: null,
                    filename: "Example Movie.mkv",
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state).not.toHaveProperty("season");
        expect(updatedItem.state).not.toHaveProperty("episode");
    });

    it("handles API errors as controlled sync errors", async () => {
        vi.mocked(api.getLibraryItem).mockRejectedValue(new Error("api down"));

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({ status: "error", reason: "api down" });
        expect(api.putLibraryItem).not.toHaveBeenCalled();
    });

    it("does not throttle a retry after a failed API attempt", async () => {
        vi.mocked(api.getLibraryItem).mockRejectedValueOnce(new Error("api down"));

        await expect(trySyncStremio(createMpvData())).resolves.toEqual({ status: "error", reason: "api down" });
        await expect(trySyncStremio(createMpvData())).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        expect(api.getLibraryItem).toHaveBeenCalledTimes(2);
        expect(api.putLibraryItem).toHaveBeenCalledTimes(1);
    });

    it("does not run risky watched writes even when threshold is reached", async () => {
        await trySyncStremio(createMpvData({ percent_pos: 99 }));

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state?.watched).toBe("existing-watched");
        expect(updatedItem.state?.timesWatched).toBe(3);
    });

    it("marks episode as watched when video IDs are available and episode not yet watched", async () => {
        const videoIds = ["tt1234567:1:1", "tt1234567:1:2", "tt1234567:1:3"];
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(videoIds);
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                timeWatched: 111,
                overallTimeWatched: 222,
                times_watched: 3,
                flagged_watched: 1,
            },
        });

        await expect(trySyncStremio(createMpvData({ percent_pos: 90 }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(typeof updatedItem.state?.watched).toBe("string");
        expect(updatedItem.state?.watched).toBeTruthy();
        expect(updatedItem.state?.flagged_watched).toBe(1);
        expect(updatedItem.state?.times_watched).toBe(4);
    });

    it("does not re-mark an already watched episode", async () => {
        const videoIds = ["tt1234567:1:1", "tt1234567:1:2", "tt1234567:1:3"];
        const existingWatched = encodeWatched({
            anchorVideoId: "tt1234567:1:2",
            anchorLength: 2,
            watchedEpisodes: [false, true, false],
        });
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(videoIds);
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "tt1234567",
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                timeWatched: 111,
                overallTimeWatched: 222,
                timesWatched: 3,
                flaggedWatched: 1,
                watched: existingWatched,
            },
        });

        await expect(trySyncStremio(createMpvData({ percent_pos: 90 }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state?.watched).toBe(existingWatched);
        expect(updatedItem.state?.timesWatched).toBe(3);
    });

    it("does not update watched when video IDs are null", async () => {
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(null);

        await expect(trySyncStremio(createMpvData({ percent_pos: 99 }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state?.watched).toBe("existing-watched");
        expect(updatedItem.state?.timesWatched).toBe(3);
    });

    it("does not mark watched when below threshold even with video IDs", async () => {
        const videoIds = ["tt1234567:1:1", "tt1234567:1:2", "tt1234567:1:3"];
        vi.mocked(meta.fetchVideoIds).mockResolvedValue(videoIds);

        await expect(trySyncStremio(createMpvData({ percent_pos: 70 }))).resolves.toEqual({
            status: "synced",
            libraryItemId: "tt1234567",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state?.watched).toBe("existing-watched");
    });

    it("marks watched after Stremio catalog shifts from newly added season 0 specials", async () => {
        const previousWatched = encodeWatched({
            anchorVideoId: "tt1234567:1:2",
            anchorLength: 3,
            watchedEpisodes: [false, true, true, false],
        });
        const shiftedCatalog = ["tt1234567:0:1", "tt1234567:0:2", "tt1234567:1:1", "tt1234567:1:2", "tt1234567:1:3"];
        mockPlaybackContext({
            libraryItemId: "mal:63382",
            seriesId: "mal:63382",
            imdbId: "tt1234567",
            videoId: "tt1234567:1:3",
            name: "Example",
            type: "series",
            season: 1,
            episode: 3,
            episodesInSeason: 3,
            mappingVerified: true,
            catalogVideoIds: shiftedCatalog,
            sessionId: TEST_AUTH.sessionId,
            accountId: createHash("sha256").update(TEST_AUTH.authKey).digest("hex"),
        });
        vi.mocked(api.getLibraryItem).mockResolvedValue({
            _id: "mal:63382",
            _mtime: "2026-03-15T10:00:00.000Z",
            state: {
                timeWatched: 0,
                overallTimeWatched: 1000,
                timesWatched: 0,
                flaggedWatched: 0,
                video_id: "tt1234567:1:3",
                watched: previousWatched,
            },
        });

        await expect(
            trySyncStremio(
                createMpvData({
                    filename: "Example S01E03.mkv",
                    episode: 3,
                    percent_pos: 95,
                }),
            ),
        ).resolves.toEqual({
            status: "synced",
            libraryItemId: "mal:63382",
        });

        const [updatedItem] = vi.mocked(api.putLibraryItem).mock.calls[0];
        expect(updatedItem.state?.watched).toBe(
            encodeWatched({
                anchorVideoId: "tt1234567:1:3",
                anchorLength: 5,
                watchedEpisodes: [false, false, true, true, true],
            }),
        );
    });

    it("logs a deduplicated warning when marking watched fails", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            const videoIds = ["tt1234567:1:1", "tt1234567:1:2"];
            vi.mocked(meta.fetchVideoIds).mockResolvedValue(videoIds);
            vi.mocked(api.getLibraryItem).mockResolvedValue({
                _id: "tt1234567",
                _mtime: "2026-03-15T10:00:00.000Z",
                state: {
                    watched: "tt1234567:1:99:99:eJyTZwAAAEAAIA==",
                },
            });

            await trySyncStremio(createMpvData({ percent_pos: 90, time_pos: 1350 }));
            await trySyncStremio(createMpvData({ percent_pos: 95, time_pos: 1425 }), { flush: true });

            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(warnSpy.mock.calls[0]?.[0]).toContain("Could not mark tt1234567:1:2 as watched");
        } finally {
            warnSpy.mockRestore();
        }
    });
});
