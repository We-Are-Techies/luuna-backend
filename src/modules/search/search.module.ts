import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';
import { TypesenseClient } from './typesense.client';

@Module({
  imports: [PrismaModule],
  controllers: [SearchController],
  providers: [TypesenseClient, SearchService],
  exports: [SearchService, TypesenseClient],
})
export class SearchModule {}
