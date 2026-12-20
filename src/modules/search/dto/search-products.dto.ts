import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export const SEARCH_SORT_OPTIONS = [
  'relevance',
  'price_asc',
  'price_desc',
  'newest',
] as const;

export type SearchSortOption = (typeof SEARCH_SORT_OPTIONS)[number];

export class SearchProductsQueryDto {
  @ApiProperty({
    example: 'batman',
    description: 'Search query (minimum 2 characters)',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MinLength(2, { message: 'Search query must be at least 2 characters' })
  @MaxLength(120, { message: 'Search query must not exceed 120 characters' })
  q: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  page?: number = 1;

  @ApiPropertyOptional({ example: 12, default: 12 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(48)
  limit?: number = 12;

  @ApiPropertyOptional({ example: 'dc' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(100)
  category?: string;

  @ApiPropertyOptional({ enum: SEARCH_SORT_OPTIONS, default: 'relevance' })
  @IsOptional()
  @IsIn(SEARCH_SORT_OPTIONS)
  sort?: SearchSortOption = 'relevance';

  @ApiPropertyOptional({ example: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  minPrice?: number;

  @ApiPropertyOptional({ example: 5000 })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  maxPrice?: number;
}
