import {
  BadRequestException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { TypesenseClient, TypesenseRequestError } from './typesense.client';
import type { SearchProductsQueryDto } from './dto/search-products.dto';
import type {
  CategorySuggestionItem,
  ProductSearchDocument,
  ProductSearchResponse,
  ProductSearchResultItem,
  SearchProductCategoryRef,
  TypesenseCollectionSchema,
} from './search.types';

const BATCH_SIZE = 250;

export function buildProductCollectionSchema(
  collectionName: string,
): TypesenseCollectionSchema {
  return {
    name: collectionName,
    fields: [
      { name: 'id', type: 'string' },
      { name: 'name', type: 'string', infix: true },
      { name: 'slug', type: 'string', index: false },
      { name: 'thumbnail', type: 'string', optional: true, index: false },
      { name: 'price', type: 'float', sort: true },
      { name: 'basePrice', type: 'float', optional: true, index: false },
      { name: 'adultcontent', type: 'bool', optional: true, index: false },
      { name: 'isActive', type: 'bool', facet: true },
      { name: 'category', type: 'string', optional: true, facet: true },
      { name: 'categorySlug', type: 'string', optional: true, facet: true },
      { name: 'categoryId', type: 'string', optional: true, index: false },
      { name: 'categories', type: 'string[]', optional: true, facet: true },
      { name: 'categoryRefs', type: 'string[]', optional: true, index: false },
      { name: 'brand', type: 'string', optional: true, facet: true },
      { name: 'tags', type: 'string[]', optional: true },
      { name: 'popularity', type: 'float', sort: true },
      { name: 'createdAt', type: 'int64', sort: true },
    ],
    default_sorting_field: 'popularity',
  };
}

@Injectable()
export class SearchService implements OnModuleInit {
  private readonly logger = new Logger(SearchService.name);
  private readonly collectionName: string;
  private readonly fallbackEnabled: boolean;
  private readonly categoryCache = new Map<string, SearchProductCategoryRef>();
  private fallbackDocs = new Map<string, ProductSearchDocument>();
  private fallbackLoadedAt = 0;
  private fallbackLoadPromise: Promise<void> | null = null;
  private typesenseCircuitOpenUntil = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storageService: StorageService,
    private readonly configService: ConfigService,
    private readonly typesense: TypesenseClient,
  ) {
    this.collectionName =
      this.configService.get<string>('typesense.collectionName') || 'products';
    this.fallbackEnabled =
      this.configService.get<boolean>('typesense.fallbackEnabled') ??
      process.env.NODE_ENV !== 'production';
  }

  onModuleInit() {
    if (!this.typesense.isConfigured()) {
      this.logger.warn(
        'Typesense is disabled or TYPESENSE_API_KEY is missing; skipping search index initialization.',
      );
      return;
    }

    // Non-blocking initialization so application boot is never delayed
    void this.initializeIndex().catch((err: unknown) => {
      this.logger.error(
        'Failed to initialize Typesense search index on startup',
        err instanceof Error ? err.stack : String(err),
      );
    });
  }

  private async initializeIndex(): Promise<void> {
    const schema = buildProductCollectionSchema(this.collectionName);
    await this.typesense.ensureCollection(schema);
    const info = await this.typesense.getCollectionInfo(this.collectionName);
    if (info && info.num_documents === 0) {
      this.logger.log(
        `Typesense collection "${this.collectionName}" is empty. Starting initial bulk index...`,
      );
      const result = await this.reindexAll();
      this.logger.log(
        `Initial bulk indexing complete: ${result.indexed} products indexed in ${result.durationMs}ms.`,
      );
    }
  }

  private resolveUrl(value: string | null | undefined): string {
    if (!value) return '';
    if (
      value.startsWith('http://') ||
      value.startsWith('https://') ||
      value.startsWith('data:image/')
    ) {
      return value;
    }
    return this.storageService.generatePublicUrl(value);
  }

  private mapProductToDocument(product: {
    id: string;
    name: string;
    slug: string;
    finalPrice: { toNumber(): number } | number;
    basePrice: { toNumber(): number } | number;
    adultcontent: boolean;
    rating: number;
    createdAt: Date;
    deletedAt: Date | null;
    status: { slug: string } | null;
    brand: { name: string; status: boolean } | null;
    productCategories: Array<{
      category: {
        id: string;
        name: string;
        slug: string;
        status: boolean;
        isDeleted: boolean;
      };
    }>;
    images: Array<{
      displayUrl: string;
      imageUrl: string | null;
      originalUrl: string;
    }>;
    keywords: Array<{ keyword: string }>;
  }): ProductSearchDocument | null {
    if (product.deletedAt !== null || product.status?.slug !== 'active') {
      return null;
    }

    const activeCategories = product.productCategories
      .map((pc) => pc.category)
      .filter((cat) => cat && cat.status && !cat.isDeleted);

    const primaryCategory = activeCategories[0] ?? null;

    for (const cat of activeCategories) {
      this.categoryCache.set(cat.name.toLowerCase(), {
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
      });
    }

    const firstImage = product.images[0];
    const rawThumbnail =
      firstImage?.displayUrl ||
      firstImage?.imageUrl ||
      firstImage?.originalUrl ||
      '';

    const price =
      typeof product.finalPrice === 'number'
        ? product.finalPrice
        : product.finalPrice.toNumber();
    const basePrice =
      typeof product.basePrice === 'number'
        ? product.basePrice
        : product.basePrice.toNumber();

    return {
      id: product.id,
      name: product.name,
      slug: product.slug,
      thumbnail: this.resolveUrl(rawThumbnail),
      price,
      basePrice,
      adultcontent: Boolean(product.adultcontent),
      isActive: true,
      category: primaryCategory?.name ?? '',
      categorySlug: primaryCategory?.slug ?? '',
      categoryId: primaryCategory?.id ?? '',
      categories: activeCategories.map((c) => c.name),
      categoryRefs: activeCategories.map((c) => `${c.id}|${c.name}|${c.slug}`),
      brand: product.brand?.status ? product.brand.name : '',
      tags: product.keywords.map((k) => k.keyword).filter(Boolean),
      popularity: Number(product.rating || 0),
      createdAt: product.createdAt.getTime(),
    };
  }

  private get productIndexSelect() {
    return {
      id: true,
      name: true,
      slug: true,
      finalPrice: true,
      basePrice: true,
      adultcontent: true,
      rating: true,
      createdAt: true,
      deletedAt: true,
      status: { select: { slug: true } },
      brand: { select: { name: true, status: true } },
      productCategories: {
        select: {
          category: {
            select: {
              id: true,
              name: true,
              slug: true,
              status: true,
              isDeleted: true,
            },
          },
        },
      },
      images: {
        orderBy: [{ displayOrder: 'asc' as const }, { id: 'asc' as const }],
        take: 1,
        select: { displayUrl: true, imageUrl: true, originalUrl: true },
      },
      keywords: {
        select: { keyword: true },
      },
    };
  }

  async reindexAll(): Promise<{ indexed: number; durationMs: number }> {
    if (!this.typesense.isConfigured()) {
      throw new ServiceUnavailableException('Typesense is not configured');
    }

    const startedAt = Date.now();
    await this.typesense.ensureCollection(
      buildProductCollectionSchema(this.collectionName),
    );

    let cursorId: string | undefined;
    let totalIndexed = 0;

    while (true) {
      const batch = await this.prisma.product.findMany({
        where: {
          deletedAt: null,
          status: { slug: 'active' },
        },
        select: this.productIndexSelect,
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      });

      if (batch.length === 0) break;
      cursorId = batch[batch.length - 1].id;

      const docs = batch
        .map((p) => this.mapProductToDocument(p))
        .filter((d): d is ProductSearchDocument => d !== null);

      if (docs.length > 0) {
        totalIndexed += await this.typesense.importDocuments(
          this.collectionName,
          docs,
        );
      }

      if (batch.length < BATCH_SIZE) break;
    }

    return {
      indexed: totalIndexed,
      durationMs: Date.now() - startedAt,
    };
  }

  async syncProductById(productId: string): Promise<void> {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: this.productIndexSelect,
    });

    const doc = product ? this.mapProductToDocument(product) : null;
    if (!doc) {
      this.fallbackDocs.delete(productId);
      if (this.typesense.isConfigured()) {
        await this.typesense.deleteDocument(this.collectionName, productId);
      }
      return;
    }

    this.fallbackDocs.set(productId, doc);
    if (!this.typesense.isConfigured()) return;

    await this.typesense.ensureCollection(
      buildProductCollectionSchema(this.collectionName),
    );
    await this.typesense.upsertDocument(this.collectionName, doc);
  }

  async removeProductFromIndex(productId: string): Promise<void> {
    this.fallbackDocs.delete(productId);
    if (!this.typesense.isConfigured()) return;
    await this.typesense.deleteDocument(this.collectionName, productId);
  }

  async syncProductsByCategoryId(categoryId: string): Promise<void> {
    if (!this.typesense.isConfigured()) return;

    const links = await this.prisma.productCategory.findMany({
      where: { categoryId },
      select: { productId: true },
    });

    for (let i = 0; i < links.length; i += BATCH_SIZE) {
      const chunkIds = links.slice(i, i + BATCH_SIZE).map((l) => l.productId);
      const products = await this.prisma.product.findMany({
        where: { id: { in: chunkIds } },
        select: this.productIndexSelect,
      });

      const toUpsert: ProductSearchDocument[] = [];
      const toDelete: string[] = [];

      for (const product of products) {
        const doc = this.mapProductToDocument(product);
        if (doc) {
          toUpsert.push(doc);
        } else {
          toDelete.push(product.id);
        }
      }

      if (toUpsert.length > 0) {
        await this.typesense.importDocuments(this.collectionName, toUpsert);
      }
      for (const id of toDelete) {
        await this.typesense.deleteDocument(this.collectionName, id);
      }
    }
  }

  scheduleProductSync(productId: string): void {
    if (!this.typesense.isConfigured()) return;
    void this.syncProductById(productId).catch((err: unknown) => {
      this.logger.warn(
        `Async product search sync failed for ${productId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  scheduleProductRemoval(productId: string): void {
    if (!this.typesense.isConfigured()) return;
    void this.removeProductFromIndex(productId).catch((err: unknown) => {
      this.logger.warn(
        `Async product search removal failed for ${productId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  scheduleCategorySync(categoryId: string): void {
    if (!this.typesense.isConfigured()) return;
    void this.syncProductsByCategoryId(categoryId).catch((err: unknown) => {
      this.logger.warn(
        `Async category search sync failed for ${categoryId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  async searchProducts(
    query: SearchProductsQueryDto,
  ): Promise<ProductSearchResponse> {
    if (
      query.minPrice !== undefined &&
      query.maxPrice !== undefined &&
      query.minPrice > query.maxPrice
    ) {
      throw new BadRequestException('minPrice cannot be greater than maxPrice');
    }

    if (!this.typesense.isConfigured()) {
      if (this.fallbackEnabled) {
        return this.searchFallback(query);
      }
      throw new ServiceUnavailableException('Search service is not configured');
    }

    if (this.fallbackEnabled && Date.now() < this.typesenseCircuitOpenUntil) {
      return this.searchFallback(query);
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 12;

    const filters: string[] = ['isActive:=true'];
    if (query.minPrice !== undefined) {
      filters.push(`price:>=${query.minPrice}`);
    }
    if (query.maxPrice !== undefined) {
      filters.push(`price:<=${query.maxPrice}`);
    }
    if (query.category) {
      const sanitizedCategory = query.category.replace(/[`]/g, '');
      filters.push(`categorySlug:=\`${sanitizedCategory}\``);
    }

    let sortBy = '_text_match:desc,popularity:desc,createdAt:desc';
    if (query.sort === 'price_asc') {
      sortBy = 'price:asc,_text_match:desc';
    } else if (query.sort === 'price_desc') {
      sortBy = 'price:desc,_text_match:desc';
    } else if (query.sort === 'newest') {
      sortBy = 'createdAt:desc,_text_match:desc';
    }

    try {
      const response = await this.typesense.search<ProductSearchDocument>(
        this.collectionName,
        {
          q: query.q,
          query_by: 'name,categories,brand,tags',
          query_by_weights: '4,3,2,2',
          prefix: 'true,true,true,true',
          infix: 'always,off,off,off',
          num_typos: '2,1,1,1',
          min_len_1typo: 3,
          min_len_2typo: 6,
          drop_tokens_threshold: 1,
          facet_by: 'categories',
          max_facet_values: 6,
          filter_by: filters.join(' && '),
          sort_by: sortBy,
          page,
          per_page: limit,
          include_fields:
            'id,name,slug,thumbnail,price,basePrice,adultcontent,category,categorySlug,categoryId,categoryRefs',
        },
      );

      const categoryMap = new Map<string, SearchProductCategoryRef>();
      const products: ProductSearchResultItem[] = (response.hits ?? []).map(
        ({ document }) => {
          for (const rawRef of document.categoryRefs ?? []) {
            const [id, name, slug] = rawRef.split('|');
            if (id && name && slug) {
              const ref = { id, name, slug };
              categoryMap.set(name.toLowerCase(), ref);
              this.categoryCache.set(name.toLowerCase(), ref);
            }
          }

          return {
            id: document.id,
            name: document.name,
            thumbnail: document.thumbnail || null,
            price: document.price,
            basePrice: document.basePrice,
            slug: document.slug,
            adultcontent: Boolean(document.adultcontent),
            category:
              document.category && document.categorySlug
                ? {
                    id: document.categoryId,
                    name: document.category,
                    slug: document.categorySlug,
                  }
                : null,
          };
        },
      );

      const categoryFacet = response.facet_counts?.find(
        (f) => f.field_name === 'categories',
      );
      const categories: CategorySuggestionItem[] = [];
      for (const item of categoryFacet?.counts ?? []) {
        const ref =
          categoryMap.get(item.value.toLowerCase()) ??
          this.categoryCache.get(item.value.toLowerCase());
        if (ref) {
          categories.push({
            id: ref.id,
            name: ref.name,
            slug: ref.slug,
            count: item.count,
          });
        }
      }

      const total = response.found ?? 0;
      const totalPages = Math.ceil(total / limit);

      return {
        products,
        categories,
        meta: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
          queryTimeMs: response.search_time_ms ?? 0,
        },
      };
    } catch (error) {
      if (error instanceof TypesenseRequestError) {
        this.logger.error(
          `Typesense search error (${error.statusCode}): ${error.message}`,
        );
        if (this.fallbackEnabled) {
          this.typesenseCircuitOpenUntil = Date.now() + 15_000;
          return this.searchFallback(query);
        }
        if (error.isTimeout) {
          throw new GatewayTimeoutException('Search request timed out');
        }
        throw new ServiceUnavailableException(
          'Search service is temporarily unavailable',
        );
      }
      throw error;
    }
  }

  private async ensureFallbackLoaded(): Promise<void> {
    const isFresh =
      this.fallbackDocs.size > 0 && Date.now() - this.fallbackLoadedAt < 60_000;
    if (isFresh) return;

    if (this.fallbackLoadPromise) {
      return this.fallbackLoadPromise;
    }

    this.fallbackLoadPromise = (async () => {
      const products = await this.prisma.product.findMany({
        where: { deletedAt: null, status: { slug: 'active' } },
        select: this.productIndexSelect,
      });
      const next = new Map<string, ProductSearchDocument>();
      for (const product of products) {
        const doc = this.mapProductToDocument(product);
        if (doc) {
          next.set(doc.id, doc);
        }
      }
      this.fallbackDocs = next;
      this.fallbackLoadedAt = Date.now();
    })().finally(() => {
      this.fallbackLoadPromise = null;
    });

    return this.fallbackLoadPromise;
  }

  private scoreField(text: string, tokens: string[], weight: number): number {
    if (!text) return 0;
    const lower = text.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lower === token) {
        score += 4 * weight;
      } else if (lower.startsWith(token)) {
        score += 3 * weight;
      } else if (lower.includes(token)) {
        score += 2 * weight;
      } else if (token.length >= 3) {
        const words = lower.split(/\s+/);
        if (
          words.some(
            (w) => this.editDistance(w, token) <= (token.length >= 6 ? 2 : 1),
          )
        ) {
          score += weight;
        }
      }
    }
    return score;
  }

  private editDistance(a: string, b: string): number {
    if (Math.abs(a.length - b.length) > 2) return 3;
    const dp = Array.from({ length: a.length + 1 }, () =>
      new Array<number>(b.length + 1).fill(0),
    );
    for (let i = 0; i <= a.length; i += 1) dp[i][0] = i;
    for (let j = 0; j <= b.length; j += 1) dp[0][j] = j;
    for (let i = 1; i <= a.length; i += 1) {
      for (let j = 1; j <= b.length; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1,
          dp[i][j - 1] + 1,
          dp[i - 1][j - 1] + cost,
        );
      }
    }
    return dp[a.length][b.length];
  }

  private async searchFallback(
    query: SearchProductsQueryDto,
  ): Promise<ProductSearchResponse> {
    const startedAt = Date.now();
    await this.ensureFallbackLoaded();

    const tokens = query.q
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const page = query.page ?? 1;
    const limit = query.limit ?? 12;

    const scored: Array<{ doc: ProductSearchDocument; score: number }> = [];
    for (const doc of this.fallbackDocs.values()) {
      if (!doc.isActive) continue;
      if (query.minPrice !== undefined && doc.price < query.minPrice) continue;
      if (query.maxPrice !== undefined && doc.price > query.maxPrice) continue;
      if (query.category && doc.categorySlug !== query.category) continue;

      const score =
        this.scoreField(doc.name, tokens, 4) +
        this.scoreField(doc.categories.join(' '), tokens, 3) +
        this.scoreField(doc.brand, tokens, 2) +
        this.scoreField(doc.tags.join(' '), tokens, 2);

      if (score > 0) {
        scored.push({ doc, score });
      }
    }

    scored.sort((a, b) => {
      if (query.sort === 'price_asc') return a.doc.price - b.doc.price;
      if (query.sort === 'price_desc') return b.doc.price - a.doc.price;
      if (query.sort === 'newest') return b.doc.createdAt - a.doc.createdAt;
      return (
        b.score - a.score ||
        b.doc.popularity - a.doc.popularity ||
        b.doc.createdAt - a.doc.createdAt
      );
    });

    const categoryCounts = new Map<
      string,
      { ref: SearchProductCategoryRef; count: number }
    >();
    for (const { doc } of scored) {
      for (const rawRef of doc.categoryRefs) {
        const [id, name, slug] = rawRef.split('|');
        if (!id || !name || !slug) continue;
        const existing = categoryCounts.get(slug);
        if (existing) {
          existing.count += 1;
        } else {
          categoryCounts.set(slug, { ref: { id, name, slug }, count: 1 });
        }
      }
    }

    const total = scored.length;
    const totalPages = Math.ceil(total / limit);
    const offset = (page - 1) * limit;
    const products: ProductSearchResultItem[] = scored
      .slice(offset, offset + limit)
      .map(({ doc }) => ({
        id: doc.id,
        name: doc.name,
        thumbnail: doc.thumbnail || null,
        price: doc.price,
        basePrice: doc.basePrice,
        slug: doc.slug,
        adultcontent: doc.adultcontent,
        category:
          doc.category && doc.categorySlug
            ? {
                id: doc.categoryId,
                name: doc.category,
                slug: doc.categorySlug,
              }
            : null,
      }));

    const categories: CategorySuggestionItem[] = Array.from(
      categoryCounts.values(),
    )
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)
      .map(({ ref, count }) => ({
        id: ref.id,
        name: ref.name,
        slug: ref.slug,
        count,
      }));

    return {
      products,
      categories,
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
        queryTimeMs: Date.now() - startedAt,
      },
    };
  }
}
