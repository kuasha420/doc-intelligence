import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { SearchService, computeRrfScore } from './search.service';

describe('SearchService & RRF', () => {
  let service: SearchService;
  let db: jest.Mocked<
    Pick<DatabaseService, 'query' | 'queryOne' | 'toVectorLiteral'>
  >;
  let docEngine: jest.Mocked<Pick<DocEngineService, 'embed'>>;

  beforeEach(() => {
    db = {
      query: jest.fn(),
      queryOne: jest.fn(),
      toVectorLiteral: jest.fn((vec: number[]) => `[${vec.join(',')}]`),
    };
    docEngine = {
      embed: jest.fn(),
    };
    service = new SearchService(
      db as unknown as DatabaseService,
      docEngine as unknown as DocEngineService,
    );
  });

  it('computes Reciprocal Rank Fusion score with k=60', () => {
    const scoreBoth = computeRrfScore(1, 1);
    expect(scoreBoth).toBeCloseTo(2 / 61, 6);

    const scoreKwOnly = computeRrfScore(1, null);
    expect(scoreKwOnly).toBeCloseTo(1 / 61, 6);
    expect(scoreBoth).toBeGreaterThan(scoreKwOnly);
  });

  it('builds parameterized SQL filters for all supported fields', () => {
    const { whereSql, params } = service.buildFilterSql(
      {
        supplier: 'Acme',
        currency: 'usd',
        status: 'completed',
        needs_review: true,
        date_from: '2026-01-01',
        date_to: '2026-12-31',
        min_total: 100,
        max_total: 5000,
        file_ext: 'pdf',
      },
      3,
    );

    expect(params).toEqual([
      '%acme%',
      'USD',
      'completed',
      true,
      '2026-01-01',
      '2026-12-31',
      100,
      5000,
      '.pdf',
    ]);
    expect(whereSql).toContain('$3');
    expect(whereSql).toContain('$11');
  });

  it('executes hybrid RRF search with pgvector and tsvector', async () => {
    const vec = Array.from({ length: 768 }, () => 0.01);
    docEngine.embed.mockResolvedValueOnce({
      provider: 'gemini',
      model: 'text-embedding-004',
      dimensions: 768,
      embeddings: [vec],
    });
    db.query.mockResolvedValueOnce({
      rows: [
        {
          record_id: 'rec-1',
          document_id: 'doc-1',
          filename: 'invoice.pdf',
          rrf_score: 0.032,
        },
      ],
    } as never);

    const res = await service.search({
      q: 'Acme INV-1001',
      mode: 'hybrid',
      limit: 10,
      offset: 0,
    });

    expect(res.mode).toBe('hybrid');
    expect(res.items).toHaveLength(1);
    const executedSql = db.query.mock.calls[0][0];
    expect(executedSql).toContain('ts_rank_cd');
    expect(executedSql).toContain('similarity');
    expect(executedSql).toContain('<=>');
    expect(executedSql).toContain('1.0 / (60 +');
  });

  it('falls back to keyword mode when embedding fails', async () => {
    docEngine.embed.mockRejectedValueOnce(new Error('doc-engine offline'));
    db.query.mockResolvedValueOnce({ rows: [] } as never);

    const res = await service.search({
      q: 'Acme',
      mode: 'hybrid',
      limit: 10,
      offset: 0,
    });

    expect(res.mode).toBe('keyword');
  });
});
