import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import { AuthController } from '../src/auth/auth.controller';
import { AuthService } from '../src/auth/auth.service';
import { GlobalExceptionFilter } from '../src/common/filters/http-exception.filter';
import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { CorrectionsController } from '../src/corrections/corrections.controller';
import { CorrectionsService } from '../src/corrections/corrections.service';
import { DatabaseService } from '../src/database/database.service';
import { DocEngineService } from '../src/doc-engine/doc-engine.service';
import { DocumentsController } from '../src/documents/documents.controller';
import { DocumentsService } from '../src/documents/documents.service';
import { JobsController } from '../src/jobs/jobs.controller';
import { JobsService } from '../src/jobs/jobs.service';
import { MetricsController } from '../src/metrics/metrics.controller';
import { MetricsService } from '../src/metrics/metrics.service';
import { QueueService } from '../src/queue/queue.service';
import { RedisPubSubService } from '../src/queue/redis-pubsub.service';
import { SearchController } from '../src/search/search.controller';
import { SearchService } from '../src/search/search.service';
import { VerificationController } from '../src/verification/verification.controller';
import { VerificationService } from '../src/verification/verification.service';

describe('Document Intelligence API (e2e hermetic)', () => {
  let app: INestApplication;
  let tmpStorageDir: string;
  let jwtToken: string;

  const mockClient = { query: jest.fn() };
  const mockDb = {
    query: jest.fn(),
    queryOne: jest.fn(),
    withTransaction: jest.fn(async (fn: (c: typeof mockClient) => unknown) =>
      fn(mockClient),
    ),
    toVectorLiteral: jest.fn((v: number[]) => `[${v.join(',')}]`),
    healthCheck: jest.fn().mockResolvedValue(true),
  };

  const mockQueue = {
    enqueueProcessing: jest.fn().mockResolvedValue('bull-job-1'),
    enqueueReprocess: jest.fn().mockResolvedValue('bull-job-2'),
  };

  const mockPubSub = {
    publishProgress: jest.fn().mockResolvedValue(undefined),
    subscribeDocument: jest.fn(),
    healthCheck: jest.fn().mockResolvedValue(true),
  };

  const mockDocEngine = {
    health: jest.fn().mockResolvedValue({ status: 'ok', service: 'doc-engine' }),
    validate: jest.fn().mockResolvedValue({
      document_id: '550e8400-e29b-41d4-a716-446655440000',
      results: [{ record_index: 0, is_valid: true, needs_manual_review: false, errors: [] }],
    }),
    embed: jest.fn().mockResolvedValue({
      provider: 'gemini',
      model: 'text-embedding-004',
      dimensions: 768,
      embeddings: [Array.from({ length: 768 }, () => 0.01)],
    }),
    reconcile: jest.fn().mockResolvedValue({
      summary: {
        total_checked: 1,
        matched_count: 1,
        mismatch_count: 0,
        missing_in_target_count: 0,
        missing_in_source_count: 0,
      },
      findings: [
        {
          source_record_id: '550e8400-e29b-41d4-a716-446655440010',
          target_record_id: '550e8400-e29b-41d4-a716-446655440020',
          match_status: 'matched',
          match_confidence: 0.99,
          discrepancy_details: {},
        },
      ],
    }),
  };

  beforeAll(async () => {
    tmpStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docintel-api-e2e-'));
    process.env['STORAGE_DIR'] = tmpStorageDir;
    process.env['JWT_SECRET'] = 'e2e_test_secret';

    // Seed check returns existing so onModuleInit doesn't fail
    mockDb.queryOne.mockResolvedValue({ id: 'seed-user-id' });

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        JwtModule.register({
          secret: 'e2e_test_secret',
          signOptions: { expiresIn: '1h' },
        }),
      ],
      controllers: [
        AuthController,
        DocumentsController,
        CorrectionsController,
        SearchController,
        VerificationController,
        JobsController,
        MetricsController,
      ],
      providers: [
        AuthService,
        DocumentsService,
        CorrectionsService,
        SearchService,
        VerificationService,
        JobsService,
        MetricsService,
        { provide: DatabaseService, useValue: mockDb },
        { provide: QueueService, useValue: mockQueue },
        { provide: RedisPubSubService, useValue: mockPubSub },
        { provide: DocEngineService, useValue: mockDocEngine },
        { provide: APP_GUARD, useClass: JwtOrApiKeyGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    const jwtSvc = moduleRef.get(JwtService);
    jwtToken = await jwtSvc.signAsync({
      sub: '550e8400-e29b-41d4-a716-446655440099',
      email: 'demo@docintel.local',
      role: 'operator',
    });
  });

  afterAll(async () => {
    await app.close();
    fs.rmSync(tmpStorageDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('GET /api/v1/health returns ok without auth', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/health')
      .expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.checks.postgres.status).toBe('up');
    expect(res.body.checks.redis.status).toBe('up');
    expect(res.body.checks.doc_engine.status).toBe('up');
  });

  it('POST /api/v1/auth/login authenticates and GET /api/v1/auth/me requires JWT', async () => {
    await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401);

    const hash = await bcrypt.hash('DemoPass123!', 4);
    mockDb.queryOne.mockResolvedValueOnce({
      id: '550e8400-e29b-41d4-a716-446655440099',
      email: 'demo@docintel.local',
      password_hash: hash,
      role: 'operator',
      created_at: new Date(),
    });

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'demo@docintel.local', password: 'DemoPass123!' })
      .expect(201);
    expect(loginRes.body.access_token).toBeTruthy();

    mockDb.queryOne.mockResolvedValueOnce({
      id: '550e8400-e29b-41d4-a716-446655440099',
      email: 'demo@docintel.local',
      role: 'operator',
      created_at: new Date(),
    });
    const meRes = await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${jwtToken}`)
      .expect(200);
    expect(meRes.body.email).toBe('demo@docintel.local');
  });

  it('POST /api/v1/documents/upload validates magic bytes and returns 202 Accepted', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${jwtToken}`)
      .attach('files', Buffer.from('not a pdf'), 'spoofed.pdf')
      .expect(400);

    mockClient.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: '550e8400-e29b-41d4-a716-446655440000',
            filename: 'invoice.pdf',
            status: 'queued',
            file_ext: '.pdf',
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: '550e8400-e29b-41d4-a716-446655440001',
            document_id: '550e8400-e29b-41d4-a716-446655440000',
            status: 'queued',
            stage: 'queued',
          },
        ],
      });
    mockDb.query.mockResolvedValueOnce({ rows: [] });

    const uploadRes = await request(app.getHttpServer())
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${jwtToken}`)
      .attach('files', Buffer.from('%PDF-1.7\n%EOF'), 'invoice.pdf')
      .expect(202);

    expect(uploadRes.body.document.status).toBe('queued');
    expect(mockQueue.enqueueProcessing).toHaveBeenCalledTimes(1);
    expect(mockPubSub.publishProgress).toHaveBeenCalledTimes(1);
  });

  it('POST /api/v1/documents/:id/reprocess supports failed_only scope', async () => {
    const docId = '550e8400-e29b-41d4-a716-446655440000';
    mockDb.queryOne.mockResolvedValueOnce({
      id: docId,
      filename: 'invoice.pdf',
      storage_path: '/tmp/invoice.pdf',
      detected_mime: 'application/pdf',
      page_count: 5,
    });
    mockClient.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [{ id: 'job-2', document_id: docId, status: 'queued' }],
      });
    mockDb.query.mockResolvedValueOnce({ rows: [] });

    const res = await request(app.getHttpServer())
      .post(`/api/v1/documents/${docId}/reprocess`)
      .set('Authorization', `Bearer ${jwtToken}`)
      .send({ scope: 'failed_only' })
      .expect(202);

    expect(res.body.scope).toBe('failed_only');
    expect(mockQueue.enqueueReprocess).toHaveBeenCalledTimes(1);
  });

  it('GET /api/v1/search runs hybrid RRF search', async () => {
    mockDb.query.mockResolvedValueOnce({
      rows: [{ record_id: 'rec-1', rrf_score: 0.032 }],
    });

    const res = await request(app.getHttpServer())
      .get('/api/v1/search?q=acme&mode=hybrid')
      .set('Authorization', `Bearer ${jwtToken}`)
      .expect(200);

    expect(res.body.mode).toBe('hybrid');
    expect(res.body.items).toHaveLength(1);
  });

  it('POST /api/v1/reconciliation/run and PATCH finding resolve work', async () => {
    const docA = '550e8400-e29b-41d4-a716-446655440001';
    const docB = '550e8400-e29b-41d4-a716-446655440002';
    const findingId = '550e8400-e29b-41d4-a716-446655440055';

    mockDb.query
      .mockResolvedValueOnce({ rows: [{ id: 'rec-a', total: 100 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'rec-b', total: 100 }] });
    mockClient.query
      .mockResolvedValueOnce({ rows: [{ id: 'run-1', mode: 'PDF_VS_EXCEL' }] })
      .mockResolvedValueOnce({ rows: [{ id: findingId, match_status: 'matched' }] });

    const runRes = await request(app.getHttpServer())
      .post('/api/v1/reconciliation/run')
      .set('Authorization', `Bearer ${jwtToken}`)
      .send({
        mode: 'PDF_VS_EXCEL',
        source_document_ids: [docA],
        target_document_ids: [docB],
      })
      .expect(201);
    expect(runRes.body.run.id).toBe('run-1');

    mockDb.queryOne.mockResolvedValueOnce({
      id: findingId,
      resolved: true,
      resolution_note: 'Confirmed',
    });
    const resolveRes = await request(app.getHttpServer())
      .patch(`/api/v1/reconciliation/findings/${findingId}/resolve`)
      .set('Authorization', `Bearer ${jwtToken}`)
      .send({ resolved: true, resolution_note: 'Confirmed' })
      .expect(200);
    expect(resolveRes.body.finding.resolved).toBe(true);
  });

  it('GET /api/v1/jobs and GET /api/v1/metrics/overview return data', async () => {
    mockDb.queryOne.mockResolvedValueOnce({ total: '1' });
    mockDb.query.mockResolvedValueOnce({ rows: [{ id: 'job-1', status: 'completed' }] });

    const jobsRes = await request(app.getHttpServer())
      .get('/api/v1/jobs')
      .set('Authorization', `Bearer ${jwtToken}`)
      .expect(200);
    expect(jobsRes.body.total).toBe(1);

    mockDb.query
      .mockResolvedValueOnce({ rows: [{ status: 'completed', count: '3' }] })
      .mockResolvedValueOnce({
        rows: [{ extraction_model: 'gemini-4-hydrogen', count: '5' }],
      })
      .mockResolvedValueOnce({
        rows: [{ decision_provider: 'gemini-decision-1', count: '2' }],
      });
    mockDb.queryOne
      .mockResolvedValueOnce({ total_records: '5', needs_review_count: '1', duplicate_count: '0' })
      .mockResolvedValueOnce({ open_errors: '1', resolved_errors: '2' })
      .mockResolvedValueOnce({
        total_jobs: '3',
        completed_jobs: '3',
        failed_jobs: '0',
        dead_letter_jobs: '0',
        avg_duration_ms: '420',
      })
      .mockResolvedValueOnce({ escalation_count: '1' });

    const metricsRes = await request(app.getHttpServer())
      .get('/api/v1/metrics/overview')
      .set('Authorization', `Bearer ${jwtToken}`)
      .expect(200);
    expect(metricsRes.body.documents.total).toBe(3);
    expect(metricsRes.body.jobs.avg_duration_ms).toBe(420);
    expect(metricsRes.body.model_routing).toEqual({
      by_extraction_model: { 'gemini-4-hydrogen': 5 },
      escalations: 1,
      by_decision_provider: { 'gemini-decision-1': 2 },
    });
  });
});
