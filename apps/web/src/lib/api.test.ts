import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "./api";
import { clearAuthStorage, setToken } from "./auth";

describe("API client", () => {
  beforeEach(() => {
    clearAuthStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("attaches Bearer token on authenticated requests", async () => {
    setToken("test-jwt-token");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ documents: { total: 4, by_status: {} } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.getMetricsOverview();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://localhost:4000/api/v1/metrics/overview");
    expect((init.headers as Headers).get("Authorization")).toBe(
      "Bearer test-jwt-token",
    );
  });

  it("serializes search query and facet parameters", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ mode: "hybrid", total: 0, limit: 20, offset: 0, items: [] }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.searchRecords({
      q: "Acme",
      mode: "semantic",
      currency: "USD",
      needs_review: true,
      min_total: 100,
    });

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("/api/v1/search?");
    expect(url).toContain("q=Acme");
    expect(url).toContain("mode=semantic");
    expect(url).toContain("currency=USD");
    expect(url).toContain("needs_review=true");
    expect(url).toContain("min_total=100");
  });

  it("computes pagination offset from page parameter in getDocumentPages", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ document_id: "d1", total: 25, limit: 10, offset: 20, items: [] }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await api.getDocumentPages("d1", { page: 3, limit: 10 });

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("http://localhost:4000/api/v1/documents/d1/pages?limit=10&offset=20");
  });

  it("throws ApiError with server message on non-OK response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "Invalid credentials" }), {
        status: 401,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.login("a@b.com", "wrong")).rejects.toBeInstanceOf(ApiError);
  });
});
