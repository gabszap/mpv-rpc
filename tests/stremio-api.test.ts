import axios from "axios";
import { expect, it, vi } from "vitest";
import {
    getAuthenticatedStremioProfileId,
    getLibraryItem,
    getLibraryItemForCreation,
    putLibraryItem,
} from "../src/stremio-sync/api";

vi.mock("axios");
vi.mock("../src/core/config", () => ({ config: { debug: false } }));

it("reads the profile ID from the user object returned for the active token", async () => {
    vi.mocked(axios.post).mockResolvedValue({
        status: 200,
        data: { result: { _id: "child-profile", parent_id: "master-profile" } },
    });
    await expect(getAuthenticatedStremioProfileId("test-profile-token")).resolves.toBe("child-profile");
    expect(axios.post).toHaveBeenLastCalledWith(
        "https://api.strem.io/api/getUser",
        { type: "GetUser", authKey: "test-profile-token" },
        expect.anything(),
    );
});

it("selects only the requested item from a datastore response", async () => {
    vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { result: [{ _id: "tt999" }, { _id: "tt123" }] } });
    await expect(getLibraryItem("tt123", "test-key")).resolves.toEqual({ _id: "tt123" });
});

it("requires a successful acknowledgement before confirming a put", async () => {
    vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { result: { success: false } } });
    await expect(putLibraryItem({ _id: "tt123" }, "test-key")).rejects.toThrow("acknowledgement");
});

it("confirms absence for creation with an explicit empty list", async () => {
    vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { result: [] } });
    await expect(getLibraryItemForCreation("tt123", "test-key")).resolves.toBeNull();
});

it.each([
    null,
    {},
    { items: [] },
    [{ _id: "tt999" }],
])("rejects an ambiguous result for creation %j", async (result) => {
    vi.mocked(axios.post).mockResolvedValue({ status: 200, data: { result } });
    await expect(getLibraryItemForCreation("tt123", "test-key")).rejects.toThrow();
});
