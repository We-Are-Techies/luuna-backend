import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { SearchService } from '../src/modules/search/search.service';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['log', 'warn', 'error'],
  });

  try {
    const searchService = app.get(SearchService);
    const result = await searchService.reindexAll();
    console.log(
      `Reindex complete: ${result.indexed} products indexed in ${result.durationMs}ms.`,
    );
  } finally {
    await app.close();
  }
}

void bootstrap();
