import { promises as fs } from 'fs';
import path from 'path';

/**
 * Durable storage for admin data: daily stat aggregates and bans.
 *
 * Everything else in the backend is in memory, so a deploy or restart wipes it.
 * Admin history must survive that, so it goes through this store:
 *   - DynamoDB when ADMIN_DDB_TABLE is set (production: App Runner's disk is
 *     wiped on every deploy). Table: partition key `pk` (String).
 *   - A local JSON file otherwise (development).
 */
export interface AdminStore {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  describe(): string;
}

class FileStore implements AdminStore {
  private cache: Record<string, unknown> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  constructor(private file: string) {}

  private async load(): Promise<Record<string, unknown>> {
    if (this.cache) return this.cache;
    try {
      this.cache = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch {
      this.cache = {};
    }
    return this.cache!;
  }

  async get<T>(key: string): Promise<T | undefined> {
    return (await this.load())[key] as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    const data = await this.load();
    data[key] = value;
    // Writes are serialized: concurrent puts would race on the same tmp file.
    const write = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(data));
      await fs.rename(tmp, this.file);
    });
    this.writeChain = write.catch(() => {});
    await write;
  }

  describe(): string {
    return `file (${this.file}) — not durable across App Runner deploys`;
  }
}

class DynamoStore implements AdminStore {
  private client: any;
  private lib: any;
  constructor(private table: string) {
    // Loaded lazily so local development doesn't need AWS credentials.
    this.lib = require('@aws-sdk/client-dynamodb');
    this.client = new this.lib.DynamoDBClient({ region: process.env.AWS_REGION || 'ap-south-1' });
  }

  async get<T>(key: string): Promise<T | undefined> {
    const out = await this.client.send(new this.lib.GetItemCommand({
      TableName: this.table,
      Key: { pk: { S: key } },
    }));
    const raw = out.Item?.data?.S;
    return raw ? (JSON.parse(raw) as T) : undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    await this.client.send(new this.lib.PutItemCommand({
      TableName: this.table,
      Item: {
        pk: { S: key },
        data: { S: JSON.stringify(value) },
        updatedAt: { S: new Date().toISOString() },
      },
    }));
  }

  describe(): string {
    return `dynamodb (${this.table})`;
  }
}

export function createAdminStore(): AdminStore {
  const table = process.env.ADMIN_DDB_TABLE;
  if (table) {
    try {
      return new DynamoStore(table);
    } catch (err) {
      console.error('❌ DynamoDB store unavailable, falling back to file store:', err);
    }
  }
  return new FileStore(process.env.ADMIN_STORE_FILE || path.join(process.cwd(), 'data', 'admin-store.json'));
}
