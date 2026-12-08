import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { RedisPubSubService } from '../queue/redis-pubsub.service';
import { MetricsService } from './metrics.service';

describe('MetricsService', () => {
  let service: MetricsService;
  let db: jest.Mocked<Pick<DatabaseService, 'query' | 'queryOne' | 'healthCheck'>>;
  let redisPubSub: jest.Mocked<Pick<RedisPubSubService, 'healthCheck'>>;
  let docEngine: jest.Mocked<Pick<DocEngineService, 'health'>>;

  beforeEach(() => {
    db = {
      query: jest.fn(),
      queryOne: jest.fn(),
      healthCheck: jest.fn(),
    };
    redisPubSub = {
      healthCheck: jest.fn(),
    };
    docEngine = {
      health: jest.fn(),
    };
    service = new MetricsService(
      db as unknown as DatabaseService,
      redisPubSub as unknown as RedisPubSubService,
      docEngine as unknown as DocEngineService,
    );
  });

  it('aggregates model_routing breakdown in getOverview', async () => {
    db.query
      .mockResolvedValueOnce({
        rows: [
          { status: 'completed', count: '10' },
          { status: 'needs_review', count: '2' },
        ],
      } as never)
      .mockResolvedValueOnce({
        rows: [
          { extraction_model: 'gemini-4-hydrogen', count: '7' },
          { extraction_model: 'gemini-4-neon', count: '3' },
          { extraction_model: 'ollama', count: '1' },
          { extraction_model: 'heuristic', count: '1' },
        ],
      } as never)
      .mockResolvedValueOnce({
        rows: [
          { decision_provider: 'gemini-decision-1', count: '8' },
          { decision_provider: 'ollama', count: '2' },
        ],
      } as never);

    db.queryOne
      .mockResolvedValueOnce({
        total_records: '12',
        needs_review_count: '2',
        duplicate_count: '1',
      })
      .mockResolvedValueOnce({
        open_errors: '3',
        resolved_errors: '4',
      })
      .mockResolvedValueOnce({
        total_jobs: '12',
        completed_jobs: '11',
        failed_jobs: '1',
        dead_letter_jobs: '0',
        avg_duration_ms: '1420',
      })
      .mockResolvedValueOnce({
        escalation_count: '3',
      });

    const overview = await service.getOverview();

    expect(overview.model_routing).toEqual({
      by_extraction_model: {
        'gemini-4-hydrogen': 7,
        'gemini-4-neon': 3,
        ollama: 1,
        heuristic: 1,
      },
      escalations: 3,
      by_decision_provider: {
        'gemini-decision-1': 8,
        ollama: 2,
      },
    });
  });

  it('surfaces doc_engine models and fallback_chains in getHealth', async () => {
    db.healthCheck.mockResolvedValueOnce(true);
    redisPubSub.healthCheck.mockResolvedValueOnce(true);
    docEngine.health.mockResolvedValueOnce({
      status: 'ok',
      service: 'doc-engine',
      version: '0.1.0',
      models: {
        gemini_extraction: 'gemini-4-hydrogen',
        gemini_escalation: 'gemini-4-neon',
        gemini_decision: 'gemini-decision-1',
      },
      fallback_chains: {
        llm: ['gemini', 'ollama', 'heuristic'],
        decision: ['gemini-decision-1', 'ollama', 'local-calibrated'],
      },
    });

    const health = await service.getHealth();

    expect(health.status).toBe('ok');
    expect(health.checks.doc_engine.active_models).toEqual({
      gemini_extraction: 'gemini-4-hydrogen',
      gemini_escalation: 'gemini-4-neon',
      gemini_decision: 'gemini-decision-1',
    });
    expect(health.checks.doc_engine.fallback_chains).toEqual({
      llm: ['gemini', 'ollama', 'heuristic'],
      decision: ['gemini-decision-1', 'ollama', 'local-calibrated'],
    });
  });
});
