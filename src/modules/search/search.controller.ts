import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SearchProductsQueryDto } from './dto/search-products.dto';
import { SearchService } from './search.service';

@ApiTags('Product Search')
@SkipThrottle()
@Controller('products/search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  @ApiOperation({
    summary: 'Search active storefront products and matching categories',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Matching products and category suggestions.',
  })
  search(@Query() query: SearchProductsQueryDto) {
    return this.searchService.searchProducts(query);
  }

  @Post('reindex')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('Admin')
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Trigger full bulk reindex of active products into Typesense',
  })
  @ApiResponse({
    status: HttpStatus.OK,
    description: 'Bulk reindex completed.',
  })
  reindex() {
    return this.searchService.reindexAll();
  }
}
