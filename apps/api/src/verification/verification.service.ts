import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import {
  ResolveFindingDto,
  RunReconciliationDto,
} from './dto/verification.dto';

interface RecordForReconcile {
  id: string;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_normalized: string | null;
  currency: string | null;
  total: string | number | null;
}

@Injectable()
export class VerificationService {
  constructor(
    private readonly db: DatabaseService,
    private readonly docEngine: DocEngineService,
  ) {}

  async runReconciliation(dto: RunReconciliationDto, userId?: string) {
    const [sourceRes, targetRes] = await Promise.all([
      this.db.query<RecordForReconcile>(
        `SELECT id, invoice_number, invoice_date::text, supplier_normalized, currency, total
         FROM extracted_records
         WHERE document_id = ANY($1::uuid[])`,
        [dto.source_document_ids],
      ),
      this.db.query<RecordForReconcile>(
        `SELECT id, invoice_number, invoice_date::text, supplier_normalized, currency, total
         FROM extracted_records
         WHERE document_id = ANY($1::uuid[])`,
        [dto.target_document_ids],
      ),
    ]);

    const engineResult = await this.docEngine.reconcile({
      mode: dto.mode,
      source_records: sourceRes.rows.map((r) => ({
        id: r.id,
        invoice_number: r.invoice_number,
        invoice_date: r.invoice_date,
        supplier_normalized: r.supplier_normalized,
        currency: r.currency,
        total: r.total != null ? Number(r.total) : null,
      })),
      target_records: targetRes.rows.map((r) => ({
        id: r.id,
        invoice_number: r.invoice_number,
        invoice_date: r.invoice_date,
        supplier_normalized: r.supplier_normalized,
        currency: r.currency,
        total: r.total != null ? Number(r.total) : null,
      })),
      tolerances: {
        amount_abs: dto.tolerances?.amount_abs ?? 0.01,
        date_days: dto.tolerances?.date_days ?? 7,
      },
    });

    return this.db.withTransaction(async (client) => {
      const runRes = await client.query(
        `INSERT INTO reconciliation_runs (
           mode, source_document_ids, target_document_ids,
           total_checked, matched_count, mismatch_count,
           missing_in_target_count, missing_in_source_count,
           status, created_by
         )
         VALUES ($1, $2::uuid[], $3::uuid[], $4, $5, $6, $7, $8, 'completed', $9)
         RETURNING *`,
        [
          dto.mode,
          dto.source_document_ids,
          dto.target_document_ids,
          engineResult.summary.total_checked,
          engineResult.summary.matched_count,
          engineResult.summary.mismatch_count,
          engineResult.summary.missing_in_target_count,
          engineResult.summary.missing_in_source_count,
          userId ?? null,
        ],
      );
      const run = runRes.rows[0] as { id: string };

      const findings: unknown[] = [];
      for (const f of engineResult.findings) {
        const findingRes = await client.query(
          `INSERT INTO reconciliation_findings (
             run_id, source_record_id, target_record_id,
             match_status, match_confidence, discrepancy_details
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           RETURNING *`,
          [
            run.id,
            f.source_record_id ?? null,
            f.target_record_id ?? null,
            f.match_status,
            f.match_confidence ?? 0,
            JSON.stringify(f.discrepancy_details ?? {}),
          ],
        );
        findings.push(findingRes.rows[0]);
      }

      return { run, findings };
    });
  }

  async listRuns(limit = 20, offset = 0) {
    const countRes = await this.db.queryOne<{ total: string }>(
      'SELECT COUNT(*)::text AS total FROM reconciliation_runs',
    );
    const runsRes = await this.db.query(
      `SELECT * FROM reconciliation_runs
       ORDER BY created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return {
      total: Number(countRes?.total ?? 0),
      limit,
      offset,
      items: runsRes.rows,
    };
  }

  async getRunDetail(runId: string) {
    const run = await this.db.queryOne(
      'SELECT * FROM reconciliation_runs WHERE id = $1 LIMIT 1',
      [runId],
    );
    if (!run) {
      throw new NotFoundException(`Reconciliation run ${runId} not found`);
    }

    const findings = await this.db.query(
      `SELECT rf.*,
              sr.invoice_number AS source_invoice_number,
              sr.supplier_name AS source_supplier_name,
              sr.total AS source_total,
              tr.invoice_number AS target_invoice_number,
              tr.supplier_name AS target_supplier_name,
              tr.total AS target_total
       FROM reconciliation_findings rf
       LEFT JOIN extracted_records sr ON sr.id = rf.source_record_id
       LEFT JOIN extracted_records tr ON tr.id = rf.target_record_id
       WHERE rf.run_id = $1
       ORDER BY rf.created_at ASC`,
      [runId],
    );

    return {
      run,
      findings: findings.rows,
    };
  }

  async resolveFinding(findingId: string, dto: ResolveFindingDto) {
    const updated = await this.db.queryOne(
      `UPDATE reconciliation_findings
       SET resolved = COALESCE($2, TRUE),
           resolution_note = COALESCE($3, resolution_note)
       WHERE id = $1
       RETURNING *`,
      [findingId, dto.resolved ?? true, dto.resolution_note ?? null],
    );
    if (!updated) {
      throw new NotFoundException(`Reconciliation finding ${findingId} not found`);
    }
    return { finding: updated };
  }
}
