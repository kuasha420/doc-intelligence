# Automated Test Results

All four test tiers (`services/doc-engine`, `apps/api`, `apps/web`, and `e2e`) were executed directly against the repository and live 5-container Docker Compose stack.

---

## Summary Matrix

| Component | Runner | Command | Observed Result | Duration |
|---|---|---|---|---|
| **Python Doc-Engine** (`services/doc-engine`) | `pytest` | `cd services/doc-engine && uv run pytest -q` | **38 passed** (0 failed) | `4.47 s` |
| **NestJS API** (`apps/api`) | `jest` | `cd apps/api && npm test` | **9 suites, 34 passed** (0 failed) | `4.581 s` |
| **Next.js Web** (`apps/web`) | `vitest` + `tsc` + `next build` | `cd apps/web && npm test && npx tsc --noEmit && npm run build` | **5 files, 13 passed**, typecheck & production build clean (`9/9` routes) | `1.20 s` (tests) |
| **Live Stack E2E** (`e2e`) | `playwright` | `cd e2e && npx playwright test` | **1 passed** (full 6-stage operator workflow) | `10.8 s` |

---

## Suite Details

### 1. Python Document Engine (`services/doc-engine`)
- **Command**: `cd services/doc-engine && uv run pytest -q`
- **Result**: `38 passed, 1 warning in 4.47s`
- **Coverage**: Streaming PDF ingestion, invoice boundary segmentation, OpenCV preprocessing, OCR pipeline, `gemini-decision-1` / Ollama / local-calibrated triage, Gemini 4 / heuristic extraction, anti-hallucination grounding verification, arithmetic validation, and `PDF ↔ PDF` / `PDF ↔ Excel` reconciliation.

### 2. NestJS API (`apps/api`)
- **Command**: `cd apps/api && npm test`
- **Suites Passed (`9/9`, `34/34` tests)**:
  - `src/common/utils/magic-bytes.spec.ts`
  - `src/search/search.service.spec.ts`
  - `src/doc-engine/doc-engine.service.spec.ts`
  - `src/metrics/metrics.service.spec.ts`
  - `src/corrections/corrections.service.spec.ts`
  - `src/auth/auth.service.spec.ts`
  - `src/queue/doc-processing.processor.spec.ts`
  - `src/documents/documents.service.spec.ts`
  - `test/app.e2e-spec.ts`

### 3. Next.js Web (`apps/web`)
- **Command**: `cd apps/web && npm test && npx tsc --noEmit`
- **Test Files Passed (`5/5`, `13/13` tests)**:
  - `src/lib/api.test.ts` (4 tests)
  - `src/lib/sse.test.ts` (4 tests)
  - `src/lib/auth.test.ts` (2 tests)
  - `src/components/StatusBadge.test.tsx` (2 tests)
  - `src/components/LoginPanel.test.tsx` (1 test)
- **TypeScript**: `npx tsc --noEmit` exited with code `0`.

### 4. Playwright E2E (`e2e`)
- **Command**: `cd e2e && npx playwright test`
- **Target**: Live 5-container Docker Compose stack (`http://localhost:3000`, `http://localhost:4000`, `http://localhost:8000`, PostgreSQL 16, Redis 7).
- **Result**: `1 passed (10.8s)` covering:
  1. 1-click Demo Operator sign-in & Mission Control KPIs + Model Routing Telemetry
  2. Batch upload (`clean_invoice_01.pdf` + `ledger_01.xlsx`) with live SSE status updates + graceful rejection of `corrupt_spoofed.pdf`
  3. `/documents/[id]` Split-Pane Inspector, `gemini-decision-1` triage card, inline Manual Correction + Re-validation, and Record Approval
  4. `/reconciliation` `PDF_VS_EXCEL` run & Resolve Finding
  5. `/search` Hybrid RRF search (`INV-2026`)
  6. `/jobs` Jobs & Reprocessing Console verification
