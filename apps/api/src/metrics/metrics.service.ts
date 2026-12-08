import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { RedisPubSubService } from '../queue/redis-pubsub.service';

@Injectable()
export class MetricsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly redisPubSub: RedisPubSubService,
    private readonly docEngine: DocEngineService,
  ) {}

  async getHealth() {
    const [postgresOk, redisOk, docEngineHealth] = await Promise.all([
      this.db.healthCheck(),
      this.redisPubSub.healthCheck(),
      this.docEngine.health(),
    ]);

    const docEngineOk = docEngineHealth?.status === 'ok';
    const allHealthy = postgresOk && redisOk && docEngineOk;

    return {
      status: allHealthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      checks: {
        postgres: { status: postgresOk ? 'up' : 'down' },
        redis: { status: redisOk ? 'up' : 'down' },
        doc_engine: {
          status: docEngineOk ? 'up' : 'down',
          active_models:
            docEngineHealth?.models ?? docEngineHealth?.active_models ?? null,
          fallback_chains: docEngineHealth?.fallback_chains ?? null,
          details: docEngineHealth,
        },
      },
    };
  }

  async getOverview() {
    const [
      docStats,
      recordStats,
      errorStats,
      jobStats,
      modelStats,
      escalationStats,
      decisionProviderStats,
    ] = await Promise.all([
      this.db.query<{ status: string; count: string }>(`
        SELECT status, COUNT(*)::text AS count
        FROM documents
        GROUP BY status
      `),
      this.db.queryOne<{
        total_records: string;
        needs_review_count: string;
        duplicate_count: string;
      }>(`
        SELECT
          COUNT(*)::text AS total_records,
          COUNT(*) FILTER (WHERE needs_manual_review = TRUE)::text AS needs_review_count,
          COUNT(*) FILTER (WHERE is_duplicate = TRUE)::text AS duplicate_count
        FROM extracted_records
      `),
      this.db.queryOne<{
        open_errors: string;
        resolved_errors: string;
      }>(`
        SELECT
          COUNT(*) FILTER (WHERE resolved = FALSE)::text AS open_errors,
          COUNT(*) FILTER (WHERE resolved = TRUE)::text AS resolved_errors
        FROM validation_errors
      `),
      this.db.queryOne<{
        total_jobs: string;
        completed_jobs: string;
        failed_jobs: string;
        dead_letter_jobs: string;
        avg_duration_ms: string | null;
      }>(`
        SELECT
          COUNT(*)::text AS total_jobs,
          COUNT(*) FILTER (WHERE status = 'completed')::text AS completed_jobs,
          COUNT(*) FILTER (WHERE status = 'failed')::text AS failed_jobs,
          COUNT(*) FILTER (WHERE status = 'dead_letter')::text AS dead_letter_jobs,
          ROUND(AVG(duration_ms))::text AS avg_duration_ms
        FROM processing_jobs
      `),
      this.db.query<{ extraction_model: string; count: string }>(`
        SELECT
          COALESCE(NULLIF(extraction_model, ''), 'unknown') AS extraction_model,
          COUNT(*)::text AS count
        FROM extracted_records
        GROUP BY COALESCE(NULLIF(extraction_model, ''), 'unknown')
      `),
      this.db.queryOne<{ escalation_count: string }>(`
        SELECT
          COUNT(*) FILTER (
            WHERE LOWER(COALESCE(raw_extraction->>'escalated', '')) = 'true'
               OR LOWER(COALESCE(raw_extraction->'decision_triage'->>'escalated', '')) = 'true'
          )::text AS escalation_count
        FROM extracted_records
      `),
      this.db.query<{ decision_provider: string; count: string }>(`
        SELECT provider AS decision_provider, COUNT(*)::text AS count
        FROM (
          SELECT COALESCE(
            NULLIF(raw_extraction->>'decision_provider', ''),
            NULLIF(raw_extraction->'decision_triage'->>'provider', ''),
            NULLIF(raw_extraction->'decision_triage'->>'decision_provider', '')
          ) AS provider
          FROM extracted_records
        ) sub
        WHERE provider IS NOT NULL
        GROUP BY provider
      `),
    ]);

    const documentsByStatus: Record<string, number> = {};
    let totalDocuments = 0;
    for (const row of docStats.rows) {
      const cnt = Number(row.count);
      documentsByStatus[row.status] = cnt;
      totalDocuments += cnt;
    }

    const byExtractionModel: Record<string, number> = {};
    for (const row of modelStats?.rows ?? []) {
      byExtractionModel[row.extraction_model] = Number(row.count);
    }

    const byDecisionProvider: Record<string, number> = {};
    for (const row of decisionProviderStats?.rows ?? []) {
      byDecisionProvider[row.decision_provider] = Number(row.count);
    }

    return {
      documents: {
        total: totalDocuments,
        by_status: documentsByStatus,
      },
      records: {
        total: Number(recordStats?.total_records ?? 0),
        needs_manual_review: Number(recordStats?.needs_review_count ?? 0),
        duplicates: Number(recordStats?.duplicate_count ?? 0),
      },
      validation_errors: {
        open: Number(errorStats?.open_errors ?? 0),
        resolved: Number(errorStats?.resolved_errors ?? 0),
      },
      jobs: {
        total: Number(jobStats?.total_jobs ?? 0),
        completed: Number(jobStats?.completed_jobs ?? 0),
        failed: Number(jobStats?.failed_jobs ?? 0),
        dead_letter: Number(jobStats?.dead_letter_jobs ?? 0),
        avg_duration_ms: jobStats?.avg_duration_ms
          ? Number(jobStats.avg_duration_ms)
          : null,
      },
      model_routing: {
        by_extraction_model: byExtractionModel,
        escalations: Number(escalationStats?.escalation_count ?? 0),
        by_decision_provider: byDecisionProvider,
      },
    };
  }
}
