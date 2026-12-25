import * as fs from "node:fs";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const nativeOs = require("node:os");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-playlist-isolation-"));
let server: Server;
let spawnMock: ReturnType<typeof vi.spyOn>;
const originalConfigDir = process.env.STREMIO_MPV_CONFIG_DIR;

beforeAll(async () => {
    process.env.STREMIO_MPV_CONFIG_DIR = tempDir;
    vi.stubEnv("MPV_PATH", "mpv");
    spawnMock = vi.spyOn(childProcess, "spawn").mockReturnValue({ pid: 123, once: vi.fn(), unref: vi.fn() });
    vi.spyOn(nativeOs, "tmpdir").mockReturnValue(tempDir);
    const imported = await import("../stremio-mpv-bridge/server.js");
    const { app } = imported.default ?? imported;
    server = await new Promise((resolve) => {
        const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
});

afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalConfigDir === undefined) delete process.env.STREMIO_MPV_CONFIG_DIR;
    else process.env.STREMIO_MPV_CONFIG_DIR = originalConfigDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
});

it("opens only the supplied streams despite MPV directory-autoload settings", async () => {
    fs.writeFileSync(path.join(tempDir, "old-mpv.ts"), "TypeScript source, not video");
    fs.writeFileSync(path.join(tempDir, "parser-test-new.ts"), "TypeScript source, not video");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    const response = await fetch(`http://127.0.0.1:${address.port}/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            args: ["--autocreate-playlist=filter", "--osd-playlist-entry=filename"],
            playlist: [
                { url: "https://example.test/episode.mkv", title: "Doctor Who" },
                { url: "https://example.test/legitimate-transport-stream.ts", title: "Next episode" },
            ],
        }),
    });
    expect(response.status).toBe(200);
    const [executable, args] = spawnMock.mock.calls[0] as [string, string[]];
    expect(executable).toBe(process.platform === "win32" ? "mpv.exe" : "mpv");
    const playlistPath = args.at(-1) as string;
    expect(args.filter((arg) => arg.startsWith("--autocreate-playlist=")).at(-1)).toBe("--autocreate-playlist=no");
    expect(args.filter((arg) => arg.startsWith("--osd-playlist-entry=")).at(-1)).toBe("--osd-playlist-entry=title");
    const playlist = fs.readFileSync(playlistPath, "utf8");
    expect(playlist).toContain("https://example.test/episode.mkv");
    expect(playlist).toContain("https://example.test/legitimate-transport-stream.ts");
    expect(playlist).not.toContain("old-mpv.ts");
    expect(playlist).not.toContain("parser-test-new.ts");
});

it("keeps each initial episode bound to the MPV process when settings are saved", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    const base = `http://127.0.0.1:${address.port}`;
    const post = (route: string, body: unknown) =>
        fetch(base + route, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    const response = await post("/play", {
        playlist: [
            { url: "https://example.test/11?signature=private", streamId: "tt2359704", season: 6, episode: 11 },
            { url: "https://example.test/12?signature=private", streamId: "tt2359704", season: 6, episode: 12 },
        ],
        stremioContext: {
            seriesId: "mal:61469",
            libraryItemId: "mal:61469",
            imdbId: "tt2359704",
            videoId: "tt2359704:6:11",
            season: 6,
            episode: 11,
            type: "series",
            catalogVideoIds: ["tt9999:6:11"],
        },
        stremioSettings: {
            sync: true,
            resume: "ask",
            libraryCreation: "continue-watching",
            flushOnExit: false,
            history: "ignored",
        },
    });
    expect(response.status).toBe(200);
    expect((await post("/config", { iconMode: "compact", stremioMeta: null })).status).toBe(200);

    const raw = fs.readFileSync(path.join(tempDir, ".stremio-mpv-config.json"), "utf8");
    expect(raw).not.toContain("signature=private");
    const { stremioPlayback } = JSON.parse(raw);
    expect(stremioPlayback).toMatchObject({ version: 1, status: "active", pid: 123, catalogVideoIds: null });
    expect(stremioPlayback.stremioSettings).toEqual({
        resume: "ask",
        libraryCreation: "continue-watching",
    });
    expect(stremioPlayback.entries[stremioPlayback.selectedPathHash]).toMatchObject({ videoId: "tt2359704:6:11" });
    expect(Object.values(stremioPlayback.entries)).toMatchObject([
        { videoId: "tt2359704:6:11", libraryItemId: "mal:61469" },
        { videoId: "tt2359704:6:12", libraryItemId: "mal:61469" },
    ]);
});

it("revokes only the matching playback's profile and ignores credentials sent by settings", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    const post = (route: string, body: unknown) =>
        fetch(`http://127.0.0.1:${address.port}${route}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    const playlist = [{ url: "https://example.test/episode", streamId: "tt123", season: 1, episode: 1 }];
    const monitorId = "3b76e172-9ba7-4c29-821b-7013fd833d10";
    const stremioContext = {
        libraryItemId: "tt123",
        seriesId: "tt123",
        imdbId: "tt123",
        videoId: "tt123:1:1",
        type: "series",
        season: 1,
        episode: 1,
    };
    const first = await (
        await post("/play", {
            playlist,
            stremioContext,
            stremioAuth: "test-profile-a-token",
            stremioProfileId: "profile-a",
            stremioProfileMonitor: monitorId,
        })
    ).json();
    const second = await (
        await post("/play", {
            playlist,
            stremioContext,
            stremioAuth: "test-profile-b-token",
            stremioProfileId: "profile-b",
            stremioProfileMonitor: monitorId,
        })
    ).json();
    expect(second.profileBound).toBe(true);
    expect((await post("/config", { stremioAuth: "stale-settings-token" })).status).toBe(200);
    const tokenPath = path.join(tempDir, ".stremio_tokens.json");
    const tokens = () => JSON.parse(fs.readFileSync(tokenPath, "utf8"));
    expect(
        (await post("/playback/revoke-auth", { sessionId: first.sessionId, monitorId, fingerprint: null })).status,
    ).toBe(200);
    expect(tokens()).toMatchObject({
        authKey: "test-profile-b-token",
        profileId: "profile-b",
        sessionId: second.sessionId,
    });
    expect(await (await post("/playback/profile", { monitorId, fingerprint: null })).json()).toEqual({
        sessionId: second.sessionId,
    });
    expect(
        (await post("/playback/revoke-auth", { sessionId: second.sessionId, monitorId, fingerprint: null })).status,
    ).toBe(200);
    expect(tokens()).toMatchObject({ revoked: true, sessionId: second.sessionId });
    expect(tokens()).not.toHaveProperty("authKey");
    const configText = fs.readFileSync(path.join(tempDir, ".stremio-mpv-config.json"), "utf8");
    expect(configText).not.toContain("test-profile-b-token");
    expect(JSON.parse(configText).stremioPlayback.status).toBe("active");
});

it("reports versions and the selected item's provenance without exposing session credentials", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    const base = `http://127.0.0.1:${address.port}`;
    const payload = {
        playlist: [{ url: "https://example.test/episode?signature=private-stream", streamId: "tt123" }],
        playbackProtocol: 1,
        userscriptVersion: "1.13.0",
        stremioAuth: "private-auth-key",
        stremioProfileId: "private-profile-id",
        stremioContext: {
            libraryItemId: "tt123",
            seriesId: "tt123",
            imdbId: "tt123",
            videoId: "tt123:1:1",
            type: "series",
            name: "Example",
            nameSource: "metadata-by-id",
            metadataOrigin: "cinemeta",
            season: 1,
            episode: 1,
        },
    };
    const open = (body: typeof payload) =>
        fetch(`${base}/play`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    const starts = spawnMock.mock.calls.length;
    expect((await open({ ...payload, playbackProtocol: 999 })).status).toBe(409);
    expect(spawnMock.mock.calls.length).toBe(starts);
    const launch = await (await open(payload)).json();
    const diagnostics = await fetch(`${base}/diagnostics`, { headers: { Origin: "https://web.stremio.com" } });
    expect(diagnostics.headers.get("access-control-allow-origin")).toBeNull();
    const raw = await diagnostics.text();
    expect(JSON.parse(raw)).toMatchObject({
        bridgeVersion: expect.stringMatching(/^\d+\.\d+\.\d+/),
        playbackProtocol: 1,
        playback: {
            diagnosticId: launch.diagnosticId,
            userscriptVersion: "1.13.0",
            status: "active",
            authorization: "bound",
            libraryItemId: "tt123",
            videoId: "tt123:1:1",
            nameSource: "metadata-by-id",
            metadataOrigin: "cinemeta",
        },
    });
    expect(launch.diagnosticId).toMatch(/^[a-f0-9-]{36}$/);
    expect(raw).not.toContain(launch.sessionId);
    expect(raw).not.toMatch(/private-auth-key|private-profile-id|private-stream|Example/);
});
