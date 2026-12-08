import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import {
  DocEngineService,
  ExtractedLineItem,
  ValidationErrorItem,
} from '../doc-engine/doc-engine.service';
import { CorrectRecordDto, ListRecordsQueryDto } from './dto/corrections.dto';

export interface ExtractedRecordRow {
  id: string;
  document_id: string;
  record_index: number;
  page_start: number;
  page_end: number;
  sheet_name: string;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  supplier_normalized: string | null;
  customer_name: string | null;
  currency: string | null;
  subtotal: string | number | null;
  tax: string | number | null;
  total: string | number | null;
  line_items: ExtractedLineItem[];
  raw_extraction: Record<string, unknown>;
  extraction_provider: string | null;
  extraction_model: string | null;
  prompt_version: string | null;
  avg_confidence: number | null;
  needs_manual_review: boolean;
  review_status: string;
  is_duplicate: boolean;
  duplicate_of_record_id: string | null;
  created_at: Date;
  updated_at: Date;
}

const EDITABLE_FIELDS = [
  'invoice_number',
  'invoice_date',
  'supplier_name',
  'customer_name',
  'currency',
  'subtotal',
  'tax',
  'total',
  'line_items',
  'review_status',
] as const;

@Injectable()
export class CorrectionsService {
  private readonly logger = new Logger(CorrectionsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly docEngine: DocEngineService,
  ) {}

  async listRecords(query: ListRecordsQueryDto) {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.supplier) {
      params.push(`%${query.supplier.trim().toLowerCase()}%`);
      conditions.push(
        `(LOWER(er.supplier_name) LIKE $${params.length} OR er.supplier_normalized LIKE $${params.length})`,
      );
    }
    if (query.invoice_number) {
      params.push(`%${query.invoice_number.trim()}%`);
      conditions.push(`er.invoice_number ILIKE $${params.length}`);
    }
    if (typeof query.needs_manual_review === 'boolean') {
      params.push(query.needs_manual_review);
      conditions.push(`er.needs_manual_review = $${params.length}`);
    }
    if (query.review_status) {
      params.push(query.review_status);
      conditions.push(`er.review_status = $${params.length}`);
    }
    if (query.date_from) {
      params.push(query.date_from);
      conditions.push(`er.invoice_date >= $${params.length}::date`);
    }
    if (query.date_to) {
      params.push(query.date_to);
      conditions.push(`er.invoice_date <= $${params.length}::date`);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;

    const countRes = await this.db.queryOne<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM extracted_records er ${where}`,
      params,
    );

    const rowsRes = await this.db.query<ExtractedRecordRow>(
      `SELECT er.id, er.document_id, er.record_index, er.page_start, er.page_end,
              er.sheet_name, er.invoice_number, er.invoice_date, er.supplier_name,
              er.supplier_normalized, er.customer_name, er.currency, er.subtotal,
              er.tax, er.total, er.line_items, er.extraction_provider,
              er.extraction_model, er.prompt_version, er.avg_confidence,
              er.needs_manual_review, er.review_status, er.is_duplicate,
              er.duplicate_of_record_id, er.created_at, er.updated_at
       FROM extracted_records er
       ${where}
       ORDER BY er.created_at DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      total: Number(countRes?.total ?? 0),
      limit,
      offset,
      items: rowsRes.rows,
    };
  }

  async getRecordDetail(recordId: string) {
    const record = await this.db.queryOne<ExtractedRecordRow>(
      `SELECT id, document_id, record_index, page_start, page_end, sheet_name,
              invoice_number, invoice_date, supplier_name, supplier_normalized,
              customer_name, currency, subtotal, tax, total, line_items,
              raw_extraction, extraction_provider, extraction_model,
              prompt_version, avg_confidence, needs_manual_review,
              review_status, is_duplicate, duplicate_of_record_id,
              created_at, updated_at
       FROM extracted_records WHERE id = $1 LIMIT 1`,
      [recordId],
    );
    if (!record) {
      throw new NotFoundException(`Record ${recordId} not found`);
    }

    const [errors, corrections] = await Promise.all([
      this.db.query(
        'SELECT * FROM validation_errors WHERE record_id = $1 ORDER BY created_at ASC',
        [recordId],
      ),
      this.db.query(
        'SELECT * FROM manual_corrections WHERE record_id = $1 ORDER BY created_at DESC',
        [recordId],
      ),
    ]);

    return {
      record,
      validation_errors: errors.rows,
      corrections: corrections.rows,
    };
  }

  async correctRecord(
    recordId: string,
    dto: CorrectRecordDto,
    userId?: string,
  ) {
    const existing = await this.db.queryOne<ExtractedRecordRow>(
      'SELECT * FROM extracted_records WHERE id = $1 LIMIT 1',
      [recordId],
    );
    if (!existing) {
      throw new NotFoundException(`Record ${recordId} not found`);
    }

    const mergedInput: Record<string, unknown> = {
      ...(dto.updates ?? {}),
    };
    for (const field of EDITABLE_FIELDS) {
      if (dto[field] !== undefined) {
        mergedInput[field] = dto[field];
      }
    }

    const nextValues: Record<string, unknown> = {
      invoice_number:
        mergedInput['invoice_number'] !== undefined
          ? mergedInput['invoice_number']
          : existing.invoice_number,
      invoice_date:
        mergedInput['invoice_date'] !== undefined
          ? mergedInput['invoice_date']
          : existing.invoice_date,
      supplier_name:
        mergedInput['supplier_name'] !== undefined
          ? mergedInput['supplier_name']
          : existing.supplier_name,
      customer_name:
        mergedInput['customer_name'] !== undefined
          ? mergedInput['customer_name']
          : existing.customer_name,
      currency:
        mergedInput['currency'] !== undefined
          ? mergedInput['currency']
          : existing.currency,
      subtotal:
        mergedInput['subtotal'] !== undefined
          ? mergedInput['subtotal']
          : existing.subtotal != null
            ? Number(existing.subtotal)
            : null,
      tax:
        mergedInput['tax'] !== undefined
          ? mergedInput['tax']
          : existing.tax != null
            ? Number(existing.tax)
            : null,
      total:
        mergedInput['total'] !== undefined
          ? mergedInput['total']
          : existing.total != null
            ? Number(existing.total)
            : null,
      line_items:
        mergedInput['line_items'] !== undefined
          ? mergedInput['line_items']
          : existing.line_items ?? [],
      review_status:
        mergedInput['review_status'] !== undefined
          ? mergedInput['review_status']
          : existing.review_status,
    };

    const supplierNormalized =
      typeof nextValues['supplier_name'] === 'string'
        ? nextValues['supplier_name']
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        : existing.supplier_normalized;

    // Run validation against doc-engine
    const validationRes = await this.docEngine.validate({
      document_id: existing.document_id,
      records: [
        {
          record_index: existing.record_index,
          invoice_number: nextValues['invoice_number'] as string | null,
          invoice_date: nextValues['invoice_date'] as string | null,
          supplier_name: nextValues['supplier_name'] as string | null,
          currency: nextValues['currency'] as string | null,
          subtotal: nextValues['subtotal'] as number | null,
          tax: nextValues['tax'] as number | null,
          total: nextValues['total'] as number | null,
          line_items: nextValues['line_items'] as ExtractedLineItem[],
          avg_confidence: existing.avg_confidence ?? 1.0,
        },
      ],
      confidence_threshold: 0.75,
    });

    const valResult = validationRes.results[0] ?? {
      record_index: existing.record_index,
      is_valid: true,
      needs_manual_review: false,
      errors: [],
    };
    const newErrors: ValidationErrorItem[] = valResult.errors ?? [];
    const needsReview = valResult.needs_manual_review;
    const reviewStatus =
      mergedInput['review_status'] !== undefined
        ? String(mergedInput['review_status'])
        : needsReview
          ? 'corrected_pending'
          : 'corrected';

    // Refresh embedding via doc-engine
    let embeddingLiteral: string | null = null;
    try {
      const embedText = [
        nextValues['supplier_name'],
        nextValues['invoice_number'],
        nextValues['invoice_date'],
        nextValues['currency'],
        nextValues['total'],
        ...((nextValues['line_items'] as ExtractedLineItem[]) ?? []).map(
          (li) => li.description,
        ),
      ]
        .filter((v) => v !== null && v !== undefined && String(v).trim() !== '')
        .join(' ');
      const embedRes = await this.docEngine.embed(
        [embedText],
        'retrieval_document',
      );
      const vec = embedRes.embeddings?.[0];
      if (vec && vec.length === 768) {
        embeddingLiteral = this.db.toVectorLiteral(vec);
      }
    } catch (err) {
      this.logger.warn(
        `Embedding refresh skipped for record ${recordId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const tsvText = [
      nextValues['invoice_number'],
      nextValues['supplier_name'],
      supplierNormalized,
      nextValues['customer_name'],
      nextValues['currency'],
      ...((nextValues['line_items'] as ExtractedLineItem[]) ?? []).map(
        (li) => li.description,
      ),
    ]
      .filter(Boolean)
      .join(' ');

    return this.db.withTransaction(async (client) => {
      // Write immutable manual_corrections audit rows for changed fields
      const numericFields = new Set<string>(['subtotal', 'tax', 'total']);
      const insertedCorrections: unknown[] = [];
      for (const field of EDITABLE_FIELDS) {
        const rawOldVal = (existing as unknown as Record<string, unknown>)[field];
        const oldVal =
          numericFields.has(field) && rawOldVal != null
            ? Number(rawOldVal)
            : rawOldVal;
        const newVal = nextValues[field];
        if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
          const corrRes = await client.query(
            `INSERT INTO manual_corrections (
               record_id, document_id, corrected_by, field_path, old_value, new_value, reason
             )
             VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
             RETURNING *`,
            [
              recordId,
              existing.document_id,
              userId ?? null,
              field,
              JSON.stringify(oldVal ?? null),
              JSON.stringify(newVal ?? null),
              dto.reason ?? null,
            ],
          );
          insertedCorrections.push(corrRes.rows[0]);
        }
      }

      // Update extracted_records
      const updatedRecordRes = await client.query<ExtractedRecordRow>(
        `UPDATE extracted_records
         SET invoice_number = $2,
             invoice_date = $3,
             supplier_name = $4,
             supplier_normalized = $5,
             customer_name = $6,
             currency = $7,
             subtotal = $8,
             tax = $9,
             total = $10,
             line_items = $11::jsonb,
             needs_manual_review = $12,
             review_status = $13,
             search_tsv = to_tsvector('english', $14),
             embedding = COALESCE($15::vector, embedding),
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, document_id, record_index, page_start, page_end, sheet_name,
                   invoice_number, invoice_date, supplier_name, supplier_normalized,
                   customer_name, currency, subtotal, tax, total, line_items,
                   extraction_provider, extraction_model, prompt_version,
                   avg_confidence, needs_manual_review, review_status,
                   is_duplicate, duplicate_of_record_id, created_at, updated_at`,
        [
          recordId,
          nextValues['invoice_number'],
          nextValues['invoice_date'],
          nextValues['supplier_name'],
          supplierNormalized,
          nextValues['customer_name'],
          nextValues['currency'],
          nextValues['subtotal'],
          nextValues['tax'],
          nextValues['total'],
          JSON.stringify(nextValues['line_items'] ?? []),
          needsReview,
          reviewStatus,
          tsvText,
          embeddingLiteral,
        ],
      );

      // Refresh validation_errors for this record
      await client.query(
        'DELETE FROM validation_errors WHERE record_id = $1',
        [recordId],
      );

      const persistedErrors: unknown[] = [];
      for (const err of newErrors) {
        const errRes = await client.query(
          `INSERT INTO validation_errors (
             document_id, record_id, rule_code, severity,
             field_name, message, expected_value, actual_value
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING *`,
          [
            existing.document_id,
            recordId,
            err.rule_code,
            err.severity,
            err.field_name ?? null,
            err.message,
            err.expected_value ?? null,
            err.actual_value ?? null,
          ],
        );
        persistedErrors.push(errRes.rows[0]);
      }

      // Sync parent document status
      const remainingReviewRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM extracted_records
         WHERE document_id = $1 AND needs_manual_review = TRUE`,
        [existing.document_id],
      );
      const remainingCount = Number(remainingReviewRes.rows[0]?.cnt ?? 0);
      await client.query(
        `UPDATE documents SET status = $2, updated_at = NOW() WHERE id = $1`,
        [existing.document_id, remainingCount > 0 ? 'needs_review' : 'completed'],
      );

      return {
        record: updatedRecordRes.rows[0],
        validation_errors: persistedErrors,
        corrections: insertedCorrections,
      };
    });
  }

  async approveRecord(recordId: string, userId?: string) {
    const existing = await this.db.queryOne<ExtractedRecordRow>(
      'SELECT * FROM extracted_records WHERE id = $1 LIMIT 1',
      [recordId],
    );
    if (!existing) {
      throw new NotFoundException(`Record ${recordId} not found`);
    }

    return this.db.withTransaction(async (client) => {
      const updated = await client.query<ExtractedRecordRow>(
        `UPDATE extracted_records
         SET needs_manual_review = FALSE,
             review_status = 'approved',
             updated_at = NOW()
         WHERE id = $1
         RETURNING id, document_id, record_index, page_start, page_end, sheet_name,
                   invoice_number, invoice_date, supplier_name, supplier_normalized,
                   customer_name, currency, subtotal, tax, total, line_items,
                   needs_manual_review, review_status, created_at, updated_at`,
        [recordId],
      );

      await client.query(
        `UPDATE validation_errors
         SET resolved = TRUE, resolved_at = NOW(), resolved_by = $2
         WHERE record_id = $1 AND resolved = FALSE`,
        [recordId, userId ?? null],
      );

      const remaining = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM extracted_records
         WHERE document_id = $1 AND needs_manual_review = TRUE`,
        [existing.document_id],
      );
      if (Number(remaining.rows[0]?.cnt ?? 0) === 0) {
        await client.query(
          `UPDATE documents SET status = 'completed', updated_at = NOW() WHERE id = $1`,
          [existing.document_id],
        );
      }

      return { record: updated.rows[0] };
    });
  }
}
