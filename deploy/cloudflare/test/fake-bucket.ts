/** A minimal in-memory R2: just the calls feed.ts and objects.ts make. */

type Stored = { body: Uint8Array; contentType?: string };

export class FakeBucket {
  private readonly store = new Map<string, Stored>();
  private readonly pageSize: number;

  /** `pageSize` makes `list` paginate, to exercise the cursor handling. */
  constructor(objects: Record<string, string | Uint8Array>, pageSize = 1000) {
    this.pageSize = pageSize;
    for (const [key, value] of Object.entries(objects)) {
      this.store.set(key, {
        body: typeof value === "string" ? new TextEncoder().encode(value) : value,
        contentType: key.endsWith(".mp3") ? "audio/mpeg" : undefined,
      });
    }
  }

  async list(options: { prefix?: string; cursor?: string } = {}) {
    const keys = [...this.store.keys()]
      .filter((key) => key.startsWith(options.prefix ?? ""))
      .sort();
    const from = options.cursor ? Number(options.cursor) : 0;
    const page = keys.slice(from, from + this.pageSize);
    const truncated = from + this.pageSize < keys.length;
    return {
      objects: page.map((key) => ({ key, size: this.store.get(key)!.body.length })),
      truncated,
      cursor: truncated ? String(from + this.pageSize) : undefined,
    };
  }

  async head(key: string) {
    const entry = this.store.get(key);
    return entry ? this.describe(key, entry) : null;
  }

  async get(key: string, options?: { range?: { offset?: number; length?: number } }) {
    const entry = this.store.get(key);
    if (!entry) return null;
    const offset = options?.range?.offset ?? 0;
    const length = options?.range?.length ?? entry.body.length - offset;
    const slice = entry.body.slice(offset, offset + length);
    const text = new TextDecoder().decode(entry.body);
    return {
      ...this.describe(key, entry),
      body: new Blob([slice]).stream(),
      json: async () => JSON.parse(text),
    };
  }

  private describe(key: string, entry: Stored) {
    return {
      key,
      size: entry.body.length,
      httpEtag: `"etag-${key}"`,
      httpMetadata: entry.contentType ? { contentType: entry.contentType } : undefined,
    };
  }
}
