import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "./worker.js";
import { CareTask } from "./care.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

class MemoryKV {
  constructor() {
    this.data = new Map();
    this.metadata = new Map();
    this.expirations = new Map();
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
    const nextCursor = start + slice.length < matching.length ? String(start + slice.length) : undefined;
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

class MemoryStorage {
  constructor() {
    this.data = new Map();
    this.tail = Promise.resolve();
  }

  async get(key) {
    return this.data.has(key) ? structuredClone(this.data.get(key)) : undefined;
  }

  async put(key, value) {
    this.data.set(key, structuredClone(value));
  }

  async transaction(callback) {
    const run = async () => {
      const staged = new Map();
      const txn = {
        get: async (key) =>
          staged.has(key) ? structuredClone(staged.get(key)) : this.get(key),
        put: async (key, value) => {
          staged.set(key, structuredClone(value));
        },
      };
      const result = await callback(txn);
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

class MemoryDoNamespace {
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

const env = {
  ...process.env,
  APP_ENV: process.env.APP_ENV || "development",
  GEMINI_KEYS: process.env.GEMINI_KEYS || process.env.GEMINI_API_KEY || "",
  KV: new MemoryKV(),
  CARE_TASKS: new MemoryDoNamespace(),
};

const ctx = {
  waitUntil(promise) {
    Promise.resolve(promise).catch((err) => {
      console.error("[waitUntil]", err);
    });
  },
};

async function forwardToWorker(req, res) {
  try {
    const host = req.get("host") || `127.0.0.1:${PORT}`;
    const proto = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const fullUrl = `${proto}://${host}${req.originalUrl}`;

    const headers = new Headers();
    for (const [key, val] of Object.entries(req.headers)) {
      if (val === undefined) continue;
      if (Array.isArray(val)) {
        for (const item of val) headers.append(key, item);
      } else {
        headers.set(key, String(val));
      }
    }
    if (!headers.has("cf-connecting-ip") && req.ip) {
      headers.set("cf-connecting-ip", req.ip);
    }

    let body;
    if (req.method !== "GET" && req.method !== "HEAD") {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      body = Buffer.concat(chunks);
    }

    const webRequest = new Request(fullUrl, {
      method: req.method,
      headers,
      body,
    });

    const webResponse = await worker.fetch(webRequest, env, ctx);
    res.status(webResponse.status);

    webResponse.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === "transfer-encoding" || lower === "content-length") return;
      res.append(key, value);
    });

    if (!webResponse.body) {
      res.end();
      return;
    }

    const reader = webResponse.body.getReader();
    let clientClosed = false;
    req.on("close", () => {
      clientClosed = true;
      reader.cancel().catch(() => {});
    });

    while (true) {
      const { done, value } = await reader.read();
      if (done || clientClosed) break;
      if (value && value.byteLength > 0) {
        res.write(Buffer.from(value));
      }
    }
    res.end();
  } catch (err) {
    console.error("[worker-proxy]", err);
    if (!res.headersSent) {
      res.status(500).json({ ok: false, msg: "本地服务异常" });
    } else {
      res.end();
    }
  }
}

const app = express();
app.disable("x-powered-by");

app.get("/deploy-config.js", (_req, res) => {
  const baseUrl =
    process.env.USE_REMOTE_API === "1"
      ? "https://juyiibanlvzhinengai.tianxinyuan881.workers.dev"
      : "";
  res.type("application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.send(`window.CARE_API_BASE_URL = ${JSON.stringify(baseUrl)};\n`);
});

app.use(["/api", "/v1", "/s"], forwardToWorker);

const frontendDir = path.join(__dirname, "frontend");
app.use(express.static(frontendDir, {
  index: "index.html",
  setHeaders(res, filePath) {
    if (filePath.endsWith(".html") || filePath.endsWith(`${path.sep}sw.js`)) {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    } else if (filePath.endsWith(".js") || filePath.endsWith(".css")) {
      res.setHeader("Cache-Control", "no-cache");
    }
  },
}));

app.use((req, res, next) => {
  if ((req.method !== "GET" && req.method !== "HEAD") || req.path.startsWith("/api/") || req.path.startsWith("/v1/")) {
    return next();
  }
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.sendFile(path.join(frontendDir, "index.html"));
});

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`就医伴侣 server listening on http://${HOST}:${PORT}`);
});
