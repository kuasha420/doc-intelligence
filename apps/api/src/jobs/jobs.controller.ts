import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JobsService } from './jobs.service';

@ApiTags('Jobs')
@ApiBearerAuth()
@Controller('jobs')
export class JobsController {
  constructor(private readonly jobsService: JobsService) {}

  @Get()
  @ApiOperation({ summary: 'List processing jobs' })
  list(
    @Query('status') status?: string,
    @Query('document_id') documentId?: string,
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
    @Query('offset', new ParseIntPipe({ optional: true })) offset?: number,
  ) {
    return this.jobsService.listJobs({ status, documentId, limit, offset });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get processing job by ID' })
  getOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.jobsService.getJob(id);
  }
}
