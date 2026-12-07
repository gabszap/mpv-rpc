import { expect, it, vi } from "vitest";

it("reads the latest saved Stremio choices for each opening", async () => {
    const stored = new Map<string, unknown>([
        ["configVersion", 2],
        ["stremioSettings", { sync: true, resume: "ask", flushOnExit: false }],
        ["playlistHistoryMode", "unwatched"],
    ]);
    vi.stubGlobal("GM_getValue", (key: string, fallback: unknown) => stored.get(key) ?? fallback);
    try {
        const { readStremioPreferences } = await import("../stremio-mpv-bridge/userscript/src/settings.js");
        const first = readStremioPreferences();

        stored.set("stremioSettings", { sync: false, libraryCreation: "off" });
        stored.set("playlistHistoryMode", "sequential");

        expect(first).toEqual({
            stremioSettings: { sync: true, resume: "ask", flushOnExit: false },
            playlistHistoryMode: "unwatched",
        });
        expect(readStremioPreferences()).toEqual({
            stremioSettings: { sync: false, libraryCreation: "off" },
            playlistHistoryMode: "sequential",
        });
    } finally {
        vi.unstubAllGlobals();
    }
});
