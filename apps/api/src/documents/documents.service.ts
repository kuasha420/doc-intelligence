import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { checkMagicBytes } from '../common/utils/magic-bytes';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { QueueService } from '../queue/queue.service';
import {
  DocumentProgressEvent,
  ProgressStage,
  ProgressStatus,
  RedisPubSubService,
} from '../queue/redis-pubsub.service';
import {
  ListDocumentsQueryDto,
  ListPagesQueryDto,
  TriageDocumentDto,
} from './dto/documents.dto';

export interface DocumentRow {
  id: string;
  filename: string;
  original_mime: string | null;
  detected_mime: string | null;
  file_ext: string;
  sha256: string;
  size_bytes: string | number;
  storage_path: string;
  status: string;
  page_count: number;
  pages_processed: number;
  is_corrupted: boolean;
  error_code: string | null;
  error_message: string | null;
  uploaded_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ProcessingJobRow {
  id: string;
  bullmq_job_id: string | null;
  document_id: string;
  job_type: string;
  attempt: number;
  status: string;
  progress_pct: number;
  stage: string;
  started_at: Date | null;
  finished_at: Date | null;
  duration_ms: number | null;
  error_stack: string | null;
  metadata: Record<string, unknown>;
  created_at: Date;
}

@Injectable()
export class DocumentsService {
  private readonly storageDir: string;

  constructor(
    private readonly db: DatabaseService,
    private readonly configService: ConfigService,
    private readonly queueService: QueueService,
    private readonly pubsub: RedisPubSubService,
    private readonly docEngine: DocEngineService,
  ) {
    this.storageDir = path.resolve(
      this.configService.get<string>('STORAGE_DIR', './storage/uploads'),
    );
  }

  getStorageDir(): string {
    return this.storageDir;
  }

  async uploadFiles(files: Express.Multer.File[], userId?: string) {
    if (!files || files.length === 0) {
      throw new BadRequestException('At least one file must be uploaded');
    }

    const uploadedItems: Array<{
      document: DocumentRow;
      job: ProcessingJobRow;
    }> = [];

    for (const file of files) {
      const headBuffer = await this.readFileHead(file, 512);
      const magic = checkMagicBytes(headBuffer, file.originalname);

      if (!magic.valid) {
        await this.cleanupTempFile(file.path);
        throw new BadRequestException(
          `Invalid file "${file.originalname}": ${magic.reason}`,
        );
      }

      const documentId = randomUUID();
      const safeName = path.basename(file.originalname).replace(/[^\w.\-() ]+/g, '_');
      const targetDir = path.join(this.storageDir, documentId);
      await fs.promises.mkdir(targetDir, { recursive: true });
      const targetPath = path.join(targetDir, safeName);

      if (file.path) {
        await fs.promises.rename(file.path, targetPath);
      } else if (file.buffer) {
        await fs.promises.writeFile(targetPath, file.buffer);
      } else {
        throw new BadRequestException(`Missing file payload for ${file.originalname}`);
      }

      const sha256 = await this.computeSha256(targetPath);
      const stats = await fs.promises.stat(targetPath);
      const fileExt = magic.detectedExt ?? path.extname(safeName).toLowerCase();

      const { document, job } = await this.db.withTransaction(async (client) => {
        const docRes = await client.query<DocumentRow>(
          `INSERT INTO documents (
             id, filename, original_mime, detected_mime, file_ext,
             sha256, size_bytes, storage_path, status, uploaded_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued', $9)
           RETURNING *`,
          [
            documentId,
            safeName,
            file.mimetype || null,
            magic.detectedMime || null,
            fileExt,
            sha256,
            stats.size,
            targetPath,
            userId ?? null,
          ],
        );

        const jobRes = await client.query<ProcessingJobRow>(
          `INSERT INTO processing_jobs (
             document_id, job_type, attempt, status, progress_pct, stage
           )
           VALUES ($1, 'process', 1, 'queued', 0, 'queued')
           RETURNING *`,
          [documentId],
        );

        return { document: docRes.rows[0], job: jobRes.rows[0] };
      });

      const bullmqJobId = await this.queueService.enqueueProcessing({
        documentId: document.id,
        jobRecordId: job.id,
        storagePath: targetPath,
        filename: safeName,
        originalMime: file.mimetype || magic.detectedMime || 'application/octet-stream',
        scope: 'full',
      });

      await this.db.query(
        'UPDATE processing_jobs SET bullmq_job_id = $2 WHERE id = $1',
        [job.id, bullmqJobId],
      );
      job.bullmq_job_id = bullmqJobId;

      await this.pubsub.publishProgress({
        document_id: document.id,
        job_id: job.id,
        status: 'queued',
        stage: 'queued',
        progress_pct: 0,
        pages_processed: 0,
        page_count: 0,
        message: `Queued ${safeName} for processing`,
        timestamp: new Date().toISOString(),
      });

      uploadedItems.push({ document, job });
    }

    if (uploadedItems.length === 1) {
      return {
        document: uploadedItems[0].document,
        job: uploadedItems[0].job,
        items: uploadedItems,
      };
    }

    return { items: uploadedItems };
  }

  async listDocuments(query: ListDocumentsQueryDto) {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.status) {
      params.push(query.status);
      conditions.push(`d.status = $${params.length}`);
    }

    if (query.format) {
      const normalizedExt = query.format.startsWith('.')
        ? query.format.toLowerCase()
        : `.${query.format.toLowerCase()}`;
      params.push(normalizedExt);
      conditions.push(`LOWER(d.file_ext) = $${params.length}`);
    }

    const searchTerm = query.search ?? query.q;
    if (searchTerm && searchTerm.trim().length > 0) {
      params.push(`%${searchTerm.trim()}%`);
      conditions.push(`d.filename ILIKE $${params.length}`);
    }

    if (typeof query.needs_manual_review === 'boolean') {
      if (query.needs_manual_review) {
        conditions.push(
          `EXISTS (SELECT 1 FROM extracted_records er WHERE er.document_id = d.id AND er.needs_manual_review = TRUE)`,
        );
      } else {
        conditions.push(
          `NOT EXISTS (SELECT 1 FROM extracted_records er WHERE er.document_id = d.id AND er.needs_manual_review = TRUE)`,
        );
      }
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;

    const countResult = await this.db.queryOne<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM documents d ${whereClause}`,
      params,
    );

    const listParams = [...params, limit, offset];
    const itemsResult = await this.db.query<DocumentRow>(
      `SELECT d.*
       FROM documents d
       ${whereClause}
       ORDER BY d.created_at DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    return {
      total: Number(countResult?.total ?? 0),
      limit,
      offset,
      items: itemsResult.rows,
    };
  }

  async getDocumentDetail(id: string) {
    const document = await this.db.queryOne<DocumentRow>(
      'SELECT * FROM documents WHERE id = $1 LIMIT 1',
      [id],
    );
    if (!document) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    const [records, validationErrors, corrections, jobs] = await Promise.all([
      this.db.query(
        `SELECT id, document_id, record_index, page_start, page_end, sheet_name,
                invoice_number, invoice_date, supplier_name, supplier_normalized,
                customer_name, currency, subtotal, tax, total, line_items,
                raw_extraction, extraction_provider, extraction_model,
                prompt_version, avg_confidence, needs_manual_review,
                review_status, is_duplicate, duplicate_of_record_id,
                created_at, updated_at
         FROM extracted_records
         WHERE document_id = $1
         ORDER BY record_index ASC`,
        [id],
      ),
      this.db.query(
        `SELECT * FROM validation_errors
         WHERE document_id = $1
         ORDER BY created_at ASC`,
        [id],
      ),
      this.db.query(
        `SELECT * FROM manual_corrections
         WHERE document_id = $1
         ORDER BY created_at DESC`,
        [id],
      ),
      this.db.query<ProcessingJobRow>(
        `SELECT * FROM processing_jobs
         WHERE document_id = $1
         ORDER BY created_at DESC`,
        [id],
      ),
    ]);

    const normalizedRecords = records.rows.map((row) => {
      const raw = row.raw_extraction as Record<string, unknown> | null;
      return {
        ...row,
        decision_triage:
          raw && typeof raw === 'object' && 'decision_triage' in raw
            ? raw.decision_triage ?? null
            : null,
      };
    });

    return {
      document,
      records: normalizedRecords,
      validation_errors: validationErrors.rows,
      corrections: corrections.rows,
      jobs: jobs.rows,
    };
  }

  async getDocumentStatus(id: string): Promise<{
    document_id: string;
    status: string;
    page_count: number;
    pages_processed: number;
    is_corrupted: boolean;
    error_code: string | null;
    error_message: string | null;
    latest_job: ProcessingJobRow | null;
  }> {
    const document = await this.db.queryOne<DocumentRow>(
      'SELECT * FROM documents WHERE id = $1 LIMIT 1',
      [id],
    );
    if (!document) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    const latestJob = await this.db.queryOne<ProcessingJobRow>(
      `SELECT * FROM processing_jobs
       WHERE document_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [id],
    );

    return {
      document_id: document.id,
      status: document.status,
      page_count: document.page_count,
      pages_processed: document.pages_processed,
      is_corrupted: document.is_corrupted,
      error_code: document.error_code,
      error_message: document.error_message,
      latest_job: latestJob,
    };
  }

  async getInitialProgressEvent(id: string): Promise<DocumentProgressEvent> {
    const status = await this.getDocumentStatus(id);
    const job = status.latest_job;
    return {
      document_id: status.document_id,
      job_id: job?.id ?? '',
      status: (status.status as ProgressStatus) || 'queued',
      stage: (job?.stage as ProgressStage) || 'queued',
      progress_pct: job?.progress_pct ?? 0,
      pages_processed: status.pages_processed,
      page_count: status.page_count,
      message: `Current status: ${status.status}`,
      timestamp: new Date().toISOString(),
    };
  }

  async getDocumentPages(id: string, query: ListPagesQueryDto) {
    const exists = await this.db.queryOne<{ id: string }>(
      'SELECT id FROM documents WHERE id = $1 LIMIT 1',
      [id],
    );
    if (!exists) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;

    const countRes = await this.db.queryOne<{ total: string }>(
      'SELECT COUNT(*)::text AS total FROM document_pages WHERE document_id = $1',
      [id],
    );

    const pagesRes = await this.db.query(
      `SELECT id, document_id, page_number, sheet_name, source_type, raw_text,
              ocr_confidence, preprocessing_applied, status, error_message,
              processing_ms, created_at
       FROM document_pages
       WHERE document_id = $1
       ORDER BY page_number ASC, sheet_name ASC
       LIMIT $2 OFFSET $3`,
      [id, limit, offset],
    );

    return {
      document_id: id,
      total: Number(countRes?.total ?? 0),
      limit,
      offset,
      items: pagesRes.rows,
    };
  }

  async getDocumentFileInfo(id: string) {
    const doc = await this.db.queryOne<DocumentRow>(
      'SELECT id, filename, detected_mime, original_mime, storage_path FROM documents WHERE id = $1 LIMIT 1',
      [id],
    );
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    if (!fs.existsSync(doc.storage_path)) {
      throw new NotFoundException(
        `Stored file for document ${id} not found on disk`,
      );
    }

    return {
      storagePath: doc.storage_path,
      filename: doc.filename,
      mimeType: doc.detected_mime ?? doc.original_mime ?? 'application/octet-stream',
    };
  }

  async reprocessDocument(
    id: string,
    scope: 'full' | 'failed_only' = 'full',
  ) {
    const doc = await this.db.queryOne<DocumentRow>(
      'SELECT * FROM documents WHERE id = $1 LIMIT 1',
      [id],
    );
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    const job = await this.db.withTransaction(async (client) => {
      await client.query(
        `UPDATE documents SET status = 'queued', error_code = NULL, error_message = NULL, updated_at = NOW() WHERE id = $1`,
        [id],
      );
      const jobRes = await client.query<ProcessingJobRow>(
        `INSERT INTO processing_jobs (
           document_id, job_type, attempt, status, progress_pct, stage, metadata
         )
         VALUES ($1, 'reprocess', 1, 'queued', 0, 'queued', $2::jsonb)
         RETURNING *`,
        [id, JSON.stringify({ scope })],
      );
      return jobRes.rows[0];
    });

    const bullmqJobId = await this.queueService.enqueueReprocess({
      documentId: doc.id,
      jobRecordId: job.id,
      storagePath: doc.storage_path,
      filename: doc.filename,
      originalMime:
        doc.detected_mime ?? doc.original_mime ?? 'application/octet-stream',
      scope,
    });

    await this.db.query(
      'UPDATE processing_jobs SET bullmq_job_id = $2 WHERE id = $1',
      [job.id, bullmqJobId],
    );
    job.bullmq_job_id = bullmqJobId;

    await this.pubsub.publishProgress({
      document_id: doc.id,
      job_id: job.id,
      status: 'queued',
      stage: 'queued',
      progress_pct: 0,
      pages_processed: 0,
      page_count: doc.page_count,
      message: `Queued reprocess (${scope}) for ${doc.filename}`,
      timestamp: new Date().toISOString(),
    });

    return {
      document_id: doc.id,
      scope,
      job,
    };
  }

  async triageDocument(id: string, dto?: TriageDocumentDto) {
    const doc = await this.db.queryOne<DocumentRow>(
      'SELECT * FROM documents WHERE id = $1 LIMIT 1',
      [id],
    );
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    const pagesRes = await this.db.query<{
      page_number: number;
      sheet_name: string;
      raw_text: string;
    }>(
      `SELECT page_number, sheet_name, raw_text
       FROM document_pages
       WHERE document_id = $1
       ORDER BY page_number ASC, sheet_name ASC`,
      [id],
    );

    const combinedText = pagesRes.rows
      .map((p) => p.raw_text)
      .filter((t) => typeof t === 'string' && t.trim().length > 0)
      .join('\n\n');

    if (!combinedText.trim()) {
      throw new BadRequestException(
        `Document ${id} has no extracted page text to triage`,
      );
    }

    const decision = await this.docEngine.decide({
      task: dto?.task ?? 'page_triage',
      input_text: combinedText,
      ...(dto?.questions ? { questions: dto.questions } : {}),
      context: {
        document_id: doc.id,
        filename: doc.filename,
        status: doc.status,
        page_count: doc.page_count,
        ...(dto?.context ?? {}),
      },
    });

    return {
      document_id: doc.id,
      ...decision,
    };
  }

  async deleteDocument(id: string): Promise<{ deleted: true; id: string }> {
    const doc = await this.db.queryOne<{ id: string; storage_path: string }>(
      'DELETE FROM documents WHERE id = $1 RETURNING id, storage_path',
      [id],
    );
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    if (doc.storage_path) {
      await fs.promises.rm(path.dirname(doc.storage_path), {
        recursive: true,
        force: true,
      });
    }
    return { deleted: true, id: doc.id };
  }

  private async readFileHead(
    file: Express.Multer.File,
    bytes: number,
  ): Promise<Buffer> {
    if (file.buffer) {
      return file.buffer.subarray(0, bytes);
    }
    if (file.path) {
      const fd = await fs.promises.open(file.path, 'r');
      try {
        const buf = Buffer.alloc(bytes);
        const { bytesRead } = await fd.read(buf, 0, bytes, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await fd.close();
      }
    }
    return Buffer.alloc(0);
  }

  private async computeSha256(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash('sha256');
      const stream = fs.createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', (err) => reject(err));
    });
  }

  private async cleanupTempFile(filePath?: string): Promise<void> {
    if (!filePath) {
      return;
    }
    await fs.promises.rm(filePath, { force: true }).catch(() => undefined);
  }
}
