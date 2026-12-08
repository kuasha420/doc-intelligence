# Live Platform Walkthrough (`docs/walkthrough.mp4`)

This walkthrough demonstrates the complete **DocIntel** operator workflow recorded at `1280x720` (`H.264`) against the live 5-container Docker Compose stack (`http://localhost:3000`).

---

## Chapter Timestamps

| Timestamp | Stage | Route | Demonstrated Capabilities |
|---|---|---|---|
| `00:00` | **1. Operator Sign-In** | `/login` | 1-click **Sign in as Demo Operator** (`demo@docintel.local`) JWT authentication |
| `00:02` | **2. Mission Control Dashboard** | `/` | Live KPIs (Total Documents, Needs Review, Extracted Records) and Extraction Model Routing Telemetry |
| `00:04` | **3. Batch Upload & Live SSE** | `/upload` | Multi-file upload (`clean_invoice_01.pdf` + `ledger_01.xlsx`) with live SSE progress streaming, followed by graceful magic-byte rejection of `corrupt_spoofed.pdf` |
| `00:21` | **4. Split-Pane Inspector & Review** | `/documents/[id]` | Side-by-side document preview + structured fields, `gemini-decision-1` triage card, inline Manual Correction + Re-validation, and Record Approval |
| `00:29` | **5. Cross-Verification Workbench** | `/reconciliation` | `PDF_VS_EXCEL` reconciliation run, discrepancy matrix (`EXACT_MATCH`, `AMOUNT_MISMATCH`, `MISSING_IN_TARGET`), and one-click **Resolve Finding** |
| `00:34` | **6. Hybrid RRF Search Explorer** | `/search` | Combined keyword (`tsvector` / `pg_trgm`) + semantic (`vector(768)` HNSW) search (`INV-2026`) with RRF score pills |
| `00:37` | **7. Jobs & Reprocessing Console** | `/jobs` | BullMQ job history, stage/duration telemetry, and **Reprocess Full** / `failed_only` controls |
| `00:40` | **8. Evaluation & System Telemetry** | `/evaluation` | Live infrastructure health (`postgres`, `redis`, `doc-engine`) and active model / fallback chains |

---

## Reproduction

```bash
# Start the 5-container stack
docker compose up -d --build

# Record & transcode walkthrough
cd e2e && node record_walkthrough.ts
```
