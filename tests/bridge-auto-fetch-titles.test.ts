import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { Server } from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { encodeWatched } from "../src/stremio-sync/bitset";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-queue-titles-"));
const originalConfigDir = process.env.STREMIO_MPV_CONFIG_DIR;
const originalPipe = process.env.MPV_IPC_PATH;
const ipcPath =
    process.platform === "win32" ? `\\\\.\\pipe\\mpv-queue-titles-${process.pid}` : path.join(dir, "mpv.sock");
const realFetch = globalThis.fetch;
let server: Server;
let ipcServer: net.Server;
let baseUrl: string;
let resetDedupe: () => void;
let episodeTitle: string | null;
let playingPath = "";
let providerVideoId = "";
let switchDuringFetch = false;
let rejectAppend = false;
let seriesName: string;
let queuedPlaylists: Array<{ file: string; content: string }> = [];

beforeAll(async () => {
    process.env.STREMIO_MPV_CONFIG_DIR = dir;
    process.env.MPV_IPC_PATH = ipcPath;
    ipcServer = net.createServer((socket) => {
        let buffer = "";
        socket.on("data", (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                if (!line.trim()) continue;
                const request = JSON.parse(line);
                const [command, file] = request.command;
                if (command === "loadlist") {
                    queuedPlaylists.push({ file, content: fs.readFileSync(file, "utf8") });
                    // MPV can emit events before replying to the append command.
                    socket.write(`${JSON.stringify({ event: "playlist-changed" })}\n`);
                }
                const properties = { pid: 123, path: playingPath, playlist: [] };
                socket.write(
                    `${JSON.stringify({
                        request_id: request.request_id,
                        error: command === "loadlist" && rejectAppend ? "error" : "success",
                        data: command === "get_property" ? properties[file as keyof typeof properties] : null,
                    })}\n`,
                );
            }
        });
    });
    await new Promise<void>((resolve) => ipcServer.listen(ipcPath, resolve));
    const imported = await import("../stremio-mpv-bridge/server.js");
    const { app, _autoFetchDedupeForTests } = imported.default ?? imported;
    resetDedupe = _autoFetchDedupeForTests.resetAutoFetchDedupeForTests;
    server = await new Promise((resolve) => {
        const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing bridge test address");
    baseUrl = `http://127.0.0.1:${address.port}`;
    const response = await realFetch(`${baseUrl}/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            providers: [{ id: "test", name: "Test", url: "https://provider.test", enabled: true }],
            autoFetch: { enabled: true },
        }),
    });
    expect(response.status).toBe(200);
});

beforeEach(() => {
    resetDedupe();
    queuedPlaylists = [];
    rejectAppend = false;
    seriesName = "Doctor Who";
    episodeTitle = "Meia-noite";
    providerVideoId = "tt0436992:4:10";
    playingPath = "";
    switchDuringFetch = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("http://localhost:9632/")) {
            return realFetch(url.replace("http://localhost:9632", baseUrl), init);
        }
        if (url.includes("/meta/series/")) {
            return Response.json({ meta: { videos: [{ id: providerVideoId, title: episodeTitle }] } });
        }
        if (url.includes("/stream/series/")) {
            if (switchDuringFetch) playingPath = "https://video.test/a-different-playback";
            return Response.json({
                streams: [
                    {
                        url: "https://video.test/stream?token=preserve-me",
                        title:
                            providerVideoId === "tt0436992:4:10"
                                ? "Release.S04E10.1080p.WEB-DL.mkv"
                                : "Steel.Ball.Run.S06E12.1080p.mkv",
                    },
                ],
            });
        }
        return Response.json({});
    });
});

afterAll(async () => {
    vi.unstubAllGlobals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => ipcServer.close(() => resolve()));
    if (originalConfigDir === undefined) delete process.env.STREMIO_MPV_CONFIG_DIR;
    else process.env.STREMIO_MPV_CONFIG_DIR = originalConfigDir;
    if (originalPipe === undefined) delete process.env.MPV_IPC_PATH;
    else process.env.MPV_IPC_PATH = originalPipe;
    fs.rmSync(dir, { recursive: true, force: true });
});

async function autoFetch(expectedAdded = 1): Promise<void> {
    const response = await realFetch(`${baseUrl}/auto-fetch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            imdbId: "tt0436992",
            name: seriesName,
            type: "series",
            season: 4,
            episode: 9,
            extraEpisodes: 1,
        }),
    });
    expect(await response.json()).toMatchObject({ success: true, added: expectedAdded });
    expect(queuedPlaylists).toHaveLength(1);
}

it("appends a named playlist entry before the episode is played, preserving its URL", async () => {
    await autoFetch();
    expect(queuedPlaylists).toHaveLength(1);
    expect(queuedPlaylists[0].content).toContain(
        "#EXTINF:-1,Doctor Who S04E10 - Meia-noite\nhttps://video.test/stream?token=preserve-me",
    );
    expect(fs.existsSync(queuedPlaylists[0].file)).toBe(false);
});

it("uses series and episode numbers when the provider has no episode title", async () => {
    episodeTitle = null;
    await autoFetch();
    expect(queuedPlaylists[0].content).toContain("#EXTINF:-1,Doctor Who S04E10\n");
});

it("also names anime entries and prevents multiline titles from injecting playlist entries", async () => {
    seriesName = "Dr. Stone";
    episodeTitle = "A New World\n#EXTINF:-1,unexpected";
    await autoFetch();
    expect(queuedPlaylists[0].content).toContain("#EXTINF:-1,Dr. Stone S04E10 - A New World - #EXTINF:-1,unexpected\n");
    expect(queuedPlaylists[0].content.split("\n").filter((line) => line.startsWith("#EXTINF:"))).toHaveLength(1);
});

it("cleans up temporary playlists when MPV rejects the append", async () => {
    rejectAppend = true;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
        await autoFetch(0);
        expect(queuedPlaylists).toHaveLength(1);
        expect(fs.existsSync(queuedPlaylists[0].file)).toBe(false);
    } finally {
        errorLog.mockRestore();
    }
});

it.each([
    { verified: true, revoked: false, addonMetadata: true, expected: 11 },
    { verified: true, revoked: false, addonMetadata: true, overlap: true, expected: 11 },
    { verified: true, revoked: false, addonMetadata: false, expected: 11 },
    { verified: false, revoked: false, addonMetadata: true, expected: 10 },
    { verified: true, revoked: true, addonMetadata: true, expected: null },
    { verified: true, revoked: true, addonMetadata: true, watchedAll: true, expected: null },
])("binds AutoFetch history to its profile (verified=$verified, revoked=$revoked, metadata=$addonMetadata, overlap=$overlap, watchedAll=$watchedAll)", async ({
    verified,
    revoked,
    addonMetadata,
    expected,
    overlap,
    watchedAll,
}) => {
    const file = path.join(dir, ".stremio-mpv-config.json");
    const tokens = path.join(dir, ".stremio_tokens.json");
    const original = fs.readFileSync(file, "utf8");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const ids = [9, 10, 11, 12].map((n) => `tt0436992:4:${n}`);
    const watched = encodeWatched(
        watchedAll
            ? { anchorVideoId: ids[3], anchorLength: 4, watchedEpisodes: [true, true, true, true] }
            : { anchorVideoId: ids[1], anchorLength: 2, watchedEpisodes: [true, true] },
    );
    const entry = {
        type: "series",
        libraryItemId: "tt0436992",
        seriesId: "tt0436992",
        imdbId: "tt0436992",
        season: 4,
        episode: 9,
        videoId: ids[0],
        name: "Doctor Who",
    };
    playingPath = "https://video.test/doctor-who-9";
    const pathHash = hash(playingPath);
    const sessionId = "history-session";
    fs.writeFileSync(
        file,
        JSON.stringify({
            ...JSON.parse(original),
            stremioPlayback: {
                version: 1,
                status: "active",
                pid: 123,
                sessionId,
                entries: { [pathHash]: entry },
                catalogVideoIds: ids,
                playlistHistoryMode: "unwatched",
                profileScope: hash("profile-a"),
                accountId: hash("key-a"),
                authGeneration: "generation-a",
            },
        }),
    );
    fs.writeFileSync(
        tokens,
        JSON.stringify({ sessionId, profileId: "profile-a", authKey: "key-a", generation: "generation-a" }),
    );
    const streamStarted = Promise.withResolvers<void>();
    const releaseStream = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/getUser")) return Response.json({ result: { _id: verified ? "profile-a" : "profile-b" } });
        if (url.endsWith("/datastoreGet"))
            return Response.json({ result: [{ _id: "tt0436992", type: "series", state: { watched } }] });
        if (url.startsWith("https://v3-cinemeta.strem.io/"))
            return Response.json({ meta: { id: "tt0436992", type: "series", videos: ids.map((id) => ({ id })) } });
        if (url.includes("/meta/series/") && !addonMetadata) return Response.json({});
        if (url.includes("/meta/series/")) {
            if (revoked && watchedAll) fs.writeFileSync(tokens, JSON.stringify({ sessionId, revoked: true }));
            return Response.json({ meta: { id: "tt0436992", type: "series", videos: ids.map((id) => ({ id })) } });
        }
        const episode = Number(url.match(/:4:(\d+)\.json$/)?.[1]);
        if (overlap && episode === 11) {
            streamStarted.resolve();
            await releaseStream.promise;
        }
        if (revoked) fs.writeFileSync(tokens, JSON.stringify({ sessionId, revoked: true }));
        return Response.json({
            streams: [{ url: `https://video.test/doctor-who-${episode}`, title: `Doctor.Who.S04E${episode}.1080p` }],
        });
    });
    const request = () =>
        realFetch(`${baseUrl}/auto-fetch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...entry, pathHash, sessionId, extraEpisodes: 1 }),
        });
    try {
        const primary = request();
        if (overlap) {
            await Promise.race([
                streamStarted.promise,
                primary.then(() => {
                    throw new Error("Expected a pending stream lookup");
                }),
            ]);
            try {
                const secondary = await request();
                expect(await secondary.json()).toMatchObject({ added: 0, status: "in_progress" });
                expect(queuedPlaylists).toHaveLength(0);
            } finally {
                releaseStream.resolve();
                await primary;
            }
        }
        const response = await primary;
        if (expected === null) {
            expect(response.status).toBe(503);
            expect(queuedPlaylists).toHaveLength(0);
        } else {
            expect(await response.json()).toMatchObject({ success: true, added: 1 });
            expect(queuedPlaylists[0]?.content).toContain(`https://video.test/doctor-who-${expected}`);
        }
    } finally {
        fs.writeFileSync(file, original);
        fs.rmSync(tokens);
    }
});

it.each([
    {
        libraryItemId: "mal:61469",
        imdbId: "tt2359704",
        catalog: ["tt2359704:6:9", "tt2359704:6:10", "tt2359704:06:11"],
        expected: 11,
    },
    {
        libraryItemId: "kitsu:123",
        imdbId: null,
        catalog: ["kitsu:123:9", "kitsu:123:10", "kitsu:123:1:11"],
        expected: 11,
    },
    {
        libraryItemId: "kitsu:123",
        imdbId: null,
        catalog: ["kitsu:123:9", "kitsu:123:10", "kitsu:123:1:11"],
        expected: 10,
        conflict: true,
    },
])("uses bound addon history for AutoFetch on $libraryItemId, then appends $expected", async ({
    libraryItemId,
    imdbId,
    catalog,
    expected,
    conflict,
}) => {
    const file = path.join(dir, ".stremio-mpv-config.json");
    const tokens = path.join(dir, ".stremio_tokens.json");
    const original = fs.readFileSync(file, "utf8");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const season = imdbId ? 6 : 1;
    const selected = {
        type: "series",
        libraryItemId,
        seriesId: libraryItemId,
        imdbId,
        season,
        episode: 9,
        videoId: catalog[0],
        name: "Anime fixture",
        mappingVerified: Boolean(imdbId),
    };
    const sessionId = "addon-playlist-session";
    playingPath = "https://video.test/anime-9";
    const pathHash = hash(playingPath);
    fs.writeFileSync(
        file,
        JSON.stringify({
            ...JSON.parse(original),
            stremioPlayback: {
                version: 1,
                status: "active",
                pid: 123,
                sessionId,
                entries: { [pathHash]: selected },
                catalogVideoIds: catalog,
                playlistHistoryMode: "unwatched",
                profileScope: hash("profile-a"),
                accountId: hash("key-a"),
                authGeneration: "generation-a",
            },
        }),
    );
    fs.writeFileSync(
        tokens,
        JSON.stringify({ sessionId, profileId: "profile-a", authKey: "key-a", generation: "generation-a" }),
    );
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/getUser")) return Response.json({ result: { _id: "profile-a" } });
        if (url.endsWith("/datastoreGet"))
            return Response.json({
                result: [
                    {
                        _id: libraryItemId,
                        type: "series",
                        state: {
                            watched: encodeWatched({
                                anchorVideoId: catalog[1],
                                anchorLength: 2,
                                watchedEpisodes: [false, true],
                            }),
                        },
                    },
                ],
            });
        if (url.endsWith("/addonCollectionGet"))
            return Response.json({
                result: {
                    addons: [
                        {
                            transportUrl: "https://installed.addon.test/manifest.json",
                            manifest: { types: ["series"], resources: ["meta"], idPrefixes: [libraryItemId] },
                        },
                    ],
                },
            });
        if (url.startsWith("https://installed.addon.test/")) {
            return Response.json({
                meta: {
                    id: conflict ? "kitsu:999" : libraryItemId,
                    type: "series",
                    videos: catalog.map((id, index) => ({ id, season, episode: index + 9 })).reverse(),
                },
            });
        }
        if (url.includes("/meta/")) return Response.json({});
        const id = url.split("/").at(-1)?.slice(0, -5) ?? "";
        requests.push(id);
        const episode = Number(id.split(":").at(-1));
        return Response.json({
            streams: [
                {
                    url: `https://video.test/anime-${episode}`,
                    title: `Anime.fixture.S0${season}E${episode}.1080p`,
                },
            ],
        });
    });
    try {
        const response = await realFetch(`${baseUrl}/auto-fetch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...selected, sessionId, pathHash, extraEpisodes: 1 }),
        });
        expect(await response.json()).toMatchObject({ success: true, added: 1 });
        expect(queuedPlaylists[0]?.content).toContain(`https://video.test/anime-${expected}`);
        expect(requests).toEqual([catalog[expected - 9]]);
        const state = JSON.parse(fs.readFileSync(file, "utf8")).stremioPlayback;
        expect(state.entries[hash(`https://video.test/anime-${expected}`)].videoId).toBe(catalog[expected - 9]);
    } finally {
        fs.writeFileSync(file, original);
        fs.rmSync(tokens);
    }
});

it("reads the same series separately for each profile before playback", async () => {
    const ids = ["tt0436992:4:9", "tt0436992:4:10", "tt0436992:4:11"];
    const storeReads: string[] = [];
    const watchedByKey = {
        "key-a": encodeWatched({ anchorVideoId: ids[1], anchorLength: 2, watchedEpisodes: [false, true, false] }),
        "key-b": encodeWatched({ anchorVideoId: ids[2], anchorLength: 3, watchedEpisodes: [false, false, true] }),
    };
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://v3-cinemeta.strem.io/"))
            return Response.json({ meta: { id: "tt0436992", type: "series", videos: ids.map((id) => ({ id })) } });
        const { authKey } = JSON.parse(String(init?.body));
        if (url.endsWith("/getUser"))
            return Response.json({ result: { _id: authKey === "key-a" ? "profile-a" : "profile-b" } });
        expect(url).toBe("https://api.strem.io/api/datastoreGet");
        storeReads.push(authKey);
        return Response.json({
            result: [
                {
                    _id: "tt0436992",
                    type: "series",
                    state: { watched: watchedByKey[authKey as keyof typeof watchedByKey] },
                },
            ],
        });
    });
    const target = { libraryItemId: "tt0436992", videoId: ids[0], catalogVideoIds: ids };
    for (const [profileId, authKey, expected] of [
        ["profile-a", "key-a", [ids[1]]],
        ["profile-b", "key-b", [ids[2]]],
        ["profile-a", "key-b", null],
    ]) {
        const response = await realFetch(`${baseUrl}/playlist/history`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ profile: { profileId, authKey }, target }),
        });
        expect(await response.json()).toEqual({ watchedVideoIds: expected });
    }
    expect(storeReads).toEqual(["key-a", "key-b"]);
});

it.each([
    false,
    true,
])("binds the Steel Ball Run append to playback across the RPC and bridge (switch=%s)", async (switchFile) => {
    const configFile = path.join(dir, ".stremio-mpv-config.json");
    const originalConfig = fs.readFileSync(configFile, "utf8");
    const configData = JSON.parse(originalConfig);
    playingPath = "https://video.test/sbr-11?token=fictional";
    providerVideoId = "tt2359704:6:12";
    switchDuringFetch = switchFile;
    const pathHash = createHash("sha256").update(playingPath).digest("hex");
    configData.stremioPlayback = {
        version: 1,
        sessionId: "session-sbr",
        status: "active",
        pid: 123,
        entries: {
            [pathHash]: {
                libraryItemId: "mal:61469",
                seriesId: "mal:61469",
                imdbId: "tt2359704",
                videoId: "tt2359704:06:11",
                name: "Creed",
                type: "series",
                season: 6,
                episode: 11,
            },
        },
    };
    fs.writeFileSync(configFile, JSON.stringify(configData));
    try {
        vi.resetModules();
        const { config } = await import("../src/core/config");
        config.autoFetch.enabled = true;
        config.syncDryRun = false;
        const { checkAndTriggerAutoFetch } = await import("../src/core/auto-fetch");
        const data = {
            series_title: "Steel Ball Run: JoJo's Bizarre Adventure",
            media_title: "Steel Ball Run S06E11",
            season: 6,
            episode: 11,
            episode_title: null,
            filename: "Steel.Ball.Run.S06E11.mkv",
            path: playingPath,
            mpvPid: 123,
            pause: false,
            percent_pos: 85,
            time_pos: 1000,
            duration: 1100,
            artist: "",
            cover_image: null,
            mal_id: 61469,
            stremioObservedIds: { mal_id: 61469 },
            total_episodes: null,
            adjusted_episode: null,
            playlistPos: 0,
            playlistCount: 1,
        };
        await checkAndTriggerAutoFetch(data);
        if (switchFile) {
            expect(queuedPlaylists).toHaveLength(0);
        } else {
            expect(queuedPlaylists).toHaveLength(1);
            expect(queuedPlaylists[0].content).toContain("Steel Ball Run: JoJo's Bizarre Adventure S06E12");
            expect(fs.readFileSync(configFile, "utf8")).toContain("tt2359704:6:12");
        }
    } finally {
        fs.writeFileSync(configFile, originalConfig);
    }
});
