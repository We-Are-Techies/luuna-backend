export interface TypesenseCollectionField {
  name: string;
  type: 'string' | 'string[]' | 'int32' | 'int64' | 'float' | 'bool' | 'auto';
  facet?: boolean;
  optional?: boolean;
  index?: boolean;
  infix?: boolean;
  sort?: boolean;
}

export interface TypesenseCollectionSchema {
  name: string;
  fields: TypesenseCollectionField[];
  default_sorting_field?: string;
}

export interface ProductSearchDocument {
  id: string;
  name: string;
  slug: string;
  thumbnail: string;
  price: number;
  basePrice: number;
  adultcontent: boolean;
  isActive: boolean;
  category: string;
  categorySlug: string;
  categoryId: string;
  categories: string[];
  categoryRefs: string[];
  brand: string;
  tags: string[];
  popularity: number;
  createdAt: number;
}

export interface SearchProductCategoryRef {
  id: string;
  name: string;
  slug: string;
}

export interface ProductSearchResultItem {
  id: string;
  name: string;
  thumbnail: string | null;
  price: number;
  basePrice: number;
  slug: string;
  adultcontent: boolean;
  category: SearchProductCategoryRef | null;
}

export interface CategorySuggestionItem {
  id: string;
  name: string;
  slug: string;
  count: number;
}

export interface ProductSearchMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  queryTimeMs: number;
}

export interface ProductSearchResponse {
  products: ProductSearchResultItem[];
  categories: CategorySuggestionItem[];
  meta: ProductSearchMeta;
}

export interface TypesenseSearchHit<T> {
  document: T;
  text_match?: number;
}

export interface TypesenseFacetCount {
  field_name: string;
  counts: Array<{
    value: string;
    count: number;
  }>;
}

export interface TypesenseSearchResponse<T> {
  found: number;
  page: number;
  search_time_ms: number;
  hits?: TypesenseSearchHit<T>[];
  facet_counts?: TypesenseFacetCount[];
}

export interface TypesenseCollectionInfo {
  name: string;
  num_documents: number;
}
