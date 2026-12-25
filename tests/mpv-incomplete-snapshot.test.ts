import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { MpvData } from "../src/integrations/mpv";

const state = vi.hoisted(() => ({
    values: {} as Record<string, unknown>,
    events: null as EventEmitter | null,
    seeks: [] as unknown[][],
    beforeMetadata: undefined as (() => void) | undefined,
}));
vi.mock("node:net", () => ({
    createConnection: () => {
        const socket = new EventEmitter() as EventEmitter & { write: (message: string) => void; destroy: () => void };
        state.events = socket;
        socket.write = (message) => {
            const request = JSON.parse(message);
            if (request.command[0] === "seek") state.seeks.push(request.command);
            void Promise.resolve().then(() =>
                socket.emit(
                    "data",
                    Buffer.from(
                        `${JSON.stringify({ request_id: request.request_id, error: "success", data: state.values[request.command[1]] })}\n`,
                    ),
                ),
            );
        };
        socket.destroy = () => socket.emit("close");
        void Promise.resolve().then(() => socket.emit("connect"));
        return socket;
    },
}));
vi.mock("../src/core/parser", () => ({
    parseFilename: async () => ({
        series_title: "Movie",
        episode: null,
        season: null,
        media_type: "unknown",
        full_title: "Movie",
        episode_title: null,
    }),
}));
vi.mock("../src/core/metadata-router", () => ({
    routeMetadata: async () => {
        state.beforeMetadata?.();
        return { result: null, pipeline: null };
    },
}));
vi.mock("../src/console", () => ({ checkSeriesNameOverride: () => null }));
vi.mock("../src/stremio-sync/context", () => ({ readStremioPlaybackContext: () => null }));
afterEach(async () => {
    (await import("../src/integrations/mpv")).disconnect();
    state.beforeMetadata = undefined;
    vi.useRealTimers();
});
async function snapshot(fields: Record<string, unknown>, onParsedPlayback?: (data: MpvData) => void) {
    vi.resetModules();
    vi.useFakeTimers();
    state.seeks = [];
    state.values = {
        "filename/no-ext": "movie",
        "media-title": "movie",
        path: "movie.mkv",
        pause: true,
        "percent-pos": 85,
        "time-pos": 850,
        duration: 1000,
        "playlist-pos": 0,
        "playlist-count": 1,
        ...fields,
    };
    return (await import("../src/integrations/mpv")).getMpvData(onParsedPlayback);
}
it.each([
    "path",
    "pause",
    "playlist-pos",
    "playlist-count",
])("does not turn an unavailable %s into a playback transition", async (field) => {
    expect(await snapshot({ [field]: undefined })).toBeNull();
});
it("does not treat unavailable filename as a confirmed end", async () => {
    expect(await snapshot({ "filename/no-ext": undefined })).toBeNull();
});
it("still reports a confirmed idle player", async () => {
    expect(await snapshot({ "filename/no-ext": undefined, "idle-active": true, "playlist-count": 0 })).toMatchObject({
        filename: "N/A",
    });
});

it("supplies the parsed playback sample before looking up external metadata", async () => {
    const onParsedPlayback = vi.fn();
    state.beforeMetadata = () => {
        expect(onParsedPlayback).toHaveBeenCalledWith(
            expect.objectContaining({ mpvPid: 101, path: "movie.mkv", time_pos: 0, duration: 1000 }),
        );
    };
    expect(await snapshot({ pid: 101, "time-pos": 0 }, onParsedPlayback)).not.toBeNull();
    expect(onParsedPlayback).toHaveBeenCalledTimes(1);
});

it("seeks only the current item at the start of playback", async () => {
    const data = await snapshot({ pid: 101, "time-pos": 0, "percent-pos": 0, seeking: false });
    expect(data).not.toBeNull();
    if (!data) return;
    const { seekStremioResumePosition } = await import("../src/integrations/mpv");
    await expect(seekStremioResumePosition(data, 864, () => true)).resolves.toBe(true);
    expect(state.seeks).toEqual([["seek", 864, "absolute+exact"]]);
});

it("executes an explicit restart at zero after native resume", async () => {
    const data = await snapshot({ pid: 101, "time-pos": 42, seeking: false });
    expect(data).not.toBeNull();
    if (!data) return;
    const { seekStremioResumePosition } = await import("../src/integrations/mpv");
    await expect(seekStremioResumePosition(data, 0, () => true, "opening-choice")).resolves.toBe(true);
    expect(state.seeks).toEqual([["seek", 0, "absolute+exact"]]);
});

it.each(["seek", "start-file", "end-file"])("discards a resume after the player reports %s", async (event) => {
    const data = await snapshot({ pid: 101, "time-pos": 0, "percent-pos": 0, seeking: false });
    expect(data).not.toBeNull();
    if (!data) return;
    state.events?.emit("data", Buffer.from(`${JSON.stringify({ event })}\n`));
    const { seekStremioResumePosition } = await import("../src/integrations/mpv");
    await expect(seekStremioResumePosition(data, 864, () => true)).resolves.toBe(false);
    expect(state.seeks).toEqual([]);
});

it("keeps fileRevision intact on seek events but increments it on file transitions", async () => {
    const data = await snapshot({ pid: 101, "time-pos": 2, "percent-pos": 0.2, seeking: false });
    expect(data).not.toBeNull();
    if (!data || data.mpvFileRevision === undefined || data.mpvPlaybackRevision === undefined) {
        throw new Error("Expected mpvFileRevision and mpvPlaybackRevision on snapshot");
    }
    const { isMpvFileRevisionCurrent, isMpvPlaybackRevisionCurrent } = await import("../src/integrations/mpv");
    expect(isMpvFileRevisionCurrent(data.mpvFileRevision)).toBe(true);

    state.events?.emit("data", Buffer.from(`${JSON.stringify({ event: "seek" })}\n`));
    expect(isMpvPlaybackRevisionCurrent(data.mpvPlaybackRevision)).toBe(false);
    expect(isMpvFileRevisionCurrent(data.mpvFileRevision)).toBe(true);

    state.events?.emit("data", Buffer.from(`${JSON.stringify({ event: "start-file" })}\n`));
    expect(isMpvFileRevisionCurrent(data.mpvFileRevision)).toBe(false);
});
