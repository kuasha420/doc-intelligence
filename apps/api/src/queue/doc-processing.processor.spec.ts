import { Job } from 'bullmq';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { DocumentPipelineRunner } from './doc-processing.processor';
import { ProcessDocumentJobPayload } from './queue.service';
import { RedisPubSubService } from './redis-pubsub.service';

describe('DocumentPipelineRunner', () => {
  let runner: DocumentPipelineRunner;
  let db: jest.Mocked<Pick<DatabaseService, 'query' | 'withTransaction' | 'toVectorLiteral'>>;
  let docEngine: jest.Mocked<
    Pick<DocEngineService, 'processFile' | 'extract' | 'validate' | 'embed'>
  >;
  let pubsub: jest.Mocked<Pick<RedisPubSubService, 'publishProgress'>>;

  beforeEach(() => {
    db = {
      query: jest.fn().mockResolvedValue({ rows: [] } as never),
      withTransaction: jest.fn(),
      toVectorLiteral: jest.fn((v: number[]) => `[${v.join(',')}]`),
    };
    docEngine = {
      processFile: jest.fn(),
      extract: jest.fn(),
      validate: jest.fn(),
      embed: jest.fn(),
    };
    pubsub = {
      publishProgress: jest.fn().mockResolvedValue(undefined),
    };

    runner = new DocumentPipelineRunner(
      db as unknown as DatabaseService,
      docEngine as unknown as DocEngineService,
      pubsub as unknown as RedisPubSubService,
    );
  });

  it('persists decision_triage into raw_extraction and emits routing metadata via pubsub', async () => {
    const insertedParams: unknown[][] = [];
    db.withTransaction.mockImplementation(async (fn) => {
      const fakeClient = {
        query: jest.fn().mockImplementation(async (sql: string, params?: unknown[]) => {
          if (sql.includes('INSERT INTO extracted_records') && params) {
            insertedParams.push(params);
            return { rows: [{ id: 'rec-1' }] };
          }
          return { rows: [] };
        }),
      };
      return fn(fakeClient as never);
    });

    docEngine.processFile.mockResolvedValueOnce({
      document_id: 'doc-1',
      detected_mime: 'application/pdf',
      file_ext: '.pdf',
      is_corrupted: false,
      page_count: 1,
      pages: [
        {
          page_number: 1,
          sheet_name: '',
          source_type: 'pdf_text',
          raw_text: 'Invoice #INV-100 Total $500',
          ocr_confidence: 0.99,
          preprocessing_applied: [],
          status: 'completed',
          error_message: null,
          processing_ms: 12,
        },
      ],
    });

    docEngine.extract.mockResolvedValueOnce({
      document_id: 'doc-1',
      extraction_provider: 'gemini',
      extraction_model: 'gemini-4-neon',
      prompt_version: 'v1',
      escalated: true,
      decision_triage: {
        escalated: true,
        packet_count: 1,
        packets: [
          {
            record_index: 0,
            escalated: true,
            needs_manual_review: false,
            triage_provider: 'gemini-decision-1',
            audit_provider: 'gemini-decision-1',
            extraction_fallback_trail: ['gemini(gemini-4-neon):ok'],
          },
        ],
      },
      records: [
        {
          record_index: 0,
          page_start: 1,
          page_end: 1,
          sheet_name: '',
          invoice_number: 'INV-100',
          supplier_name: 'Acme',
          supplier_normalized: 'acme',
          total: 500,
          line_items: [],
          avg_confidence: 0.91,
          raw_extraction: { source: 'llm' },
        },
      ],
    });

    docEngine.validate.mockResolvedValueOnce({
      document_id: 'doc-1',
      results: [
        {
          record_index: 0,
          is_valid: true,
          needs_manual_review: false,
          errors: [],
        },
      ],
    });

    docEngine.embed.mockResolvedValueOnce({
      provider: 'gemini',
      model: 'text-embedding-004',
      dimensions: 768,
      embeddings: [Array.from({ length: 768 }, () => 0.01)],
    });

    const job = {
      data: {
        documentId: 'doc-1',
        jobRecordId: 'job-1',
        storagePath: '/tmp/invoice.pdf',
        filename: 'invoice.pdf',
        originalMime: 'application/pdf',
        scope: 'full',
      },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as unknown as Job<ProcessDocumentJobPayload>;

    await runner.run(job);

    expect(insertedParams).toHaveLength(1);
    const rawExtractionJson = insertedParams[0][15] as string;
    const parsedRaw = JSON.parse(rawExtractionJson);
    expect(parsedRaw.decision_triage).toEqual({
      escalated: true,
      packet_count: 1,
      packets: [
        {
          record_index: 0,
          escalated: true,
          needs_manual_review: false,
          triage_provider: 'gemini-decision-1',
          audit_provider: 'gemini-decision-1',
          extraction_fallback_trail: ['gemini(gemini-4-neon):ok'],
        },
      ],
    });
    expect(parsedRaw.escalated).toBe(true);
    expect(parsedRaw.decision_provider).toBe('gemini-decision-1');

    const emittedEvents = pubsub.publishProgress.mock.calls.map((c) => c[0]);
    const completedEvent = emittedEvents.find((e) => e.stage === 'completed');
    expect(completedEvent?.metadata).toEqual({
      extraction_provider: 'gemini',
      extraction_model: 'gemini-4-neon',
      escalated: true,
      decision_provider: 'gemini-decision-1',
    });
  });
});
