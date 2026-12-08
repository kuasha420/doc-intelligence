import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import {
  DocProcessingProcessor,
  DocReprocessProcessor,
  DocumentPipelineRunner,
} from './doc-processing.processor';
import {
  DOC_PROCESSING_QUEUE,
  DOC_REPROCESS_QUEUE,
  QueueService,
} from './queue.service';
import { RedisPubSubService } from './redis-pubsub.service';

@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          host: config.get<string>('REDIS_HOST', 'localhost'),
          port: Number(config.get<string>('REDIS_PORT', '6381')),
          maxRetriesPerRequest: null,
        },
      }),
    }),
    BullModule.registerQueue(
      { name: DOC_PROCESSING_QUEUE },
      { name: DOC_REPROCESS_QUEUE },
    ),
  ],
  providers: [
    RedisPubSubService,
    QueueService,
    DocumentPipelineRunner,
    DocProcessingProcessor,
    DocReprocessProcessor,
  ],
  exports: [RedisPubSubService, QueueService],
})
export class QueueModule {}
