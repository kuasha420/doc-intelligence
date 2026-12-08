# DocIntel — Automated Document Intelligence & Cross-Verification Platform

**DocIntel** is an end-to-end, production-grade automated document intelligence platform for ingesting heterogeneous financial documents (digital PDFs, scanned/degraded images, multi-page TIFFs, `.xlsx`/`.xls`/`.csv` spreadsheets, and 1,000-page invoice bundles), extracting structured invoice records with strict anti-hallucination grounding, validating arithmetic and completeness, cross-verifying `PDF ↔ PDF` and `PDF ↔ Excel/CSV` pairs, and serving hybrid keyword + semantic search with real-time progress streaming.

---

## Executive Overview

### Assignment Capabilities Covered

1. **Multi-Format Ingestion & Security Gatekeeping**: Accepts PDF, PNG, JPG/JPEG, TIFF, XLSX, XLS, and CSV uploads via multipart batch API (`POST /api/documents/upload`) with magic-byte verification, SHA-256 deduplication, ZIP/XML bomb guards, and pixel-bomb (`Image.MAX_IMAGE_PIXELS`) protection.
2. **Adaptive OCR & Streaming 1,000-Page PDF Pipeline**: Streams PDFs page-by-page via PyMuPDF (`fitz`) with bounded memory, applies OpenCV preprocessing (deskew, CLAHE contrast enhancement, adaptive thresholding, denoise) for degraded scans, runs RapidOCR / Tesseract 5.5, and segments multi-invoice bundles automatically (`333/333` invoices in `76.823s` at `13.02 pages/s`).
3. **Structured AI Extraction with Anti-Hallucination Grounding**: Extracts normalized `ExtractedInvoice` records (`invoice_number`, `invoice_date`, `supplier_name`, `customer_name`, `currency`, `subtotal`, `tax`, `total`, `line_items`) with verbatim source-text grounding verification (`0.0%` hallucination rate on null-field checks).
4. **Deterministic Validation & Inline Human-in-the-Loop Review**: Evaluates subtotal/tax/total arithmetic, line-item sums, required fields, and date/currency formats; supports inline `ManualCorrection` audit trails, automatic re-validation, and record approval.
5. **Cross-Verification Workbench (`PDF ↔ PDF` & `PDF ↔ Excel/CSV`)**: Reconciles source and target records across `EXACT_MATCH`, `AMOUNT_MISMATCH`, `TAX_MISMATCH`, `DATE_MISMATCH`, `MISSING_IN_TARGET`, and `MISSING_IN_SOURCE` with `gemini-decision-1` dispute adjudication and one-click finding resolution (`1.000` P/R/F1).
6. **Hybrid RRF Search (`k=60`)**: Combines PostgreSQL `tsvector` + `pg_trgm` full-text/fuzzy search with `pgvector` `vector(768)` HNSW cosine similarity (`gemini-embedding-2` / `fastembed`) via Reciprocal Rank Fusion.
7. **Async Job Orchestration & Live SSE Telemetry**: BullMQ + Redis 7 job queue with live Server-Sent Events (`/api/documents/events`), retry/dead-letter handling, and page-level `failed_only` or `full` reprocessing.

### Deliverables Map

| # | Deliverable | Location |
|---|---|---|
| 1 | Source Code (Web, API, Doc-Engine, Infra) | `apps/web/`, `apps/api/`, `services/doc-engine/`, `infra/` |
| 2 | One-Command Docker Compose Stack | `docker-compose.yml`, `.env.example` |
| 3 | System Architecture & Pipeline Diagrams | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| 4 | Database Schema & Index Design | [docs/DATABASE_SCHEMA.md](docs/DATABASE_SCHEMA.md) |
| 5 | API Contracts & OpenAPI/Swagger | [docs/API_CONTRACTS.md](docs/API_CONTRACTS.md) |
| 6 | Quantitative Evaluation Report (Gemini 4 vs Local) | [docs/EVALUATION_REPORT.md](docs/EVALUATION_REPORT.md) |
| 7 | Automated Test Results | [docs/TEST_RESULTS.md](docs/TEST_RESULTS.md) |
| 8 | Recorded Live Walkthrough Video & Guide | [docs/walkthrough.mp4](docs/walkthrough.mp4), [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md) |
| 9 | AI Prompts & Engineering Disclosure | [docs/AI_PROMPTS_AND_DISCLOSURE.md](docs/AI_PROMPTS_AND_DISCLOSURE.md) |

---

## Architecture & Design Decisions

### Polyglot Spec-Mirror Stack

| Layer | Technology | Responsibility |
|---|---|---|
| **Frontend (`apps/web`)** | Next.js `16.5.1`, React `19.3.1`, Tailwind CSS `4`, TypeScript `5.7.2` | Mission Control dashboard, batch upload + SSE progress, split-pane document inspector, cross-verification workbench, hybrid search, jobs console, system telemetry |
| **API & Queue (`apps/api`)** | NestJS `11`, BullMQ `5.34`, Redis `7`, `pg` (parameterized SQL) | JWT + API-key auth, Helmet, Throttler, magic-byte validation, BullMQ worker dispatch, SSE event fanout, Swagger `/api/docs` |
| **Document Engine (`services/doc-engine`)** | Python `3.12`, FastAPI `>=0.115`, PyMuPDF, RapidOCR / Tesseract `5.5`, OpenCV, `openpyxl` / `xlrd` | Streaming PDF & spreadsheet parsing, OCR & image preprocessing, `gemini-decision-1` triage, Gemini 4 / Ollama / heuristic extraction, validation, reconciliation, embeddings |
| **Database (`postgres`)** | PostgreSQL `16` + `pgvector` + `pg_trgm` + `uuid-ossp` | 9 normalized tables, GIN (`tsvector`, `pg_trgm`), HNSW (`vector(768)` cosine), composite B-tree indexes |

### Dec 2026 Frontier Model Stack & Local Fallback Cascades

- **Zero-Output-Token Triage (`gemini-decision-1`)**: Uses the Google GenAI `v1beta` Decisions API (`output_tokens_max = 0`) for `page_triage`, `extraction_audit`, and `reconciliation_adjudicate` (`514.68 ms` mean latency). Falls back through `Ollama gemma3:4b` (JSON-schema constrained) to `local-calibrated`.
- **Tiered Extraction Routing (`gemini-4-hydrogen` → `gemini-4-neon`)**: Clean digital PDFs and spreadsheets route to `gemini-4-hydrogen` (`34/38` docs in benchmark); visually degraded scans, complex layouts, or transient `429`/`503` failures automatically escalate to `gemini-4-neon` (`4/38` docs). Offline fallback cascades through `Ollama qwen2.5vl:7b` to deterministic `heuristic` extraction.
- **Semantic Embeddings (`gemini-embedding-2`)**: Generates `768`-dimensional embeddings (`639.06 ms` verified) with automatic fallback to local `fastembed` (`BAAI/bge-base-en-v1.5`, `768d`).

### 1,000-Page Streaming PDF & Page-Level Reprocessing

- PDFs are streamed page-by-page using PyMuPDF without loading rendered bitmaps for all pages into memory simultaneously (`1,720.23 MB` peak RSS for 1,000 pages, `76.823s`, `13.02 pages/s`).
- Consecutive pages are segmented into individual invoice records (`333/333` segmented) using deterministic boundary heuristics and `boundary_detection_v1`.
- Reprocessing supports both `full` and `failed_only` modes so transient OCR/LLM errors can be retried at the page level without re-running healthy pages.

### Security Posture

- **Authentication & Rate Limiting**: JWT Bearer tokens (`bcryptjs` password hashing) and SHA-256 hashed API keys (`x-api-key`), protected by `@nestjs/throttler` and `helmet` security headers.
- **Ingestion Guards**: Magic-byte signature inspection (rejecting spoofed extensions like `corrupt_spoofed.pdf`), file size limits, ZIP/XML decompression ratio guards for `.xlsx`, and `PIL.Image.MAX_IMAGE_PIXELS` bounds.
- **Data & Runtime Hygiene**: Strictly parameterized SQL queries (`$1, $2, ...`), non-root container execution, and zero secrets in version control.

---

## Quick Start (One-Command Docker Compose)

```bash
cp .env.example .env
# Optional: set GEMINI_API_KEY in .env for Gemini 4 / Decision-1 / Embedding-2
docker compose up -d --build
```

### Service Endpoints & Demo Credentials

- **Web UI**: `http://localhost:3000`
- **Swagger / OpenAPI**: `http://localhost:4000/api/docs`
- **Doc Engine Health**: `http://localhost:8000/health`
- **Demo Operator Login**: `demo@docintel.local` / `DemoPass123!` (or click **Sign in as Demo Operator** on `/login`)

---

## Test & Benchmark Reproduction

```bash
# 1. Python Document Engine unit & integration tests (38 passed)
cd services/doc-engine && uv run pytest -q

# 2. NestJS API unit & e2e tests (9 suites, 34 passed)
pnpm --filter api test

# 3. Next.js Web unit tests & typecheck (5 files, 13 passed)
pnpm --filter web test && pnpm --filter web exec tsc --noEmit

# 4. Playwright E2E against live 5-container Docker stack
cd e2e && npx playwright test

# 5. Quantitative benchmark evaluation (Local / Gemini)
uv run --project services/doc-engine python benchmarks/run_eval.py --mode local --out benchmarks/results/eval_local.json
uv run --project services/doc-engine python benchmarks/run_eval.py --mode gemini --out benchmarks/results/eval_gemini.json
```

---

## License

Licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) for the full license text and [NOTICE](NOTICE) for attribution notices.
