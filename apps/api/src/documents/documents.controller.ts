import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  MessageEvent,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  Sse,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import * as fs from 'fs';
import { diskStorage } from 'multer';
import * as path from 'path';
import { Observable, concat, from, map } from 'rxjs';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import { RedisPubSubService } from '../queue/redis-pubsub.service';
import { DocumentsService } from './documents.service';
import {
  ListDocumentsQueryDto,
  ListPagesQueryDto,
  ReprocessDocumentDto,
  TriageDocumentDto,
} from './dto/documents.dto';

function resolveUploadTmpDir(): string {
  const storageDir = path.resolve(
    process.env['STORAGE_DIR'] || './storage/uploads',
  );
  const tmpDir = path.join(storageDir, '_tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  return tmpDir;
}

@ApiTags('Documents')
@ApiBearerAuth()
@Controller('documents')
export class DocumentsController {
  constructor(
    private readonly documentsService: DocumentsService,
    private readonly pubsub: RedisPubSubService,
  ) {}

  @Post('upload')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Upload one or more documents for processing' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
        },
      },
    },
  })
  @UseInterceptors(
    AnyFilesInterceptor({
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          cb(null, resolveUploadTmpDir());
        },
        filename: (_req, file, cb) => {
          const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
          cb(null, `${unique}-${path.basename(file.originalname)}`);
        },
      }),
      limits: {
        fileSize: 100 * 1024 * 1024, // 100MB per file
        files: 20,
      },
    }),
  )
  upload(
    @UploadedFiles() files: Express.Multer.File[],
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.documentsService.uploadFiles(files, user?.id);
  }

  @Get()
  @ApiOperation({ summary: 'List documents with pagination and filters' })
  list(@Query() query: ListDocumentsQueryDto) {
    return this.documentsService.listDocuments(query);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'Get document metadata, extracted records, validation errors, corrections, and job history',
  })
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.documentsService.getDocumentDetail(id);
  }

  @Get(':id/status')
  @ApiOperation({ summary: 'Get lightweight document status and progress' })
  status(@Param('id', ParseUUIDPipe) id: string) {
    return this.documentsService.getDocumentStatus(id);
  }

  @Sse(':id/events')
  @ApiOperation({
    summary: 'Subscribe to real-time document processing progress via SSE',
  })
  events(
    @Param('id', ParseUUIDPipe) id: string,
  ): Observable<MessageEvent> {
    const initial$ = from(this.documentsService.getInitialProgressEvent(id));
    const live$ = this.pubsub.subscribeDocument(id);
    return concat(initial$, live$).pipe(
      map((event) => ({
        type: 'progress',
        data: event,
      })),
    );
  }

  @Get(':id/file')
  @ApiOperation({ summary: 'Stream original uploaded document file' })
  async streamFile(
    @Param('id', ParseUUIDPipe) id: string,
    @Res() res: Response,
  ) {
    const info = await this.documentsService.getDocumentFileInfo(id);
    res.setHeader('Content-Type', info.mimeType);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(info.filename)}"`,
    );
    fs.createReadStream(info.storagePath).pipe(res);
  }

  @Get(':id/pages')
  @ApiOperation({ summary: 'Get paginated parsed pages for a document' })
  pages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListPagesQueryDto,
  ) {
    return this.documentsService.getDocumentPages(id, query);
  }

  @Post(':id/reprocess')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Re-enqueue a document for full or failed-only processing' })
  reprocess(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReprocessDocumentDto,
  ) {
    return this.documentsService.reprocessDocument(id, dto.scope ?? 'full');
  }

  @Post(':id/triage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Run on-demand document triage via doc-engine /v1/decide',
  })
  triage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: TriageDocumentDto,
  ) {
    return this.documentsService.triageDocument(id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a document and its stored file' })
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.documentsService.deleteDocument(id);
  }
}
