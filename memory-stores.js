import { CareTask } from "./care.js";

export class MemoryKV {
  constructor() {
    this.data = new Map();
    this.metadata = new Map();
    this.expirations = new Map();
    this.failKey = "";
  }

  seed(key, value) {
    this.data.set(key, typeof value === "string" ? value : JSON.stringify(value));
    this.expirations.delete(key);
  }

  _pruneIfExpired(key) {
    const exp = this.expirations.get(key);
    if (exp && Date.now() > exp) {
      this.data.delete(key);
      this.metadata.delete(key);
      this.expirations.delete(key);
      return true;
    }
    return false;
  }

  async get(key, type = "text") {
    if (this._pruneIfExpired(key) || !this.data.has(key)) return null;
    const value = this.data.get(key);
    if (value == null) return null;
    const toBytes = () =>
      value instanceof Uint8Array
        ? value
        : new TextEncoder().encode(String(value));
    if (type === "json") {
      const str =
        value instanceof Uint8Array
          ? new TextDecoder().decode(value)
          : String(value);
      return JSON.parse(str);
    }
    if (type === "arrayBuffer") {
      const bytes = toBytes();
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      );
    }
    if (type === "stream") {
      const bytes = toBytes();
      return new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    }
    return value instanceof Uint8Array
      ? new TextDecoder().decode(value)
      : String(value);
  }

  async put(key, value, options = {}) {
    if (this.failKey === key) throw new Error("injected KV write failure");
    const stored =
      value instanceof ArrayBuffer
        ? new Uint8Array(value.slice(0))
        : ArrayBuffer.isView(value)
          ? new Uint8Array(
              value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
            )
          : String(value);
    this.data.set(key, stored);
    this.metadata.set(key, options.metadata ? { ...options.metadata } : null);
    if (options.expirationTtl && Number.isFinite(Number(options.expirationTtl))) {
      this.expirations.set(key, Date.now() + Number(options.expirationTtl) * 1000);
    } else if (options.expiration && Number.isFinite(Number(options.expiration))) {
      this.expirations.set(key, Number(options.expiration) * 1000);
    } else {
      this.expirations.delete(key);
    }
  }

  async delete(key) {
    this.data.delete(key);
    this.metadata.delete(key);
    this.expirations.delete(key);
  }

  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const matching = [];
    for (const key of this.data.keys()) {
      if (this._pruneIfExpired(key)) continue;
      if (key.startsWith(prefix)) {
        matching.push({
          name: key,
          metadata: this.metadata.get(key) || null,
        });
      }
    }
    const start = cursor ? Number(cursor) || 0 : 0;
    const cap = Math.max(1, Math.min(1000, Number(limit) || 1000));
    const slice = matching.slice(start, start + cap);
    const nextCursor =
      start + slice.length < matching.length
        ? String(start + slice.length)
        : undefined;
    return {
      keys: slice,
      list_complete: !nextCursor,
      ...(nextCursor ? { cursor: nextCursor } : {}),
    };
  }

  async getWithMetadata(key, type = "text") {
    const value = await this.get(key, type);
    return {
      value,
      metadata: value == null ? null : this.metadata.get(key) || null,
    };
  }
}

export class MemoryStorage {
  constructor() {
    this.data = new Map();
    this.tail = Promise.resolve();
    this.failKey = "";
  }

  async get(key) {
    return this.data.has(key) ? structuredClone(this.data.get(key)) : undefined;
  }

  async put(key, value) {
    this.data.set(key, structuredClone(value));
  }

  async delete(key) {
    return this.data.delete(key);
  }

  async transaction(callback) {
    const run = async () => {
      const staged = new Map();
      const deleted = new Set();
      const txn = {
        get: async (key) => {
          if (deleted.has(key)) return undefined;
          return staged.has(key) ? structuredClone(staged.get(key)) : this.get(key);
        },
        put: async (key, value) => {
          if (this.failKey === key) throw new Error("injected storage failure");
          deleted.delete(key);
          staged.set(key, structuredClone(value));
        },
        delete: async (key) => {
          staged.delete(key);
          deleted.add(key);
          return true;
        },
      };
      const result = await callback(txn);
      for (const key of deleted) {
        this.data.delete(key);
      }
      for (const [key, value] of staged) {
        this.data.set(key, structuredClone(value));
      }
      return result;
    };
    const result = this.tail.then(run, run);
    this.tail = result.then(
      () => {},
      () => {}
    );
    return result;
  }
}

export class MemoryDoNamespace {
  constructor() {
    this.objects = new Map();
  }

  idFromName(name) {
    return name;
  }

  get(name) {
    if (!this.objects.has(name)) {
      const instance = new CareTask({ storage: new MemoryStorage() });
      this.objects.set(name, {
        fetch: (input, init) =>
          instance.fetch(input instanceof Request ? input : new Request(input, init)),
      });
    }
    return this.objects.get(name);
  }
}
