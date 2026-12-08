import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { QueueService } from '../queue/queue.service';
import { RedisPubSubService } from '../queue/redis-pubsub.service';
import { DocumentsService } from './documents.service';

describe('DocumentsService', () => {
  let service: DocumentsService;
  let db: jest.Mocked<Pick<DatabaseService, 'query' | 'queryOne' | 'withTransaction'>>;
  let configService: jest.Mocked<Pick<ConfigService, 'get'>>;
  let queueService: jest.Mocked<Pick<QueueService, 'enqueueProcessing' | 'enqueueReprocess'>>;
  let pubsub: jest.Mocked<Pick<RedisPubSubService, 'publishProgress'>>;
  let docEngine: jest.Mocked<Pick<DocEngineService, 'decide'>>;

  beforeEach(() => {
    db = {
      query: jest.fn(),
      queryOne: jest.fn(),
      withTransaction: jest.fn(),
    };
    configService = {
      get: jest.fn().mockReturnValue('./storage/uploads'),
    };
    queueService = {
      enqueueProcessing: jest.fn(),
      enqueueReprocess: jest.fn(),
    };
    pubsub = {
      publishProgress: jest.fn(),
    };
    docEngine = {
      decide: jest.fn(),
    };

    service = new DocumentsService(
      db as unknown as DatabaseService,
      configService as unknown as ConfigService,
      queueService as unknown as QueueService,
      pubsub as unknown as RedisPubSubService,
      docEngine as unknown as DocEngineService,
    );
  });

  describe('triageDocument', () => {
    it('combines document page text and calls doc-engine /v1/decide', async () => {
      db.queryOne.mockResolvedValueOnce({
        id: 'doc-123',
        filename: 'invoice.pdf',
        status: 'completed',
        page_count: 2,
      });
      db.query.mockResolvedValueOnce({
        rows: [
          { page_number: 1, sheet_name: '', raw_text: 'Page 1 invoice header' },
          { page_number: 2, sheet_name: '', raw_text: 'Page 2 line items' },
        ],
      } as never);
      docEngine.decide.mockResolvedValueOnce({
        task: 'page_triage',
        provider: 'gemini-decision-1',
        model: 'gemini-decision-1',
        output_tokens: 0,
        latency_ms: 42,
        answers: {
          document_type: {
            type: 'choice',
            choice: 'invoice',
            confidence: 0.95,
          },
        },
        fallback_trail: ['gemini-decision-1:ok'],
      });

      const result = await service.triageDocument('doc-123', {
        task: 'page_triage',
        context: { ocr_confidence: 0.98 },
      });

      expect(docEngine.decide).toHaveBeenCalledWith({
        task: 'page_triage',
        input_text: 'Page 1 invoice header\n\nPage 2 line items',
        context: {
          document_id: 'doc-123',
          filename: 'invoice.pdf',
          status: 'completed',
          page_count: 2,
          ocr_confidence: 0.98,
        },
      });
      expect(result).toEqual({
        document_id: 'doc-123',
        task: 'page_triage',
        provider: 'gemini-decision-1',
        model: 'gemini-decision-1',
        output_tokens: 0,
        latency_ms: 42,
        answers: {
          document_type: {
            type: 'choice',
            choice: 'invoice',
            confidence: 0.95,
          },
        },
        fallback_trail: ['gemini-decision-1:ok'],
      });
    });

    it('throws NotFoundException if document does not exist', async () => {
      db.queryOne.mockResolvedValueOnce(null);

      await expect(service.triageDocument('missing-id')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws BadRequestException if document has no extracted page text', async () => {
      db.queryOne.mockResolvedValueOnce({
        id: 'doc-empty',
        filename: 'blank.pdf',
        status: 'completed',
        page_count: 0,
      });
      db.query.mockResolvedValueOnce({ rows: [] } as never);

      await expect(service.triageDocument('doc-empty')).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('getDocumentDetail', () => {
    it('surfaces decision_triage cleanly on extracted records', async () => {
      db.queryOne.mockResolvedValueOnce({
        id: 'doc-123',
        filename: 'invoice.pdf',
        status: 'completed',
      });
      db.query
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'rec-1',
              raw_extraction: {
                decision_triage: {
                  provider: 'gemini-decision-1',
                  decision: 'escalate',
                },
              },
            },
            {
              id: 'rec-2',
              raw_extraction: {},
            },
          ],
        } as never)
        .mockResolvedValueOnce({ rows: [] } as never)
        .mockResolvedValueOnce({ rows: [] } as never)
        .mockResolvedValueOnce({ rows: [] } as never);

      const detail = await service.getDocumentDetail('doc-123');

      expect(detail.records[0].decision_triage).toEqual({
        provider: 'gemini-decision-1',
        decision: 'escalate',
      });
      expect(detail.records[1].decision_triage).toBeNull();
    });
  });
});
