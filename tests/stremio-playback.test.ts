import { afterEach, expect, it, vi } from "vitest";
import { config } from "../src/core/config";
import type { MpvData } from "../src/integrations/mpv";
import type { StremioSyncResult } from "../src/stremio-sync/sync";

const { trySync } = vi.hoisted(() => ({ trySync: vi.fn() }));

vi.mock("../src/core/config", () => ({ config: { debug: false, syncDryRun: false, stremio: { enabled: true } } }));
vi.mock("../src/integrations/mpv", () => ({ isMpvPlaybackCurrent: vi.fn() }));
vi.mock("../src/stremio-sync/sync", () => ({
    captureStremioPlayback: (data: MpvData) => ({
        data,
        context: { libraryItemId: "tt123", videoId: "tt123:1:1" },
        authKey: "test",
        capturedAt: Date.now(),
    }),
    trySyncStremio: trySync,
}));

afterEach(() => {
    config.syncDryRun = false;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it("retains the disconnect flush when an in-flight sync starts a datastore backoff", async () => {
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
