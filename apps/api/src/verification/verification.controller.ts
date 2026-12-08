import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AuthenticatedUser,
  CurrentUser,
} from '../common/decorators/current-user.decorator';
import {
  ResolveFindingDto,
  RunReconciliationDto,
} from './dto/verification.dto';
import { VerificationService } from './verification.service';

@ApiTags('Reconciliation')
@ApiBearerAuth()
@Controller('reconciliation')
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}

  @Post('run')
  @ApiOperation({ summary: 'Trigger cross-document reconciliation run' })
  run(
    @Body() dto: RunReconciliationDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.verificationService.runReconciliation(dto, user?.id);
  }

  @Get('runs')
  @ApiOperation({ summary: 'List reconciliation runs' })
  listRuns(
    @Query('limit', new ParseIntPipe({ optional: true })) limit?: number,
    @Query('offset', new ParseIntPipe({ optional: true })) offset?: number,
  ) {
    return this.verificationService.listRuns(limit ?? 20, offset ?? 0);
  }

  @Get('runs/:runId')
  @ApiOperation({ summary: 'Get reconciliation run and its findings' })
  getRun(@Param('runId', ParseUUIDPipe) runId: string) {
    return this.verificationService.getRunDetail(runId);
  }

  @Patch('findings/:id/resolve')
  @ApiOperation({ summary: 'Resolve or annotate a reconciliation finding' })
  resolveFinding(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveFindingDto,
  ) {
    return this.verificationService.resolveFinding(id, dto);
  }
}
