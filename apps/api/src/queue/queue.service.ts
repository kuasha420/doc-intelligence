import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';

export interface ProcessDocumentJobPayload {
  documentId: string;
  jobRecordId: string;
  storagePath: string;
  filename: string;
  originalMime: string;
  scope?: 'full' | 'failed_only';
}

export const DOC_PROCESSING_QUEUE = 'doc-processing';
export const DOC_REPROCESS_QUEUE = 'doc-reprocess';

@Injectable()
export class QueueService {
  constructor(
    @InjectQueue(DOC_PROCESSING_QUEUE)
    private readonly processingQueue: Queue<ProcessDocumentJobPayload>,
    @InjectQueue(DOC_REPROCESS_QUEUE)
    private readonly reprocessQueue: Queue<ProcessDocumentJobPayload>,
  ) {}

  async enqueueProcessing(payload: ProcessDocumentJobPayload): Promise<string> {
    const job = await this.processingQueue.add('process-document', payload, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: 200,
      removeOnFail: 500,
    });
    return String(job.id ?? payload.jobRecordId);
  }

  async enqueueReprocess(payload: ProcessDocumentJobPayload): Promise<string> {
    const job = await this.reprocessQueue.add('reprocess-document', payload, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: 200,
      removeOnFail: 500,
    });
    return String(job.id ?? payload.jobRecordId);
  }
}
