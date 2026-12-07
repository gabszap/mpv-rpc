import { expect, it, vi } from "vitest";

it("reads the latest saved Stremio choices for each opening", async () => {
    const stored = new Map<string, unknown>([
        ["configVersion", 2],
        ["stremioSettings", { sync: true, resume: "ask", flushOnExit: false }],
        ["playlistHistoryMode", "unwatched"],
    ]);
    vi.stubGlobal("GM_getValue", (key: string, fallback: unknown) => stored.get(key) ?? fallback);
    try {
        const { readAutoFetchMode, readStremioPreferences } = await import(
            "../stremio-mpv-bridge/userscript/src/settings.js"
        );
        const first = readStremioPreferences();
        expect(readAutoFetchMode()).toBe("unwatched");

        stored.set("stremioSettings", { sync: false, libraryCreation: "off" });
        stored.set("autofetch", false);

        expect(first).toEqual({
            stremioSettings: { resume: "ask", libraryCreation: "off", flushOnExit: false },
            playlistHistoryMode: "unwatched",
        });
        expect(readAutoFetchMode()).toBe("off");
        expect(readStremioPreferences()).toEqual({
            stremioSettings: { resume: "never", libraryCreation: "off" },
            playlistHistoryMode: "sequential",
        });

        stored.set("autofetch", true);
        stored.set("playlistHistoryMode", "sequential");
        stored.set("stremioSettings", { resume: "inherit", libraryCreation: "inherit" });
        expect(readAutoFetchMode()).toBe("sequential");
        expect(readStremioPreferences()).toEqual({
            stremioSettings: { resume: "never", libraryCreation: "off" },
            playlistHistoryMode: "sequential",
        });
    } finally {
        vi.unstubAllGlobals();
    }
});
