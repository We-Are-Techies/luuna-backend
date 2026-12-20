import {
  BadRequestException,
  GatewayTimeoutException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../common/storage/storage.service';
import { SearchService } from './search.service';
import { TypesenseClient, TypesenseRequestError } from './typesense.client';

describe('SearchService', () => {
  let service: SearchService;
  let prisma: {
    product: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
    };
    productCategory: {
      findMany: jest.Mock;
    };
  };
  let typesense: {
    isConfigured: jest.Mock;
    ensureCollection: jest.Mock;
    getCollectionInfo: jest.Mock;
    importDocuments: jest.Mock;
    upsertDocument: jest.Mock;
    deleteDocument: jest.Mock;
    search: jest.Mock;
  };
  let storageService: {
    generatePublicUrl: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      product: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
      },
      productCategory: {
        findMany: jest.fn(),
      },
    };

    typesense = {
      isConfigured: jest.fn().mockReturnValue(true),
      ensureCollection: jest.fn().mockResolvedValue(false),
      getCollectionInfo: jest
        .fn()
        .mockResolvedValue({ name: 'products', num_documents: 1 }),
      importDocuments: jest.fn().mockResolvedValue(1),
      upsertDocument: jest.fn().mockResolvedValue(undefined),
      deleteDocument: jest.fn().mockResolvedValue(undefined),
      search: jest.fn(),
    };

    storageService = {
      generatePublicUrl: jest.fn(
        (key: string) => `https://cdn.example.com/${key}`,
      ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SearchService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storageService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'typesense.collectionName') return 'products';
              if (key === 'typesense.fallbackEnabled') return false;
              return undefined;
            }),
          },
        },
        { provide: TypesenseClient, useValue: typesense },
      ],
    }).compile();

    service = module.get<SearchService>(SearchService);
  });

  it('indexes active non-deleted products and excludes inactive categories during reindexAll', async () => {
    prisma.product.findMany.mockResolvedValueOnce([
      {
        id: 'prod-1',
        name: 'Batman Action Figure',
        slug: 'batman-action-figure',
        finalPrice: 2500,
        basePrice: 3500,
        adultcontent: false,
        rating: 4.8,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        deletedAt: null,
        status: { slug: 'active' },
        brand: { name: 'DC Collectibles', status: true },
        productCategories: [
          {
            category: {
              id: 'cat-dc',
              name: 'DC',
              slug: 'dc',
              status: true,
              isDeleted: false,
            },
          },
          {
            category: {
              id: 'cat-old',
              name: 'Hidden',
              slug: 'hidden',
              status: false,
              isDeleted: false,
            },
          },
        ],
        images: [
          {
            displayUrl: 'products/prod-1/thumb.webp',
            imageUrl: null,
            originalUrl: 'products/prod-1/orig.webp',
          },
        ],
        keywords: [{ keyword: 'gotham' }, { keyword: 'arkham' }],
      },
    ]);

    const result = await service.reindexAll();

    expect(result.indexed).toBe(1);
    expect(typesense.ensureCollection).toHaveBeenCalledTimes(1);
    expect(typesense.importDocuments).toHaveBeenCalledWith('products', [
      expect.objectContaining({
        id: 'prod-1',
        name: 'Batman Action Figure',
        slug: 'batman-action-figure',
        thumbnail: 'https://cdn.example.com/products/prod-1/thumb.webp',
        price: 2500,
        basePrice: 3500,
        isActive: true,
        category: 'DC',
        categorySlug: 'dc',
        categories: ['DC'],
        brand: 'DC Collectibles',
        tags: ['gotham', 'arkham'],
      }),
    ]);
  });

  it('deletes inactive or soft-deleted products from Typesense on syncProductById', async () => {
    prisma.product.findUnique.mockResolvedValueOnce({
      id: 'prod-2',
      name: 'Archived Toy',
      slug: 'archived-toy',
      finalPrice: 1000,
      basePrice: 1200,
      adultcontent: false,
      rating: 0,
      createdAt: new Date(),
      deletedAt: null,
      status: { slug: 'archive' },
      brand: null,
      productCategories: [],
      images: [],
      keywords: [],
    });

    await service.syncProductById('prod-2');

    expect(typesense.deleteDocument).toHaveBeenCalledWith('products', 'prod-2');
    expect(typesense.upsertDocument).not.toHaveBeenCalled();
  });

  it('executes Typesense search without querying PostgreSQL and returns minimal payload + category suggestions', async () => {
    typesense.search.mockResolvedValueOnce({
      found: 1,
      page: 1,
      search_time_ms: 4,
      hits: [
        {
          document: {
            id: 'prod-1',
            name: 'Batman Action Figure',
            slug: 'batman-action-figure',
            thumbnail: 'https://cdn.example.com/batman.webp',
            price: 2500,
            basePrice: 3500,
            adultcontent: false,
            category: 'DC',
            categorySlug: 'dc',
            categoryId: 'cat-dc',
            categoryRefs: ['cat-dc|DC|dc'],
          },
        },
      ],
      facet_counts: [
        {
          field_name: 'categories',
          counts: [{ value: 'DC', count: 1 }],
        },
      ],
    });

    const response = await service.searchProducts({
      q: 'batmn',
      page: 1,
      limit: 12,
    });

    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.product.findUnique).not.toHaveBeenCalled();
    expect(typesense.search).toHaveBeenCalledWith(
      'products',
      expect.objectContaining({
        q: 'batmn',
        query_by: 'name,categories,brand,tags',
        filter_by: 'isActive:=true',
      }),
    );
    expect(response.products).toEqual([
      {
        id: 'prod-1',
        name: 'Batman Action Figure',
        thumbnail: 'https://cdn.example.com/batman.webp',
        price: 2500,
        basePrice: 3500,
        slug: 'batman-action-figure',
        adultcontent: false,
        category: { id: 'cat-dc', name: 'DC', slug: 'dc' },
      },
    ]);
    expect(response.categories).toEqual([
      { id: 'cat-dc', name: 'DC', slug: 'dc', count: 1 },
    ]);
    expect(response.meta.queryTimeMs).toBe(4);
  });

  it('throws BadRequestException when minPrice > maxPrice', async () => {
    await expect(
      service.searchProducts({ q: 'batman', minPrice: 5000, maxPrice: 1000 }),
    ).rejects.toThrow(BadRequestException);
  });

  it('maps Typesense timeout and connection errors to GatewayTimeoutException / ServiceUnavailableException', async () => {
    typesense.search.mockRejectedValueOnce(
      new TypesenseRequestError('Timed out', 504, true),
    );
    await expect(service.searchProducts({ q: 'batman' })).rejects.toThrow(
      GatewayTimeoutException,
    );

    typesense.search.mockRejectedValueOnce(
      new TypesenseRequestError('Connection refused', 503, false),
    );
    await expect(service.searchProducts({ q: 'batman' })).rejects.toThrow(
      ServiceUnavailableException,
    );
  });
});
