import { Injectable, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

@Injectable()
export class JobsService {
  constructor(private readonly db: DatabaseService) {}

  async listJobs(params: {
    status?: string;
    documentId?: string;
    limit?: number;
    offset?: number;
  }) {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (params.status) {
      values.push(params.status);
      conditions.push(`pj.status = $${values.length}`);
    }
    if (params.documentId) {
      values.push(params.documentId);
      conditions.push(`pj.document_id = $${values.length}`);
    }

    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    const offset = Math.max(params.offset ?? 0, 0);

    const countRes = await this.db.queryOne<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM processing_jobs pj ${where}`,
      values,
    );

    const rowsRes = await this.db.query(
      `SELECT pj.*, d.filename
       FROM processing_jobs pj
       JOIN documents d ON d.id = pj.document_id
       ${where}
       ORDER BY pj.created_at DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset],
    );

    return {
      total: Number(countRes?.total ?? 0),
      limit,
      offset,
      items: rowsRes.rows,
    };
  }

  async getJob(id: string) {
    const job = await this.db.queryOne(
      `SELECT pj.*, d.filename
       FROM processing_jobs pj
       JOIN documents d ON d.id = pj.document_id
       WHERE pj.id = $1
       LIMIT 1`,
      [id],
    );
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    return job;
  }
}
