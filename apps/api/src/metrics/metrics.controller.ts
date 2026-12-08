import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator';
import { MetricsService } from './metrics.service';

@ApiTags('Health & Metrics')
@Controller()
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  @Public()
  @Get('health')
  @ApiOperation({
    summary: 'Health check for PostgreSQL, Redis, and doc-engine',
  })
  health() {
    return this.metricsService.getHealth();
  }

  @ApiBearerAuth()
  @Get('metrics/overview')
  @ApiOperation({
    summary:
      'Aggregated document, record, validation, job, and model routing metrics',
  })
  overview() {
    return this.metricsService.getOverview();
  }
}
