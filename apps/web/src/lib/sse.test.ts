import { describe, expect, it } from "vitest";
import { buildDocumentEventsUrl, parseProgressEvent } from "./sse";

describe("SSE helpers", () => {
  it("builds authenticated SSE event URL", () => {
    const url = buildDocumentEventsUrl("doc-123", "tok+abc");
    expect(url).toBe(
      "http://localhost:4000/api/v1/documents/doc-123/events?token=tok%2Babc",
    );
  });

  it("builds unauthenticated SSE event URL when token is null", () => {
    const url = buildDocumentEventsUrl("doc-123", null);
    expect(url).toBe("http://localhost:4000/api/v1/documents/doc-123/events");
  });

  it("parses valid SSE progress payload", () => {
    const parsed = parseProgressEvent(
      JSON.stringify({
        document_id: "doc-1",
        job_id: "job-1",
        status: "processing",
        stage: "extracting",
        progress_pct: 65,
        pages_processed: 2,
        page_count: 3,
        message: "Extracting records",
        extraction_model: "gemini-4-neon",
        escalated: true,
      }),
    );

    expect(parsed).not.toBeNull();
    expect(parsed?.progress_pct).toBe(65);
    expect(parsed?.pages_processed).toBe(2);
    expect(parsed?.page_count).toBe(3);
    expect(parsed?.extraction_model).toBe("gemini-4-neon");
    expect(parsed?.escalated).toBe(true);
  });

  it("returns null for malformed or missing document_id payloads", () => {
    expect(parseProgressEvent("not-json")).toBeNull();
    expect(parseProgressEvent(JSON.stringify({ status: "queued" }))).toBeNull();
  });
});
