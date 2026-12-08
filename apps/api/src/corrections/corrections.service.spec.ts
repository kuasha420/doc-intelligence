import { NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { CorrectionsService } from './corrections.service';

describe('CorrectionsService', () => {
  let service: CorrectionsService;
  let mockClient: { query: jest.Mock };
  let db: jest.Mocked<
    Pick<DatabaseService, 'query' | 'queryOne' | 'withTransaction' | 'toVectorLiteral'>
  >;
  let docEngine: jest.Mocked<Pick<DocEngineService, 'validate' | 'embed'>>;

  beforeEach(() => {
    mockClient = { query: jest.fn() };
    db = {
      query: jest.fn(),
      queryOne: jest.fn(),
      toVectorLiteral: jest.fn((v: number[]) => `[${v.join(',')}]`),
      withTransaction: jest.fn(async (fn) => fn(mockClient as never)) as never,
    };
    docEngine = {
      validate: jest.fn(),
      embed: jest.fn(),
    };
    service = new CorrectionsService(
      db as unknown as DatabaseService,
      docEngine as unknown as DocEngineService,
    );
  });

  it('throws NotFoundException when record does not exist', async () => {
    db.queryOne.mockResolvedValueOnce(null);
    await expect(
      service.correctRecord('missing-id', { total: 1100 }),
    ).rejects.toThrow(NotFoundException);
  });

  it('writes manual_corrections audit row, re-validates, and updates record', async () => {
    db.queryOne.mockResolvedValueOnce({
      id: 'rec-1',
      document_id: 'doc-1',
      record_index: 0,
      page_start: 1,
      page_end: 1,
      sheet_name: '',
      invoice_number: 'INV-1001',
      invoice_date: '2026-11-15',
      supplier_name: 'Acme Supplies Ltd.',
      supplier_normalized: 'acme supplies ltd',
      customer_name: 'PSL',
      currency: 'USD',
      subtotal: '1000.0000',
      tax: '100.0000',
      total: '1200.0000',
      line_items: [],
      raw_extraction: {},
      extraction_provider: 'gemini',
      extraction_model: 'gemini-2.5-flash',
      prompt_version: 'v1',
      avg_confidence: 0.9,
      needs_manual_review: true,
      review_status: 'pending',
      is_duplicate: false,
      duplicate_of_record_id: null,
      created_at: new Date(),
      updated_at: new Date(),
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
      embeddings: [Array.from({ length: 768 }, () => 0.02)],
    });

    // Audit insert (total), record update, delete errors, remaining review count, update doc status
    mockClient.query
      .mockResolvedValueOnce({ rows: [{ id: 'corr-1', field_path: 'total' }] })
      .mockResolvedValueOnce({
        rows: [{ id: 'rec-1', total: '1100.0000', needs_manual_review: false }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ cnt: '0' }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await service.correctRecord(
      'rec-1',
      { total: 1100, reason: 'Fixed OCR total' },
      'user-1',
    );

    expect(docEngine.validate).toHaveBeenCalledTimes(1);
    expect(docEngine.embed).toHaveBeenCalledTimes(1);
    expect(res.corrections).toHaveLength(1);
    expect(res.validation_errors).toHaveLength(0);
    expect(res.record.needs_manual_review).toBe(false);
  });
});
