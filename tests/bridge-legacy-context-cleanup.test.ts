import * as fs from "node:fs";
import type { Server } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-legacy-cleanup-"));
const configFile = path.join(dir, ".stremio-mpv-config.json");
const tokenFile = path.join(dir, ".stremio_tokens.json");
const fetchLocal = globalThis.fetch;
let server: Server;
let baseUrl: string;

beforeAll(async () => {
    vi.stubEnv("STREMIO_MPV_CONFIG_DIR", dir);
    vi.stubEnv(
        "MPV_IPC_PATH",
        process.platform === "win32" ? `\\\\.\\pipe\\mpv-legacy-cleanup-${process.pid}` : path.join(dir, "mpv.sock"),
    );
    const imported = await import("../stremio-mpv-bridge/server.js");
    const { app } = imported.default ?? imported;
    server = await new Promise((resolve) => {
        const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing bridge test address");
    baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
    fs.rmSync(configFile, { force: true });
    fs.rmSync(tokenFile, { force: true });
});

afterEach(() => vi.unstubAllGlobals());

afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
});

function post(route: string, body: unknown) {
    return fetchLocal(`${baseUrl}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

const clear = () => post("/playback/clear-legacy-context", { clearLegacyContext: true });

it("removes only the two legacy playback fields, preserving the original settings schema and active session", async () => {
    const kept = {
        configVersion: 1,
        compactMode: true,
        providerConfig: { futureSetting: "keep this" },
        providers: [{ id: "addon", url: "https://addon.test/private-config", enabled: true }],
        stremioPlayback: {
            version: 1,
            status: "active",
            sessionId: "current-session",
            entries: { a: { name: "JoJo" } },
        },
    };
    const tokens = '{ "authKey": "fixture-token" }\n';
    fs.writeFileSync(
        configFile,
        JSON.stringify({
            ...kept,
            stremioMeta: { name: "Creed" },
            autoFetchedPlaybackContexts: { old: { name: "Creed" } },
        }),
    );
    fs.writeFileSync(tokenFile, tokens);

    const response = await clear();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cleared: ["stremioMeta", "autoFetchedPlaybackContexts"] });
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual(kept);
    expect(fs.readFileSync(tokenFile, "utf8")).toBe(tokens);
});

it("leaves a missing or already clean config alone", async () => {
    const empty = await clear();
    expect(await empty.json()).toEqual({ cleared: [] });
    expect(fs.existsSync(configFile)).toBe(false);

    const original = '{ "extraEpisodes": 9 }\n';
    fs.writeFileSync(configFile, original);
    const clean = await clear();
    expect(await clean.json()).toEqual({ cleared: [] });
    expect(fs.readFileSync(configFile, "utf8")).toBe(original);
});

it("requires an explicit request and preserves unreadable config bytes", async () => {
    const original = '{ "stremioMeta": {"name": "Creed"} ';
    fs.writeFileSync(configFile, original);

    expect((await post("/playback/clear-legacy-context", {})).status).toBe(400);
    const response = await clear();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Could not clear legacy playback data" });
    expect(fs.readFileSync(configFile, "utf8")).toBe(original);
});

it("refuses a legacy request delivered after cleanup with a revision from before it", async () => {
    const health = await fetchLocal(`${baseUrl}/health`).then((response) => response.json());
    expect(health.legacyContextRevision).toEqual(expect.any(String));
    await clear();

    const response = await post("/auto-fetch", {
        imdbId: "tt123",
        name: "Creed",
        season: 1,
        episode: 1,
        type: "series",
        legacyContextRevision: health.legacyContextRevision,
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "Legacy playback data cleared; reopen the episode" });
    expect(fs.existsSync(configFile)).toBe(false);
});

it("invalidates a legacy AutoFetch request that was already resolving the stale context", async () => {
    const kept = {
        configVersion: 2,
        providers: [{ id: "fixture", name: "Fixture", enabled: true, url: "https://addon.test" }],
    };
    fs.writeFileSync(configFile, JSON.stringify({ ...kept, stremioMeta: { name: "Creed" } }));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/meta/")) {
            return Response.json({ meta: { videos: [{ id: "tt123:1:2" }] } });
        }
        started.resolve();
        await release.promise;
        return Response.json({ streams: [{ url: "https://video.test/S01E02.mkv", title: "Example S01E02 1080p" }] });
    });

    const pending = post("/auto-fetch", {
        imdbId: "tt123",
        name: "Creed",
        season: 1,
        episode: 1,
        type: "series",
        extraEpisodes: 1,
    });
    let cleared: Response;
    try {
        await Promise.race([
            started.promise,
            pending.then(() => {
                throw new Error("Expected a pending stream lookup");
            }),
        ]);
        cleared = await clear();
    } finally {
        release.resolve();
    }
    const response = await pending;
    expect(cleared.status).toBe(200);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "Legacy playback data cleared; reopen the episode" });
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual(kept);
});
