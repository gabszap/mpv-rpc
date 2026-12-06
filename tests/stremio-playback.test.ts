import { afterEach, expect, it, vi } from "vitest";
import { config } from "../src/core/config";
import type { MpvData } from "../src/integrations/mpv";
import type { StremioSyncResult } from "../src/stremio-sync/sync";

const { trySync, readResume, seekResume, canonicalIdentity } = vi.hoisted(() => ({
    trySync: vi.fn(),
    readResume: vi.fn(),
    seekResume: vi.fn(),
    canonicalIdentity: vi.fn(() => ({ videoId: "tt123:1:1" }) as { videoId: string } | null),
}));

vi.mock("../src/core/config", () => ({ config: { debug: false, syncDryRun: false, stremio: { enabled: true } } }));
vi.mock("../src/integrations/mpv", () => ({ isMpvPlaybackCurrent: vi.fn(), seekStremioResumePosition: seekResume }));
vi.mock("../src/stremio-sync/identity", () => ({ getCanonicalStremioIdentity: canonicalIdentity }));
vi.mock("../src/stremio-sync/sync", () => ({
    captureStremioPlayback: (data: MpvData) => ({
        data,
        context: data.mpvPid
            ? {
                  libraryItemId: "tt123",
                  sessionId: `session-${data.mpvPid}`,
                  videoId: `tt123:1:${data.episode}`,
                  authGeneration: "active",
                  selectedForPlayback: data.episode === 1,
              }
            : { libraryItemId: "tt123", videoId: "tt123:1:1" },
        authKey: "test",
        capturedAt: Date.now(),
    }),
    trySyncStremio: trySync,
    readStremioResumePosition: readResume,
    isStremioResumeCurrent: () => true,
}));

afterEach(() => {
    config.syncDryRun = false;
    config.stremio.resume = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

function resumeData(mpvPid: number, episode = 1): MpvData {
    return {
        media_title: `Example S01E0${episode}`,
        series_title: "Example",
        season: 1,
        episode,
        episode_title: null,
        filename: `Example.S01E0${episode}.mkv`,
        path: `Example.S01E0${episode}.mkv`,
        mpvPid,
        mpvPlaybackRevision: episode,
        pause: true,
        percent_pos: 0,
        time_pos: 0,
        duration: 1000,
        artist: "",
        cover_image: null,
        mal_id: null,
        total_episodes: null,
        adjusted_episode: null,
        playlistPos: episode - 1,
        playlistCount: 2,
    };
}

it("checks resume once per item and holds initial progress while reading the library", async () => {
    const { updateStremioPlayback, flushStremioPlayback } = await import("../src/stremio-sync/playback");
    await flushStremioPlayback();
    vi.clearAllMocks();
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    config.stremio.resume = true;
    seekResume.mockResolvedValue(true);
    let finish!: (position: number) => void;
    readResume.mockReturnValueOnce(new Promise<number>((resolve) => (finish = resolve)));
    const data = resumeData(1001);

    updateStremioPlayback(data);
    updateStremioPlayback(data);
    expect(trySync).not.toHaveBeenCalled();
    expect(readResume).toHaveBeenCalledTimes(1);

    finish(24);
    await vi.waitFor(() => expect(seekResume).toHaveBeenCalledWith(data, 24, expect.any(Function)));
    updateStremioPlayback({ ...data, time_pos: 24 });
    expect(trySync).toHaveBeenCalled();
    expect(readResume).toHaveBeenCalledTimes(1);
    await flushStremioPlayback();
});

it("drops a delayed resume when the playlist advances", async () => {
    const { updateStremioPlayback, flushStremioPlayback } = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    config.stremio.resume = true;
    let finish!: (position: number) => void;
    readResume.mockReturnValueOnce(new Promise<number>((resolve) => (finish = resolve)));
    updateStremioPlayback(resumeData(1002));
    updateStremioPlayback(resumeData(1002, 2));
    finish(24);
    await vi.waitFor(() => expect(trySync).toHaveBeenCalled());
    expect(readResume).toHaveBeenCalledTimes(1);
    expect(seekResume).not.toHaveBeenCalled();
    await flushStremioPlayback();
});

it("preserves progress for shutdown when a pending resume outlasts the opening window", async () => {
    const { updateStremioPlayback, flushStremioPlayback } = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    config.stremio.resume = true;
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    let finish!: (position: number) => void;
    readResume.mockReturnValueOnce(new Promise<number>((resolve) => (finish = resolve)));
    const data = resumeData(1003);

    updateStremioPlayback({ ...data, time_pos: 4 });
    const progress = { ...data, time_pos: 6 };
    updateStremioPlayback(progress);
    await flushStremioPlayback();
    finish(24);

    expect(trySync).toHaveBeenCalledWith(progress, expect.objectContaining({ flush: true }));
    expect(seekResume).not.toHaveBeenCalled();
});

it("can use added identity evidence after the first parsed sample", async () => {
    const { prepareStremioResume, updateStremioPlayback, flushStremioPlayback } = await import(
        "../src/stremio-sync/playback"
    );
    vi.clearAllMocks();
    config.stremio.resume = true;
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    canonicalIdentity.mockReturnValueOnce(null);
    readResume.mockResolvedValueOnce(null);
    const data = resumeData(1004);

    prepareStremioResume(data);
    expect(readResume).not.toHaveBeenCalled();
    updateStremioPlayback({ ...data, mal_id: 123 });
    expect(readResume).toHaveBeenCalledTimes(1);
    await flushStremioPlayback();
});

it("retains the disconnect flush when an in-flight sync starts a datastore backoff", async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let finish!: (result: StremioSyncResult) => void;
    trySync.mockImplementationOnce(
        () =>
            new Promise<StremioSyncResult>((resolve) => {
                finish = resolve;
            }),
    );
    trySync.mockResolvedValue({ status: "synced", libraryItemId: "tt123" });

    const { updateStremioPlayback, stopStremioPlayback } = await import("../src/stremio-sync/playback");
    const data = {
        media_title: "Example S01E01",
        series_title: "Example",
        season: 1,
        episode: 1,
        episode_title: null,
        filename: "Example.S01E01.mkv",
        pause: false,
        percent_pos: 30,
        time_pos: 300,
        duration: 1000,
        artist: "",
        cover_image: null,
        mal_id: null,
        total_episodes: null,
        adjusted_episode: null,
        playlistPos: 0,
        playlistCount: 1,
    };
    updateStremioPlayback(data);
    stopStremioPlayback();
    finish({ status: "error", reason: "HTTP 429", retryAfterMs: 5000 });
    await vi.advanceTimersByTimeAsync(4999);
    expect(trySync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(trySync).toHaveBeenNthCalledWith(2, data, expect.objectContaining({ flush: true }));
    expect(log).toHaveBeenCalledWith("[Stremio] Synced tt123 at 30%");

    config.syncDryRun = true;
    log.mockClear();
    trySync.mockResolvedValue({ status: "skipped", reason: "dry-run" });
    updateStremioPlayback(data);
    await vi.advanceTimersByTimeAsync(0);
    expect(log).not.toHaveBeenCalled();
});
