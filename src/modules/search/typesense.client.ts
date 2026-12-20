import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as http from 'node:http';
import * as https from 'node:https';
import type {
  TypesenseCollectionInfo,
  TypesenseCollectionSchema,
  TypesenseSearchResponse,
} from './search.types';

export class TypesenseRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly isTimeout = false,
  ) {
    super(message);
    this.name = 'TypesenseRequestError';
  }
}

@Injectable()
export class TypesenseClient implements OnModuleDestroy {
  private readonly logger = new Logger(TypesenseClient.name);
  private readonly enabled: boolean;
  private readonly host: string;
  private readonly port: number;
  private readonly protocol: 'http' | 'https';
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly httpAgent: http.Agent;
  private readonly httpsAgent: https.Agent;

  constructor(private readonly configService: ConfigService) {
    this.enabled = this.configService.get<boolean>('typesense.enabled') ?? true;
    this.host = this.configService.get<string>('typesense.host') || 'localhost';
    this.port = this.configService.get<number>('typesense.port') || 8108;
    this.protocol =
      this.configService.get<'http' | 'https'>('typesense.protocol') || 'http';
    this.apiKey = this.configService.get<string>('typesense.apiKey') || '';
    this.timeoutMs =
      this.configService.get<number>('typesense.timeoutMs') || 2000;

    // Persistent keep-alive pools for connection reuse under high concurrency
    this.httpAgent = new http.Agent({
      keepAlive: true,
      maxSockets: 256,
      maxFreeSockets: 64,
      keepAliveMsecs: 30_000,
    });
    this.httpsAgent = new https.Agent({
      keepAlive: true,
      maxSockets: 256,
      maxFreeSockets: 64,
      keepAliveMsecs: 30_000,
    });
  }

  onModuleDestroy() {
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }

  isConfigured(): boolean {
    return this.enabled && Boolean(this.apiKey);
  }

  async getCollectionInfo(
    collectionName: string,
  ): Promise<TypesenseCollectionInfo | null> {
    try {
      return await this.request<TypesenseCollectionInfo>(
        'GET',
        `/collections/${encodeURIComponent(collectionName)}`,
      );
    } catch (error) {
      if (error instanceof TypesenseRequestError && error.statusCode === 404) {
        return null;
      }
      throw error;
    }
  }

  async ensureCollection(schema: TypesenseCollectionSchema): Promise<boolean> {
    const existing = await this.getCollectionInfo(schema.name);
    if (existing) {
      return false;
    }
    await this.request('POST', '/collections', JSON.stringify(schema));
    return true;
  }

  async upsertDocument<T extends object>(
    collectionName: string,
    document: T,
  ): Promise<void> {
    await this.request(
      'POST',
      `/collections/${encodeURIComponent(collectionName)}/documents?action=upsert`,
      JSON.stringify(document),
    );
  }

  async deleteDocument(collectionName: string, id: string): Promise<void> {
    try {
      await this.request(
        'DELETE',
        `/collections/${encodeURIComponent(collectionName)}/documents/${encodeURIComponent(id)}`,
      );
    } catch (error) {
      if (error instanceof TypesenseRequestError && error.statusCode === 404) {
        return;
      }
      throw error;
    }
  }

  async importDocuments<T extends object>(
    collectionName: string,
    documents: T[],
  ): Promise<number> {
    if (documents.length === 0) return 0;

    const jsonl = documents.map((doc) => JSON.stringify(doc)).join('\n');
    const raw = await this.request<string>(
      'POST',
      `/collections/${encodeURIComponent(collectionName)}/documents/import?action=upsert`,
      jsonl,
      'text/plain',
      15_000,
    );

    const lines = raw.split('\n').filter(Boolean);
    let successCount = 0;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as {
          success?: boolean;
          error?: string;
        };
        if (parsed.success) {
          successCount += 1;
        } else if (parsed.error) {
          this.logger.warn(`Typesense bulk import row error: ${parsed.error}`);
        }
      } catch {
        // Ignore malformed status line
      }
    }
    return successCount;
  }

  async search<T>(
    collectionName: string,
    params: Record<string, string | number | boolean | undefined>,
  ): Promise<TypesenseSearchResponse<T>> {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') {
        searchParams.set(key, String(value));
      }
    }
    return this.request<TypesenseSearchResponse<T>>(
      'GET',
      `/collections/${encodeURIComponent(collectionName)}/documents/search?${searchParams.toString()}`,
    );
  }

  private request<T>(
    method: 'GET' | 'POST' | 'DELETE' | 'PATCH',
    path: string,
    body?: string,
    contentType = 'application/json',
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const timeout = timeoutOverrideMs ?? this.timeoutMs;
    const isHttps = this.protocol === 'https';
    const transport = isHttps ? https : http;
    const agent = isHttps ? this.httpsAgent : this.httpAgent;

    return new Promise<T>((resolve, reject) => {
      const headers: Record<string, string | number> = {
        'X-TYPESENSE-API-KEY': this.apiKey,
        Accept: 'application/json',
      };
      if (body !== undefined) {
        headers['Content-Type'] = contentType;
        headers['Content-Length'] = Buffer.byteLength(body);
      }

      let settled = false;
      const req = transport.request(
        {
          hostname: this.host,
          port: this.port,
          path,
          method,
          agent,
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const rawText = Buffer.concat(chunks).toString('utf8');
            const statusCode = res.statusCode ?? 500;

            if (statusCode >= 200 && statusCode < 300) {
              if (!rawText) {
                resolve(undefined as T);
                return;
              }
              if (contentType === 'text/plain' || rawText.includes('\n{')) {
                resolve(rawText as unknown as T);
                return;
              }
              try {
                resolve(JSON.parse(rawText) as T);
              } catch {
                resolve(rawText as unknown as T);
              }
              return;
            }

            let errorMessage = `Typesense returned HTTP ${statusCode}`;
            try {
              const parsed = JSON.parse(rawText) as { message?: string };
              if (parsed.message) errorMessage = parsed.message;
            } catch {
              if (rawText) errorMessage = rawText;
            }
            reject(new TypesenseRequestError(errorMessage, statusCode));
          });
        },
      );

      req.setTimeout(timeout, () => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(
          new TypesenseRequestError(
            `Typesense request timed out after ${timeout}ms`,
            504,
            true,
          ),
        );
      });

      req.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(
          new TypesenseRequestError(
            `Typesense connection error: ${err.message}`,
            503,
          ),
        );
      });

      if (body !== undefined) {
        req.write(body);
      }
      req.end();
    });
  }
}
