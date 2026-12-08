import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';

export class ReconciliationTolerancesDto {
  @ApiPropertyOptional({ default: 0.01 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  amount_abs?: number = 0.01;

  @ApiPropertyOptional({ default: 7 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  date_days?: number = 7;
}

export class RunReconciliationDto {
  @ApiProperty({
    enum: ['PDF_VS_PDF', 'PDF_VS_EXCEL', 'invoice_vs_statement'],
    example: 'PDF_VS_EXCEL',
  })
  @IsString()
  @IsIn(['PDF_VS_PDF', 'PDF_VS_EXCEL', 'invoice_vs_statement'])
  mode!: string;

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  source_document_ids!: string[];

  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('4', { each: true })
  target_document_ids!: string[];

  @ApiPropertyOptional({ type: ReconciliationTolerancesDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ReconciliationTolerancesDto)
  tolerances?: ReconciliationTolerancesDto;
}

export class ResolveFindingDto {
  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  resolved?: boolean = true;

  @ApiPropertyOptional({ example: 'Verified bank fee adjustment of $1.50' })
  @IsOptional()
  @IsString()
  resolution_note?: string;
}
