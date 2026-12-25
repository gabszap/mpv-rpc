import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCurrentURL } from "../stremio-mpv-bridge/userscript/src/url-parser.js";

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => vi.stubGlobal("GM_getValue", () => false));

describe("Stremio Web playback identity", () => {
    it("keeps unrelated library cards and stale document titles out of the route identity", () => {
        vi.stubGlobal("window", { location: { hash: "#/detail/series/mal%3A61469/tt2359704%3A6%3A11" } });
        vi.stubGlobal("document", {
            title: "Creed - Stremio",
            querySelector: () => ({ title: "Creed", innerText: "Tantei wa Mou, Shindeiru.", content: "Creed" }),
            querySelectorAll: () => [],
        });

        expect(parseCurrentURL()).toMatchObject({
            libraryItemId: "mal:61469",
            videoId: "tt2359704:6:11",
            season: 6,
            episode: 11,
            name: null,
        });
    });

    it("never reuses the previous show on an unrelated or malformed route", () => {
        const location = { hash: "#/detail/series/tt2359704/tt2359704:6:11" };
        vi.stubGlobal("window", { location });
        vi.stubGlobal("document", { querySelector: () => null, querySelectorAll: () => [] });
        expect(parseCurrentURL()).toMatchObject({ episode: 11 });

        location.hash = "#/library?item=tt2359704:6:11";
        expect(parseCurrentURL()).toBeNull();
        location.hash = "#/detail/series/%ZZ";
        expect(parseCurrentURL()).toBeNull();
    });

    it("keeps specials playable when their route uses season zero", () => {
        vi.stubGlobal("window", { location: { hash: "#/detail/series/tt2359704/tt2359704:0:1" } });
        expect(parseCurrentURL()).toMatchObject({ videoId: "tt2359704:0:1", season: 0, episode: 1 });
    });
});
