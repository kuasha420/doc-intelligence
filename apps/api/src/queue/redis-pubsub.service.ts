import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Observable, Subject, filter } from 'rxjs';

export type ProgressStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'needs_review'
  | 'failed';

export type ProgressStage =
  | 'queued'
  | 'parsing'
  | 'ocr'
  | 'extracting'
  | 'validating'
  | 'embedding'
  | 'completed'
  | 'failed';

export interface DocumentProgressMetadata {
  extraction_provider?: string;
  extraction_model?: string;
  escalated?: boolean;
  decision_provider?: string;
  [key: string]: unknown;
}

export interface DocumentProgressEvent {
  document_id: string;
  job_id: string;
  status: ProgressStatus;
  stage: ProgressStage;
  progress_pct: number;
  pages_processed: number;
  page_count: number;
  message: string;
  timestamp: string;
  metadata?: DocumentProgressMetadata;
}

@Injectable()
export class RedisPubSubService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisPubSubService.name);
  private pubClient: Redis | null = null;
  private subClient: Redis | null = null;
  private readonly events$ = new Subject<DocumentProgressEvent>();
  private readonly host: string;
  private readonly port: number;

  constructor(private readonly configService: ConfigService) {
    this.host = this.configService.get<string>('REDIS_HOST', 'localhost');
    this.port = Number(this.configService.get<string>('REDIS_PORT', '6381'));
  }

  async onModuleInit(): Promise<void> {
    if (this.configService.get<string>('DISABLE_REDIS_CONNECT') === 'true') {
      return;
    }
    try {
      this.pubClient = new Redis({
        host: this.host,
        port: this.port,
        maxRetriesPerRequest: 2,
        lazyConnect: true,
      });
      this.subClient = new Redis({
        host: this.host,
        port: this.port,
        maxRetriesPerRequest: 2,
        lazyConnect: true,
      });

      this.pubClient.on('error', (err) => {
        this.logger.warn(`Redis pubClient error: ${err.message}`);
      });
      this.subClient.on('error', (err) => {
        this.logger.warn(`Redis subClient error: ${err.message}`);
      });

      await this.pubClient.connect();
      await this.subClient.connect();

      await this.subClient.psubscribe('doc:progress:*');
      this.subClient.on('pmessage', (_pattern, _channel, message) => {
        try {
          const parsed = JSON.parse(message) as DocumentProgressEvent;
          this.events$.next(parsed);
        } catch (err) {
          this.logger.warn(
            `Failed to parse Redis progress event: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    } catch (err) {
      this.logger.warn(
        `Redis Pub/Sub init skipped (Redis unavailable): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.events$.complete();
    await Promise.allSettled([
      this.pubClient?.quit(),
      this.subClient?.quit(),
    ]);
  }

  async publishProgress(event: DocumentProgressEvent): Promise<void> {
    this.events$.next(event);
    if (!this.pubClient || this.pubClient.status !== 'ready') {
      return;
    }
    try {
      await this.pubClient.publish(
        `doc:progress:${event.document_id}`,
        JSON.stringify(event),
      );
    } catch (err) {
      this.logger.warn(
        `Failed to publish progress for ${event.document_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  subscribeDocument(documentId: string): Observable<DocumentProgressEvent> {
    return this.events$
      .asObservable()
      .pipe(filter((ev) => ev.document_id === documentId));
  }

  async healthCheck(): Promise<boolean> {
    if (!this.pubClient) {
      return false;
    }
    try {
      const pong = await this.pubClient.ping();
      return pong === 'PONG';
    } catch {
      return false;
    }
  }
}
