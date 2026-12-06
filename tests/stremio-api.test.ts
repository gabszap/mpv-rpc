import axios from "axios";
import { expect, it, vi } from "vitest";
import { getLibraryItem, putLibraryItem } from "../src/stremio-sync/api";

vi.mock("axios");
vi.mock("../src/core/config", () => ({ config: { debug: false } }));

it("selects only the requested item from a datastore response", async () => {
    vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { result: [{ _id: "tt999" }, { _id: "tt123" }] } });
    await expect(getLibraryItem("tt123", "test-key")).resolves.toEqual({ _id: "tt123" });
});

it("requires a successful acknowledgement before confirming a put", async () => {
    vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { result: { success: false } } });
    await expect(putLibraryItem({ _id: "tt123" }, "test-key")).rejects.toThrow("acknowledgement");
});
