import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class ListDocumentsQueryDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  status?: string;

  @ApiPropertyOptional({ description: 'File extension filter, e.g. .pdf or pdf' })
  @IsOptional()
  @IsString()
  format?: string;

  @ApiPropertyOptional({ description: 'Search filename' })
  @IsOptional()
  @IsString()
  search?: string;

  @ApiPropertyOptional({ description: 'Alias for search' })
  @IsOptional()
  @IsString()
  q?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }) =>
    value === 'true' ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  needs_manual_review?: boolean;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}

export class ListPagesQueryDto {
  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ default: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}

export class ReprocessDocumentDto {
  @ApiPropertyOptional({ enum: ['full', 'failed_only'], default: 'full' })
  @IsOptional()
  @IsIn(['full', 'failed_only'])
  scope?: 'full' | 'failed_only' = 'full';
}

export class TriageDocumentDto {
  @ApiPropertyOptional({
    description: 'Decision task identifier passed to doc-engine /v1/decide',
    default: 'page_triage',
  })
  @IsOptional()
  @IsString()
  task?: string;

  @ApiPropertyOptional({
    description: 'Optional decision questions passed to doc-engine /v1/decide',
  })
  @IsOptional()
  @IsObject()
  questions?: Record<string, unknown>;

  @ApiPropertyOptional({
    description: 'Optional additional context passed to doc-engine /v1/decide',
  })
  @IsOptional()
  @IsObject()
  context?: Record<string, unknown>;
}
