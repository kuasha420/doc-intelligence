import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import {
  DOC_PROCESSING_QUEUE,
  DOC_REPROCESS_QUEUE,
  ProcessDocumentJobPayload,
} from './queue.service';
import {
  DocumentProgressEvent,
  DocumentProgressMetadata,
  ProgressStage,
  ProgressStatus,
  RedisPubSubService,
} from './redis-pubsub.service';

@Injectable()
export class DocumentPipelineRunner {
  private readonly logger = new Logger(DocumentPipelineRunner.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly docEngine: DocEngineService,
    private readonly pubsub: RedisPubSubService,
  ) {}

  async run(job: Job<ProcessDocumentJobPayload>): Promise<void> {
    const {
      documentId,
      jobRecordId,
      storagePath,
      filename,
      originalMime,
      scope = 'full',
    } = job.data;
    const startedAt = Date.now();
    const attempt = job.attemptsMade + 1;

    try {
      await this.updateJobState(jobRecordId, {
        status: 'processing',
        stage: 'parsing',
        progressPct: 10,
        attempt,
        started: true,
      });
      await this.db.query(
        `UPDATE documents SET status = 'processing', updated_at = NOW() WHERE id = $1`,
        [documentId],
      );
      await this.emit(
        documentId,
        jobRecordId,
        'processing',
        'parsing',
        10,
        0,
        0,
        `Parsing ${filename}`,
      );

      // Step 1: Parse / OCR via doc-engine
      let pagesToExtract: Array<{
        page_number: number;
        sheet_name: string;
        raw_text: string;
        ocr_confidence: number | null;
      }> = [];
      let pageCount = 0;

      if (scope === 'failed_only') {
        const failedPages = await this.db.query<{
          page_number: number;
          sheet_name: string;
          raw_text: string;
          ocr_confidence: number | null;
        }>(
          `SELECT page_number, sheet_name, raw_text, ocr_confidence
           FROM document_pages
           WHERE document_id = $1 AND status = 'failed'
           ORDER BY page_number ASC`,
          [documentId],
        );
        if (failedPages.rows.length > 0) {
          pagesToExtract = failedPages.rows;
          pageCount = failedPages.rows.length;
        }
      }

      if (pagesToExtract.length === 0) {
        const processed = await this.docEngine.processFile({
          document_id: documentId,
          storage_path: storagePath,
          filename,
          original_mime: originalMime,
          options: {
            ocr_enabled: true,
            deskew: true,
            denoise: true,
            max_pages: 1000,
          },
        });

        if (processed.is_corrupted) {
          await this.db.query(
            `UPDATE documents
             SET status = 'failed', is_corrupted = TRUE, error_code = 'CORRUPTED_FILE',
                 error_message = 'Document stream is corrupted or unreadable', updated_at = NOW()
             WHERE id = $1`,
            [documentId],
          );
          await this.updateJobState(jobRecordId, {
            status: 'failed',
            stage: 'failed',
            progressPct: 100,
            finished: true,
            durationMs: Date.now() - startedAt,
            errorStack: 'CORRUPTED_FILE',
          });
          await this.emit(
            documentId,
            jobRecordId,
            'failed',
            'failed',
            100,
            0,
            0,
            'Corrupted file detected',
          );
          throw new UnrecoverableError('Corrupted document file');
        }

        pageCount = processed.page_count || processed.pages.length;

        // Persist pages
        await this.db.withTransaction(async (client) => {
          for (const page of processed.pages) {
            await client.query(
              `INSERT INTO document_pages (
                 document_id, page_number, sheet_name, source_type, raw_text,
                 ocr_confidence, preprocessing_applied, status, error_message,
                 processing_ms, search_tsv
               )
               VALUES (
                 $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10,
                 to_tsvector('english', COALESCE($5, ''))
               )
               ON CONFLICT (document_id, page_number, sheet_name)
               DO UPDATE SET
                 source_type = EXCLUDED.source_type,
                 raw_text = EXCLUDED.raw_text,
                 ocr_confidence = EXCLUDED.ocr_confidence,
                 preprocessing_applied = EXCLUDED.preprocessing_applied,
                 status = EXCLUDED.status,
                 error_message = EXCLUDED.error_message,
                 processing_ms = EXCLUDED.processing_ms,
                 search_tsv = EXCLUDED.search_tsv`,
              [
                documentId,
                page.page_number,
                page.sheet_name ?? '',
                page.source_type,
                page.raw_text ?? '',
                page.ocr_confidence,
                JSON.stringify(page.preprocessing_applied ?? []),
                page.status ?? 'completed',
                page.error_message ?? null,
                page.processing_ms ?? 0,
              ],
            );
          }

          await client.query(
            `UPDATE documents
             SET detected_mime = $2, file_ext = $3, page_count = $4,
                 pages_processed = $4, updated_at = NOW()
             WHERE id = $1`,
            [
              documentId,
              processed.detected_mime,
              processed.file_ext,
              pageCount,
            ],
          );
        });

        pagesToExtract = processed.pages.map((p) => ({
          page_number: p.page_number,
          sheet_name: p.sheet_name ?? '',
          raw_text: p.raw_text ?? '',
          ocr_confidence: p.ocr_confidence ?? null,
        }));
      }

      // Step 2: Structured extraction
      await this.updateJobState(jobRecordId, {
        status: 'processing',
        stage: 'extracting',
        progressPct: 45,
      });
      await this.emit(
        documentId,
        jobRecordId,
        'processing',
        'extracting',
        45,
        pageCount,
        pageCount,
        `Extracting structured records from ${pageCount} page(s)`,
      );

      const extracted = await this.docEngine.extract({
        document_id: documentId,
        pages: pagesToExtract,
        schema_type: 'invoice',
        prompt_version: 'v1',
      });

      const triageFromTop = extracted.decision_triage ?? undefined;
      const firstPacket = Array.isArray(triageFromTop?.packets)
        ? (triageFromTop.packets[0] as Record<string, unknown> | undefined)
        : undefined;
      const resolvedDecisionProvider: string | null =
        (typeof firstPacket?.triage_provider === 'string'
          ? firstPacket.triage_provider
          : null) ??
        (typeof firstPacket?.audit_provider === 'string'
          ? firstPacket.audit_provider
          : null) ??
        (typeof triageFromTop?.provider === 'string'
          ? triageFromTop.provider
          : null) ??
        (typeof extracted.decision_provider === 'string'
          ? extracted.decision_provider
          : null);
      const resolvedEscalated = Boolean(
        extracted.escalated ?? triageFromTop?.escalated ?? false,
      );
      const extractionMetadata: DocumentProgressMetadata = {
        extraction_provider: extracted.extraction_provider,
        extraction_model: extracted.extraction_model,
        escalated: resolvedEscalated,
        ...(resolvedDecisionProvider
          ? { decision_provider: resolvedDecisionProvider }
          : {}),
      };

      // Step 3: Validation
      await this.updateJobState(jobRecordId, {
        status: 'processing',
        stage: 'validating',
        progressPct: 70,
      });
      await this.emit(
        documentId,
        jobRecordId,
        'processing',
        'validating',
        70,
        pageCount,
        pageCount,
        `Validating ${extracted.records.length} extracted record(s)`,
        extractionMetadata,
      );

      const validation =
        extracted.records.length > 0
          ? await this.docEngine.validate({
              document_id: documentId,
              records: extracted.records.map((r) => ({
                record_index: r.record_index,
                invoice_number: r.invoice_number,
                invoice_date: r.invoice_date,
                supplier_name: r.supplier_name,
                currency: r.currency,
                subtotal: r.subtotal,
                tax: r.tax,
                total: r.total,
                line_items: r.line_items,
                avg_confidence: r.avg_confidence,
              })),
              confidence_threshold: 0.75,
            })
          : { document_id: documentId, results: [] };

      // Step 4: Embeddings
      await this.updateJobState(jobRecordId, {
        status: 'processing',
        stage: 'embedding',
        progressPct: 85,
      });
      await this.emit(
        documentId,
        jobRecordId,
        'processing',
        'embedding',
        85,
        pageCount,
        pageCount,
        'Generating semantic vector embeddings',
        extractionMetadata,
      );

      let recordEmbeddings: number[][] = [];
      if (extracted.records.length > 0) {
        try {
          const texts = extracted.records.map((r) =>
            [
              r.supplier_name ?? '',
              r.invoice_number ?? '',
              r.invoice_date ?? '',
              r.currency ?? '',
              r.total != null ? String(r.total) : '',
              ...(r.line_items ?? []).map((li) => li.description),
            ]
              .filter(Boolean)
              .join(' '),
          );
          const embedRes = await this.docEngine.embed(
            texts,
            'retrieval_document',
          );
          recordEmbeddings = embedRes.embeddings ?? [];
        } catch (err) {
          this.logger.warn(
            `Embedding generation failed for ${documentId}, continuing without vectors: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Step 5: Persist records & validation errors atomically
      const validationMap = new Map(
        validation.results.map((v) => [v.record_index, v]),
      );

      let anyNeedsReview = false;

      await this.db.withTransaction(async (client) => {
        if (scope === 'full') {
          await client.query(
            'DELETE FROM validation_errors WHERE document_id = $1',
            [documentId],
          );
          await client.query(
            'DELETE FROM extracted_records WHERE document_id = $1',
            [documentId],
          );
        }

        for (let i = 0; i < extracted.records.length; i++) {
          const rec = extracted.records[i];
          const val = validationMap.get(rec.record_index);
          const needsReview = val?.needs_manual_review ?? false;
          if (needsReview) {
            anyNeedsReview = true;
          }

          // Duplicate check
          let duplicateOfId: string | null = null;
          if (rec.supplier_normalized && rec.invoice_number) {
            const dup = await client.query<{ id: string }>(
              `SELECT id FROM extracted_records
               WHERE supplier_normalized = $1
                 AND invoice_number = $2
                 AND document_id <> $3
               LIMIT 1`,
              [rec.supplier_normalized, rec.invoice_number, documentId],
            );
            duplicateOfId = dup.rows[0]?.id ?? null;
          }

          const tsvText = [
            rec.invoice_number,
            rec.supplier_name,
            rec.supplier_normalized,
            rec.customer_name,
            rec.currency,
            ...(rec.line_items ?? []).map((li) => li.description),
          ]
            .filter(Boolean)
            .join(' ');

          const vec = recordEmbeddings[i];
          const vecLiteral =
            vec && vec.length === 768 ? this.db.toVectorLiteral(vec) : null;

          const rawExtraction: Record<string, unknown> = {
            ...(rec.raw_extraction ?? {}),
          };
          const recordTriage =
            (rec.raw_extraction?.decision_triage as
              | Record<string, unknown>
              | undefined) ?? triageFromTop;
          if (recordTriage !== undefined && recordTriage !== null) {
            rawExtraction.decision_triage = recordTriage;
          }
          if (extracted.escalated !== undefined) {
            rawExtraction.escalated = extracted.escalated;
          }
          if (resolvedDecisionProvider) {
            rawExtraction.decision_provider = resolvedDecisionProvider;
          }

          const insertedRecord = await client.query<{ id: string }>(
            `INSERT INTO extracted_records (
               document_id, record_index, page_start, page_end, sheet_name,
               invoice_number, invoice_date, supplier_name, supplier_normalized,
               customer_name, currency, subtotal, tax, total, line_items,
               raw_extraction, extraction_provider, extraction_model,
               prompt_version, avg_confidence, needs_manual_review,
               review_status, is_duplicate, duplicate_of_record_id,
               search_tsv, embedding
             )
             VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8, $9,
               $10, $11, $12, $13, $14, $15::jsonb,
               $16::jsonb, $17, $18,
               $19, $20, $21,
               $22, $23, $24,
               to_tsvector('english', $25), $26::vector
             )
             RETURNING id`,
            [
              documentId,
              rec.record_index,
              rec.page_start ?? 1,
              rec.page_end ?? 1,
              rec.sheet_name ?? '',
              rec.invoice_number ?? null,
              rec.invoice_date ?? null,
              rec.supplier_name ?? null,
              rec.supplier_normalized ?? null,
              rec.customer_name ?? null,
              rec.currency ?? null,
              rec.subtotal ?? null,
              rec.tax ?? null,
              rec.total ?? null,
              JSON.stringify(rec.line_items ?? []),
              JSON.stringify(rawExtraction),
              extracted.extraction_provider,
              extracted.extraction_model,
              extracted.prompt_version,
              rec.avg_confidence ?? null,
              needsReview,
              needsReview ? 'pending' : 'approved',
              duplicateOfId !== null,
              duplicateOfId,
              tsvText,
              vecLiteral,
            ],
          );

          const recordId = insertedRecord.rows[0].id;
          for (const err of val?.errors ?? []) {
            await client.query(
              `INSERT INTO validation_errors (
                 document_id, record_id, rule_code, severity,
                 field_name, message, expected_value, actual_value
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                documentId,
                recordId,
                err.rule_code,
                err.severity,
                err.field_name ?? null,
                err.message,
                err.expected_value ?? null,
                err.actual_value ?? null,
              ],
            );
          }
        }

        const finalDocStatus: ProgressStatus = anyNeedsReview
          ? 'needs_review'
          : 'completed';
        await client.query(
          `UPDATE documents SET status = $2, updated_at = NOW() WHERE id = $1`,
          [documentId, finalDocStatus],
        );
      });

      const finalStatus: ProgressStatus = anyNeedsReview
        ? 'needs_review'
        : 'completed';
      await this.updateJobState(jobRecordId, {
        status: 'completed',
        stage: 'completed',
        progressPct: 100,
        finished: true,
        durationMs: Date.now() - startedAt,
      });

      await this.emit(
        documentId,
        jobRecordId,
        finalStatus,
        'completed',
        100,
        pageCount,
        pageCount,
        anyNeedsReview
          ? 'Processing completed; manual review required'
          : 'Processing completed successfully',
        extractionMetadata,
      );
    } catch (error) {
      if (error instanceof UnrecoverableError) {
        throw error;
      }

      const maxAttempts = job.opts.attempts ?? 3;
      const isDeadLetter = attempt >= maxAttempts;
      const errMsg = error instanceof Error ? error.stack ?? error.message : String(error);

      await this.updateJobState(jobRecordId, {
        status: isDeadLetter ? 'dead_letter' : 'failed',
        stage: 'failed',
        progressPct: 100,
        finished: isDeadLetter,
        durationMs: Date.now() - startedAt,
        errorStack: errMsg,
      });

      if (isDeadLetter) {
        await this.db.query(
          `UPDATE documents
           SET status = 'failed', error_code = 'PROCESSING_FAILED',
               error_message = $2, updated_at = NOW()
           WHERE id = $1`,
          [
            documentId,
            error instanceof Error ? error.message : 'Processing failed',
          ],
        );
        await this.emit(
          documentId,
          jobRecordId,
          'failed',
          'failed',
          100,
          0,
          0,
          error instanceof Error ? error.message : 'Processing failed',
        );
      }

      throw error;
    }
  }

  private async updateJobState(
    jobRecordId: string,
    opts: {
      status: string;
      stage: string;
      progressPct: number;
      attempt?: number;
      started?: boolean;
      finished?: boolean;
      durationMs?: number;
      errorStack?: string;
    },
  ): Promise<void> {
    await this.db.query(
      `UPDATE processing_jobs
       SET status = $2,
           stage = $3,
           progress_pct = $4,
           attempt = COALESCE($5, attempt),
           started_at = CASE WHEN $6 THEN NOW() ELSE started_at END,
           finished_at = CASE WHEN $7 THEN NOW() ELSE finished_at END,
           duration_ms = COALESCE($8, duration_ms),
           error_stack = COALESCE($9, error_stack)
       WHERE id = $1`,
      [
        jobRecordId,
        opts.status,
        opts.stage,
        opts.progressPct,
        opts.attempt ?? null,
        Boolean(opts.started),
        Boolean(opts.finished),
        opts.durationMs ?? null,
        opts.errorStack ?? null,
      ],
    );
  }

  private async emit(
    documentId: string,
    jobId: string,
    status: ProgressStatus,
    stage: ProgressStage,
    progressPct: number,
    pagesProcessed: number,
    pageCount: number,
    message: string,
    metadata?: DocumentProgressMetadata,
  ): Promise<void> {
    const event: DocumentProgressEvent = {
      document_id: documentId,
      job_id: jobId,
      status,
      stage,
      progress_pct: progressPct,
      pages_processed: pagesProcessed,
      page_count: pageCount,
      message,
      timestamp: new Date().toISOString(),
      ...(metadata ? { metadata } : {}),
    };
    await this.pubsub.publishProgress(event);
  }
}

@Processor(DOC_PROCESSING_QUEUE)
export class DocProcessingProcessor extends WorkerHost {
  constructor(private readonly runner: DocumentPipelineRunner) {
    super();
  }

  async process(job: Job<ProcessDocumentJobPayload>): Promise<void> {
    return this.runner.run(job);
  }
}

@Processor(DOC_REPROCESS_QUEUE)
export class DocReprocessProcessor extends WorkerHost {
  constructor(private readonly runner: DocumentPipelineRunner) {
    super();
  }

  async process(job: Job<ProcessDocumentJobPayload>): Promise<void> {
    return this.runner.run(job);
  }
}
