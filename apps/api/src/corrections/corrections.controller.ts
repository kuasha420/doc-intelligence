import {
  Body,
  Controller,
  Get,
  Param,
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
import { CorrectionsService } from './corrections.service';
import { CorrectRecordDto, ListRecordsQueryDto } from './dto/corrections.dto';

@ApiTags('Records & Corrections')
@ApiBearerAuth()
@Controller('records')
export class CorrectionsController {
  constructor(private readonly correctionsService: CorrectionsService) {}

  @Get()
  @ApiOperation({ summary: 'List extracted records with filters' })
  list(@Query() query: ListRecordsQueryDto) {
    return this.correctionsService.listRecords(query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get single extracted record with errors and audit trail' })
  detail(@Param('id', ParseUUIDPipe) id: string) {
    return this.correctionsService.getRecordDetail(id);
  }

  @Patch(':recordId/correct')
  @ApiOperation({
    summary:
      'Apply manual correction(s), write immutable audit row, and re-run validation + embedding',
  })
  correct(
    @Param('recordId', ParseUUIDPipe) recordId: string,
    @Body() dto: CorrectRecordDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.correctionsService.correctRecord(recordId, dto, user?.id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Alias for PATCH /records/:recordId/correct' })
  patchRecord(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CorrectRecordDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.correctionsService.correctRecord(id, dto, user?.id);
  }

  @Post(':id/approve')
  @ApiOperation({ summary: 'Approve a record and resolve its review flag' })
  approve(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.correctionsService.approveRecord(id, user?.id);
  }
}
