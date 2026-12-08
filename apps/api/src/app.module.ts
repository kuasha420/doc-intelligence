import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthModule } from './auth/auth.module';
import { JwtOrApiKeyGuard } from './common/guards/jwt-or-api-key.guard';
import { CorrectionsModule } from './corrections/corrections.module';
import { DatabaseModule } from './database/database.module';
import { DocEngineModule } from './doc-engine/doc-engine.module';
import { DocumentsModule } from './documents/documents.module';
import { JobsModule } from './jobs/jobs.module';
import { MetricsModule } from './metrics/metrics.module';
import { QueueModule } from './queue/queue.module';
import { SearchModule } from './search/search.module';
import { VerificationModule } from './verification/verification.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env', '../../.env'],
    }),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 120,
      },
    ]),
    DatabaseModule,
    DocEngineModule,
    QueueModule,
    AuthModule,
    DocumentsModule,
    CorrectionsModule,
    SearchModule,
    VerificationModule,
    JobsModule,
    MetricsModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtOrApiKeyGuard,
    },
  ],
})
export class AppModule {}
