import { afterEach, expect, it, vi } from "vitest";
import { config } from "../src/core/config";
import type { MpvData } from "../src/integrations/mpv";
import type { StremioResumePoint, StremioSyncResult } from "../src/stremio-sync/sync";

const {
    trySync,
    readResume,
    seekResume,
    canonicalIdentity,
    revisionCurrent,
    fileRevisionCurrent,
    readMpvState,
    openingSettings,
} = vi.hoisted(() => ({
    trySync: vi.fn(),
    readResume: vi.fn(),
    seekResume: vi.fn(),
    canonicalIdentity: vi.fn(() => ({ videoId: "tt123:1:1" }) as { videoId: string } | null),
    revisionCurrent: vi.fn(() => true),
    fileRevisionCurrent: vi.fn(() => true),
    readMpvState: vi.fn(
        async () => null as { timePos: number; pause: boolean; playbackRevision: number; fileRevision: number } | null,
    ),
    openingSettings: {} as { current?: { sync?: boolean; resume?: "always"; flushOnExit?: boolean } },
}));

vi.mock("../src/core/config", () => ({ config: { debug: false, syncDryRun: false, stremio: { enabled: true } } }));
vi.mock("../src/integrations/mpv", () => ({
    isMpvPlaybackCurrent: vi.fn(),
    isMpvPlaybackRevisionCurrent: revisionCurrent,
    isMpvFileRevisionCurrent: fileRevisionCurrent,
    readMpvPlaybackState: readMpvState,
    seekStremioResumePosition: seekResume,
}));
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
                  stremioSettings: openingSettings.current,
              }
            : { libraryItemId: "tt123", videoId: "tt123:1:1" },
        authKey: "test",
        capturedAt: Date.now(),
        authSavedAt: new Date().toISOString(),
    }),
    trySyncStremio: trySync,
    readStremioResumePosition: readResume,
    isStremioResumeCurrent: () => true,
}));

afterEach(() => {
    config.syncDryRun = false;
    config.stremio.enabled = true;
    config.stremio.resume = false;
    openingSettings.current = undefined;
    revisionCurrent.mockReturnValue(true);
    fileRevisionCurrent.mockReturnValue(true);
    readMpvState.mockResolvedValue(null);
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

function waitForResumeOffer(playback: typeof import("../src/stremio-sync/playback")) {
    return vi.waitFor(() => {
        const id = playback.getPendingStremioResumeOfferId();
        if (id === undefined) throw new Error("Expected an active resume offer");
        return id;
    });
}

it("does not resume or write when Stremio sync is off, even with an old opening override", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    config.stremio.enabled = false;
    openingSettings.current = { sync: true, resume: "always" };
    readResume.mockResolvedValue(null);
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    const data = resumeData(1089);

    playback.prepareStremioResume(data);
    playback.updateStremioPlayback({ ...data, time_pos: 42, mpvPlaybackRevision: 2 });
    await playback.flushStremioPlayback();

    expect(readResume).not.toHaveBeenCalled();
    expect(trySync).not.toHaveBeenCalled();
});

it("honors the opening's resume choice when Stremio sync is enabled in the RPC", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    config.stremio.enabled = true;
    config.stremio.resume = false;
    openingSettings.current = { sync: false, resume: "always" };
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    readResume.mockResolvedValueOnce({ seconds: 42 });
    seekResume.mockResolvedValueOnce(true);
    const data = resumeData(1090);

    playback.prepareStremioResume(data);
    await vi.waitFor(() => expect(seekResume).toHaveBeenCalledWith(data, 42, expect.any(Function), "opening-choice"));
    playback.updateStremioPlayback({ ...data, time_pos: 42, mpvPlaybackRevision: 2 });
    await vi.waitFor(() => expect(trySync).toHaveBeenCalled());
    await playback.flushStremioPlayback();
});

it("saves progress on exit even when an old opening disabled the final write", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    openingSettings.current = { flushOnExit: false };
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    const data = { ...resumeData(1091), time_pos: 20 };

    playback.updateStremioPlayback(data);
    await vi.waitFor(() => expect(trySync).toHaveBeenCalledOnce());
    await playback.flushStremioPlayback();
    expect(trySync).toHaveBeenCalledTimes(2);
    expect(trySync).toHaveBeenNthCalledWith(1, data, expect.objectContaining({ flush: false }));
    expect(trySync).toHaveBeenNthCalledWith(2, data, expect.objectContaining({ flush: true }));
});

it("prints each confirmed progress write for the same episode", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    trySync
        .mockResolvedValueOnce({ status: "synced", libraryItemId: "tt123" })
        .mockResolvedValueOnce({ status: "synced", libraryItemId: "tt123" })
        .mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    const first = { ...resumeData(1094), time_pos: 20, percent_pos: 2 };

    playback.updateStremioPlayback(first);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("[Stremio] Synced tt123 at 2%"));
    playback.updateStremioPlayback({ ...first, time_pos: 110, percent_pos: 11 });
    await vi.waitFor(() => expect(trySync).toHaveBeenCalledTimes(2));
    await playback.flushStremioPlayback();

    expect(log).toHaveBeenCalledWith("[Stremio] Synced tt123 at 11%");
});

it("saves the previous player's progress on replacement despite a legacy exit preference", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    const first = { ...resumeData(1092), time_pos: 20 };
    openingSettings.current = { flushOnExit: false };
    playback.updateStremioPlayback(first);
    await vi.waitFor(() => expect(trySync).toHaveBeenCalledOnce());

    openingSettings.current = undefined;
    playback.updateStremioPlayback({ ...resumeData(1093), time_pos: 25 });
    await playback.flushStremioPlayback();

    expect(trySync.mock.calls.filter(([data, opts]) => data.mpvPid === first.mpvPid && opts.flush)).toHaveLength(1);
});

it("checks resume once per item and holds initial progress while reading the library", async () => {
    const { updateStremioPlayback, flushStremioPlayback } = await import("../src/stremio-sync/playback");
    await flushStremioPlayback();
    vi.clearAllMocks();
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    config.stremio.resume = true;
    seekResume.mockResolvedValue(true);
    let finish!: (position: StremioResumePoint) => void;
    readResume.mockReturnValueOnce(new Promise<StremioResumePoint>((resolve) => (finish = resolve)));
    const data = resumeData(1001);

    updateStremioPlayback(data);
    updateStremioPlayback(data);
    expect(trySync).not.toHaveBeenCalled();
    expect(readResume).toHaveBeenCalledTimes(1);

    finish({ seconds: 24 });
    await vi.waitFor(() => expect(seekResume).toHaveBeenCalledWith(data, 24, expect.any(Function)));
    updateStremioPlayback({ ...data, time_pos: 24, mpvPlaybackRevision: 2 });
    expect(trySync).toHaveBeenCalled();
    expect(readResume).toHaveBeenCalledTimes(1);
    await flushStremioPlayback();
});

it("drops a delayed resume when the playlist advances", async () => {
    const { updateStremioPlayback, flushStremioPlayback } = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    trySync.mockResolvedValue({ status: "skipped", reason: "test", silent: true });
    config.stremio.resume = true;
    let finish!: (position: StremioResumePoint) => void;
    readResume.mockReturnValueOnce(new Promise<StremioResumePoint>((resolve) => (finish = resolve)));
    updateStremioPlayback(resumeData(1002));
    updateStremioPlayback(resumeData(1002, 2));
    finish({ seconds: 24 });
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
    let finish!: (position: StremioResumePoint) => void;
    readResume.mockReturnValueOnce(new Promise<StremioResumePoint>((resolve) => (finish = resolve)));
    const data = resumeData(1003);

    updateStremioPlayback({ ...data, time_pos: 4 });
    const progress = { ...data, time_pos: 6 };
    updateStremioPlayback(progress);
    await flushStremioPlayback();
    finish({ seconds: 24 });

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

it("offers an explicit restart even when MPV loaded an existing position", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 72, mtime: "2026-05-11T20:00:00Z" });
    seekResume.mockResolvedValueOnce(true);
    trySync.mockResolvedValue({ status: "synced", libraryItemId: "tt123" });
    const data = { ...resumeData(1010), time_pos: 40, percent_pos: 4 };

    playback.updateStremioPlayback(data);
    const id = await waitForResumeOffer(playback);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Saved position: 00:01:12. MPV opened at 00:00:40"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("1. Resume from Stremio (00:01:12)"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("2. Keep MPV playback (00:00:40)"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("3. Start from the beginning"));
    expect(seekResume).not.toHaveBeenCalled();
    expect(trySync).not.toHaveBeenCalled();
    await expect(playback.chooseStremioResume(id + 1, "start")).resolves.toBe(false);
    await expect(playback.chooseStremioResume(id, "start")).resolves.toBe(true);
    expect(seekResume).toHaveBeenCalledWith(data, 0, expect.any(Function), "opening-choice");

    playback.updateStremioPlayback(data);
    expect(trySync).not.toHaveBeenCalled();
    const progress = { ...data, time_pos: 8, percent_pos: 0.8, mpvPlaybackRevision: 2 };
    playback.updateStremioPlayback(progress);
    await vi.waitFor(() =>
        expect(trySync).toHaveBeenCalledWith(
            progress,
            expect.objectContaining({ restartFrom: { seconds: 72, mtime: "2026-05-11T20:00:00Z" } }),
        ),
    );
    await playback.flushStremioPlayback();
    expect(trySync).toHaveBeenLastCalledWith(
        progress,
        expect.objectContaining({ flush: true, restartFrom: undefined }),
    );
});

it("expires the console offer after a manual seek", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 72 });
    const data = resumeData(1011);
    playback.updateStremioPlayback(data);
    const id = await waitForResumeOffer(playback);
    revisionCurrent.mockReturnValue(false);
    await expect(playback.chooseStremioResume(id, "stremio")).resolves.toBe(false);
    expect(playback.getPendingStremioResumeOfferId()).toBeUndefined();
    expect(seekResume).not.toHaveBeenCalled();
    revisionCurrent.mockReturnValue(true);
    await playback.flushStremioPlayback();
});

it("keeps the console offer alive after an in-place internal MPV seek (e.g. filter attach)", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T03:50:17.000Z"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 938 });
    seekResume.mockResolvedValueOnce(true);

    const data: MpvData = {
        ...resumeData(1017),
        pause: false,
        time_pos: 0,
        mpvPlaybackRevision: 1,
        mpvFileRevision: 1,
    };
    playback.updateStremioPlayback(data);
    await vi.advanceTimersByTimeAsync(0);
    const id = playback.getPendingStremioResumeOfferId();
    if (id === undefined) throw new Error("Expected active resume offer");

    // 2.2s later, MPV emits an internal seek event (e.g. vf/af filter reinit) at the same timestamp
    vi.advanceTimersByTime(2_200);
    playback.updateStremioPlayback({ ...data, time_pos: 2.2, mpvPlaybackRevision: 2, mpvFileRevision: 1 });
    expect(playback.getPendingStremioResumeOfferId()).toBe(id);

    await expect(playback.chooseStremioResume(id, "stremio")).resolves.toBe(true);
    expect(seekResume).toHaveBeenCalledWith(
        expect.objectContaining({ mpvPlaybackRevision: 2 }),
        938,
        expect.any(Function),
        "opening-choice",
    );
    await playback.flushStremioPlayback();
});

it("cancels and logs when playback jumps via a real manual seek during an offer", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T03:50:17.000Z"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 938 });

    const data: MpvData = {
        ...resumeData(1018),
        pause: false,
        time_pos: 0,
        mpvPlaybackRevision: 1,
        mpvFileRevision: 1,
    };
    playback.updateStremioPlayback(data);
    await vi.advanceTimersByTimeAsync(0);
    expect(playback.getPendingStremioResumeOfferId()).toBeDefined();

    // 1s later, user manually seeks forward to 30s
    vi.advanceTimersByTime(1_000);
    playback.updateStremioPlayback({ ...data, time_pos: 30, mpvPlaybackRevision: 2, mpvFileRevision: 1 });
    expect(playback.getPendingStremioResumeOfferId()).toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Stremio] Resume choice cancelled after playback position changed.");
    await playback.flushStremioPlayback();
});

it("reconciles an in-place internal seek that happens right before the user answers the offer", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T03:50:17.000Z"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 938 });
    seekResume.mockResolvedValueOnce(true);

    const data: MpvData = {
        ...resumeData(1019),
        pause: false,
        time_pos: 0,
        mpvPlaybackRevision: 1,
        mpvFileRevision: 1,
    };
    playback.updateStremioPlayback(data);
    await vi.advanceTimersByTimeAsync(0);
    const id = playback.getPendingStremioResumeOfferId();
    if (id === undefined) throw new Error("Expected active resume offer");

    // Internal seek happens between poll ticks right before user presses 1
    vi.advanceTimersByTime(2_200);
    revisionCurrent.mockImplementation((rev?: number) => rev === 2);
    fileRevisionCurrent.mockReturnValue(true);
    readMpvState.mockResolvedValueOnce({ timePos: 2.2, pause: false, playbackRevision: 2, fileRevision: 1 });

    await expect(playback.chooseStremioResume(id, "stremio")).resolves.toBe(true);
    expect(seekResume).toHaveBeenCalledWith(
        expect.objectContaining({ mpvPlaybackRevision: 2 }),
        938,
        expect.any(Function),
        "opening-choice",
    );
    await playback.flushStremioPlayback();
});

it("keeps MPV playing and protects the higher remote position when the offer times out", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 72 });
    const data = { ...resumeData(1012), time_pos: 8 };
    playback.updateStremioPlayback(data);
    await vi.advanceTimersByTimeAsync(29_999);
    playback.updateStremioPlayback(data);
    expect(trySync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    playback.updateStremioPlayback(data);
    expect(trySync).toHaveBeenCalledWith(data, expect.objectContaining({ preserveHigherProgress: true }));
    expect(seekResume).not.toHaveBeenCalled();
    await playback.flushStremioPlayback();
});

it("uses the remote position in always mode even after native resume", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    config.stremio.resume = "always";
    readResume.mockResolvedValueOnce({ seconds: 32 });
    seekResume.mockResolvedValueOnce(true);
    const data = { ...resumeData(1013), time_pos: 71 };
    playback.updateStremioPlayback(data);
    await vi.waitFor(() => expect(seekResume).toHaveBeenCalledWith(data, 32, expect.any(Function), "opening-choice"));
    await playback.flushStremioPlayback();
});

it("flushes the current MPV sample with progress protection when closed during an offer", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 72 });
    const data = { ...resumeData(1014), time_pos: 90, percent_pos: 9 };
    playback.updateStremioPlayback(data);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("Keep MPV playback")));
    expect(trySync).not.toHaveBeenCalled();
    await playback.flushStremioPlayback();
    expect(trySync).toHaveBeenCalledWith(data, expect.objectContaining({ flush: true, preserveHigherProgress: true }));
});

it("keeps the flush sample if MPV rejects the chosen seek", async () => {
    const playback = await import("../src/stremio-sync/playback");
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => {});
    config.stremio.resume = "ask";
    readResume.mockResolvedValueOnce({ seconds: 72 });
    seekResume.mockResolvedValueOnce(false);
    const data = { ...resumeData(1015), time_pos: 90, percent_pos: 9 };
    playback.updateStremioPlayback(data);
    const id = await waitForResumeOffer(playback);

    await expect(playback.chooseStremioResume(id, "start")).resolves.toBe(false);
    await playback.flushStremioPlayback();
    expect(trySync).toHaveBeenCalledWith(
        data,
        expect.objectContaining({ flush: true, preserveHigherProgress: true, restartFrom: undefined }),
    );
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

it("cancels a hung sync at the shutdown deadline without attempting a late flush", async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    let activeSignal: AbortSignal | undefined;
    trySync.mockImplementationOnce((_data, options) => {
        activeSignal = options.signal;
        return new Promise((resolve) => {
            options.signal?.addEventListener("abort", () => resolve({ status: "error", reason: "aborted" }), {
                once: true,
            });
        });
    });
    const { updateStremioPlayback, flushStremioPlayback } = await import("../src/stremio-sync/playback");
    updateStremioPlayback({ ...resumeData(1016), time_pos: 20 });
    const stopping = flushStremioPlayback();
    await vi.advanceTimersByTimeAsync(3999);
    expect(activeSignal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(activeSignal?.aborted).toBe(true);
    expect(trySync).toHaveBeenCalledTimes(1);
});
