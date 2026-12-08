import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { DocEngineService } from '../doc-engine/doc-engine.service';
import { SearchQueryDto } from './dto/search.dto';

export interface SearchHit {
  record_id: string;
  document_id: string;
  filename: string;
  file_ext: string;
  document_status: string;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  supplier_normalized: string | null;
  currency: string | null;
  total: string | number | null;
  needs_manual_review: boolean;
  review_status: string;
  keyword_score: number;
  semantic_score: number;
  rrf_score: number;
}

export const RRF_K = 60;

export function computeRrfScore(
  keywordRank: number | null | undefined,
  semanticRank: number | null | undefined,
  k = RRF_K,
): number {
  const kw = keywordRank && keywordRank > 0 ? 1 / (k + keywordRank) : 0;
  const sem = semanticRank && semanticRank > 0 ? 1 / (k + semanticRank) : 0;
  return kw + sem;
}

@Injectable()
export class SearchService {
  private readonly logger = new Logger(SearchService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly docEngine: DocEngineService,
  ) {}

  buildFilterSql(query: SearchQueryDto, startParamIndex = 1): {
    whereSql: string;
    params: unknown[];
  } {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = startParamIndex;

    if (query.supplier) {
      params.push(`%${query.supplier.trim().toLowerCase()}%`);
      conditions.push(
        `(LOWER(er.supplier_name) LIKE $${idx} OR er.supplier_normalized LIKE $${idx})`,
      );
      idx++;
    }
    if (query.currency) {
      params.push(query.currency.trim().toUpperCase());
      conditions.push(`UPPER(er.currency) = $${idx}`);
      idx++;
    }
    if (query.status) {
      params.push(query.status.trim());
      conditions.push(`d.status = $${idx}`);
      idx++;
    }
    if (typeof query.needs_review === 'boolean') {
      params.push(query.needs_review);
      conditions.push(`er.needs_manual_review = $${idx}`);
      idx++;
    }
    if (query.date_from) {
      params.push(query.date_from);
      conditions.push(`er.invoice_date >= $${idx}::date`);
      idx++;
    }
    if (query.date_to) {
      params.push(query.date_to);
      conditions.push(`er.invoice_date <= $${idx}::date`);
      idx++;
    }
    if (query.min_total !== undefined) {
      params.push(query.min_total);
      conditions.push(`er.total >= $${idx}`);
      idx++;
    }
    if (query.max_total !== undefined) {
      params.push(query.max_total);
      conditions.push(`er.total <= $${idx}`);
      idx++;
    }
    if (query.file_ext) {
      const ext = query.file_ext.startsWith('.')
        ? query.file_ext.toLowerCase()
        : `.${query.file_ext.toLowerCase()}`;
      params.push(ext);
      conditions.push(`LOWER(d.file_ext) = $${idx}`);
      idx++;
    }

    return {
      whereSql: conditions.length > 0 ? conditions.join(' AND ') : 'TRUE',
      params,
    };
  }

  async search(query: SearchQueryDto) {
    const q = query.q?.trim() ?? '';
    const mode = query.mode ?? 'hybrid';
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;

    // Filter-only fallback when q is empty
    if (!q) {
      const { whereSql, params } = this.buildFilterSql(query, 1);
      const countRes = await this.db.queryOne<{ total: string }>(
        `SELECT COUNT(*)::text AS total
         FROM extracted_records er
         JOIN documents d ON d.id = er.document_id
         WHERE ${whereSql}`,
        params,
      );
      const rows = await this.db.query<SearchHit>(
        `SELECT er.id AS record_id, er.document_id, d.filename, d.file_ext,
                d.status AS document_status, er.invoice_number, er.invoice_date,
                er.supplier_name, er.supplier_normalized, er.currency, er.total,
                er.needs_manual_review, er.review_status,
                0::double precision AS keyword_score,
                0::double precision AS semantic_score,
                0::double precision AS rrf_score
         FROM extracted_records er
         JOIN documents d ON d.id = er.document_id
         WHERE ${whereSql}
         ORDER BY er.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
      );
      return {
        mode,
        query: q,
        total: Number(countRes?.total ?? 0),
        limit,
        offset,
        items: rows.rows,
      };
    }

    let queryVectorLiteral: string | null = null;
    if (mode === 'semantic' || mode === 'hybrid') {
      try {
        const embedRes = await this.docEngine.embed([q], 'retrieval_query');
        const vec = embedRes.embeddings?.[0];
        if (vec && vec.length === 768) {
          queryVectorLiteral = this.db.toVectorLiteral(vec);
        }
      } catch (err) {
        this.logger.warn(
          `Query embedding failed, falling back to keyword ranking: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const effectiveMode =
      mode === 'semantic' && !queryVectorLiteral
        ? 'keyword'
        : mode === 'hybrid' && !queryVectorLiteral
          ? 'keyword'
          : mode;

    if (effectiveMode === 'keyword') {
      const { whereSql, params } = this.buildFilterSql(query, 2);
      const allParams = [q, ...params];
      const sql = `
        WITH scored AS (
          SELECT er.id AS record_id, er.document_id, d.filename, d.file_ext,
                 d.status AS document_status, er.invoice_number, er.invoice_date,
                 er.supplier_name, er.supplier_normalized, er.currency, er.total,
                 er.needs_manual_review, er.review_status,
                 (
                   COALESCE(ts_rank_cd(er.search_tsv, websearch_to_tsquery('english', $1)), 0)
                   + COALESCE(similarity(COALESCE(er.supplier_normalized, ''), LOWER($1)), 0)
                 )::double precision AS keyword_score,
                 0::double precision AS semantic_score
          FROM extracted_records er
          JOIN documents d ON d.id = er.document_id
          WHERE ${whereSql}
            AND (
              er.search_tsv @@ websearch_to_tsquery('english', $1)
              OR er.supplier_normalized % LOWER($1)
              OR er.invoice_number ILIKE '%' || $1 || '%'
              OR d.filename ILIKE '%' || $1 || '%'
            )
        ),
        ranked AS (
          SELECT *,
                 (1.0 / (${RRF_K} + ROW_NUMBER() OVER (ORDER BY keyword_score DESC)))::double precision AS rrf_score
          FROM scored
        )
        SELECT * FROM ranked
        ORDER BY rrf_score DESC, keyword_score DESC
        LIMIT $${allParams.length + 1} OFFSET $${allParams.length + 2}
      `;
      const res = await this.db.query<SearchHit>(sql, [
        ...allParams,
        limit,
        offset,
      ]);
      return {
        mode: effectiveMode,
        query: q,
        total: res.rows.length,
        limit,
        offset,
        items: res.rows,
      };
    }

    if (effectiveMode === 'semantic') {
      const { whereSql, params } = this.buildFilterSql(query, 2);
      const allParams = [queryVectorLiteral, ...params];
      const sql = `
        WITH scored AS (
          SELECT er.id AS record_id, er.document_id, d.filename, d.file_ext,
                 d.status AS document_status, er.invoice_number, er.invoice_date,
                 er.supplier_name, er.supplier_normalized, er.currency, er.total,
                 er.needs_manual_review, er.review_status,
                 0::double precision AS keyword_score,
                 (1.0 - (er.embedding <=> $1::vector))::double precision AS semantic_score
          FROM extracted_records er
          JOIN documents d ON d.id = er.document_id
          WHERE ${whereSql} AND er.embedding IS NOT NULL
        ),
        ranked AS (
          SELECT *,
                 (1.0 / (${RRF_K} + ROW_NUMBER() OVER (ORDER BY semantic_score DESC)))::double precision AS rrf_score
          FROM scored
        )
        SELECT * FROM ranked
        ORDER BY rrf_score DESC, semantic_score DESC
        LIMIT $${allParams.length + 1} OFFSET $${allParams.length + 2}
      `;
      const res = await this.db.query<SearchHit>(sql, [
        ...allParams,
        limit,
        offset,
      ]);
      return {
        mode: effectiveMode,
        query: q,
        total: res.rows.length,
        limit,
        offset,
        items: res.rows,
      };
    }

    // Hybrid RRF (k=60): ts_rank_cd + pg_trgm similarity + pgvector <=>
    const { whereSql, params } = this.buildFilterSql(query, 3);
    const allParams = [q, queryVectorLiteral, ...params];
    const sql = `
      WITH filtered AS (
        SELECT er.id AS record_id, er.document_id, d.filename, d.file_ext,
               d.status AS document_status, er.invoice_number, er.invoice_date,
               er.supplier_name, er.supplier_normalized, er.currency, er.total,
               er.needs_manual_review, er.review_status,
               er.search_tsv, er.embedding
        FROM extracted_records er
        JOIN documents d ON d.id = er.document_id
        WHERE ${whereSql}
      ),
      kw AS (
        SELECT record_id,
               (
                 COALESCE(ts_rank_cd(search_tsv, websearch_to_tsquery('english', $1)), 0)
                 + COALESCE(similarity(COALESCE(supplier_normalized, ''), LOWER($1)), 0)
               )::double precision AS keyword_score,
               ROW_NUMBER() OVER (
                 ORDER BY (
                   COALESCE(ts_rank_cd(search_tsv, websearch_to_tsquery('english', $1)), 0)
                   + COALESCE(similarity(COALESCE(supplier_normalized, ''), LOWER($1)), 0)
                 ) DESC
               ) AS kw_rank
        FROM filtered
        WHERE search_tsv @@ websearch_to_tsquery('english', $1)
           OR supplier_normalized % LOWER($1)
           OR invoice_number ILIKE '%' || $1 || '%'
           OR filename ILIKE '%' || $1 || '%'
        LIMIT 100
      ),
      sem AS (
        SELECT record_id,
               (1.0 - (embedding <=> $2::vector))::double precision AS semantic_score,
               ROW_NUMBER() OVER (ORDER BY (embedding <=> $2::vector) ASC) AS sem_rank
        FROM filtered
        WHERE embedding IS NOT NULL
        LIMIT 100
      ),
      fused AS (
        SELECT f.record_id, f.document_id, f.filename, f.file_ext,
               f.document_status, f.invoice_number, f.invoice_date,
               f.supplier_name, f.supplier_normalized, f.currency, f.total,
               f.needs_manual_review, f.review_status,
               COALESCE(kw.keyword_score, 0)::double precision AS keyword_score,
               COALESCE(sem.semantic_score, 0)::double precision AS semantic_score,
               (
                 COALESCE(1.0 / (${RRF_K} + kw.kw_rank), 0)
                 + COALESCE(1.0 / (${RRF_K} + sem.sem_rank), 0)
               )::double precision AS rrf_score
        FROM filtered f
        LEFT JOIN kw ON kw.record_id = f.record_id
        LEFT JOIN sem ON sem.record_id = f.record_id
        WHERE kw.record_id IS NOT NULL OR sem.record_id IS NOT NULL
      )
      SELECT * FROM fused
      ORDER BY rrf_score DESC, keyword_score DESC, semantic_score DESC
      LIMIT $${allParams.length + 1} OFFSET $${allParams.length + 2}
    `;

    const res = await this.db.query<SearchHit>(sql, [
      ...allParams,
      limit,
      offset,
    ]);

    return {
      mode: 'hybrid',
      query: q,
      total: res.rows.length,
      limit,
      offset,
      items: res.rows,
    };
  }
}
