import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "./worker.js";
import { CareTask } from "./care.js";
import { validateCareCatalog } from "./care-catalog.js";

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
  ADMIN_KEY: process.env.ADMIN_KEY || "preview-admin-2026",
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
    const rawHost = Array.isArray(req.headers["x-forwarded-host"])
      ? req.headers["x-forwarded-host"][0]
      : req.headers["x-forwarded-host"] || req.get("host") || `127.0.0.1:${PORT}`;
    const host = String(rawHost).split(",")[0].trim() || `127.0.0.1:${PORT}`;
    const rawProto = Array.isArray(req.headers["x-forwarded-proto"])
      ? req.headers["x-forwarded-proto"][0]
      : req.headers["x-forwarded-proto"];
    const proto = String(rawProto || req.protocol || "http").split(",")[0].trim() || "http";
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

const PREVIEW_PATIENT_TOKEN = "preview-patient-session";
const PREVIEW_PATIENT_USER = "demo-patient";
const PREVIEW_STAFF_TOKEN = "preview-staff-session";
const PREVIEW_STAFF_USER = "demo-r3";
const PREVIEW_STAFF_PASS = "demo123456";
const PREVIEW_ADMIN_TOKEN = "preview-admin-session";
const PREVIEW_TENANT_ID = "hosp-demo-001";
let seededPreviewCatalog = null;

async function previewPbkdf2(pw, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 10000 },
    key,
    256
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function ensurePreviewSessions(kv) {
  await kv.put("token:" + PREVIEW_PATIENT_TOKEN, PREVIEW_PATIENT_USER, { expirationTtl: 7200 });
  await kv.put("token:" + PREVIEW_STAFF_TOKEN, PREVIEW_STAFF_USER, { expirationTtl: 7200 });
  await kv.put("admin:sess:" + PREVIEW_ADMIN_TOKEN, JSON.stringify({ ip: "127.0.0.1", at: Date.now() }), { expirationTtl: 7200 });
  for (const prefix of ["admin:lock:", "admin:fail:", "rl:login"]) {
    const listed = await kv.list({ prefix, limit: 100 });
    for (const k of listed.keys || []) await kv.delete(k.name);
  }
}

function buildPreviewSteps(prefix) {
  const titles = [
    "线上预约或门诊挂号，核对就诊时段",
    "就诊当天携身份证、医保卡提前 20 分钟报到",
    "按导诊指引前往对应诊区签到候诊",
    "完成医生问诊与必要检查申请确认",
    "按检验/检查指引完成采样或影像检查",
    "自助机或服务台打印/查收电子报告",
    "带齐报告返回复诊，确认后续随访时间",
  ];
  return titles.map((t, i) => ({
    step: i + 1,
    text: prefix + "：" + t,
    materials: i === 1 ? ["身份证", "医保卡/电子凭证"] : [],
    time: i === 0 ? "就诊前 1–3 天" : i === 6 ? "取到结果后" : "就诊当天",
    location: i < 3 ? "门诊一楼导诊台/自助机" : "专科诊区与检查中心",
    official_url: "",
  }));
}

async function seedLocalPreviewData(kv) {
  const now = Date.now();
  const month = new Date(now).toISOString().slice(0, 7);
  const today = new Date(now).toISOString().slice(0, 10);

  const catalog = validateCareCatalog({
    catalog_version: "preview-v1",
    tier: "up",
    n: "示范人民医院（本地预览）",
    w: "欢迎使用就医伴侣，院方服务与复诊清单已就绪。",
    c: "#0f766e",
    dept: ["心内科", "消化内科", "体检中心"],
    tel: { n: "导诊服务台", num: "021-55550120" },
    book: { n: "医院官方预约", url: "https://example.invalid/booking" },
    campus: [{ n: "主院区", addr: "健康路 88 号门诊楼 1-3 层", tel: "021-55550120" }],
    sched: [
      { wd: "周一", ap: "上午", dp: "心内科", dr: "张主任", nt: "专家门诊", st: "08:00", et: "11:30" },
      { wd: "周三", ap: "下午", dp: "消化内科", dr: "李医生", nt: "专病门诊", st: "13:30", et: "16:30" },
    ],
    dis: ["高血压随访", "胃肠镜准备"],
    vip: [{ t: "门诊便民服务", d: "门诊一楼大厅提供报告打印与轮椅租借" }],
    ann: [{ t: "复诊温馨提示", d: "复诊请携带近三次血压记录与正在服用的药品清单。", date: today }],
    pre: [{ t: "空腹抽血要求", d: "检查前晚 22:00 后禁食，可少量饮用白开水。" }],
    options: { "opt-cardio": "svc-cardio", "opt-checkup": "svc-checkup" },
    services: {
      "svc-cardio": {
        service_id: "svc-cardio",
        name: "心内科慢病复诊流程",
        department: "心内科",
        price: "按门诊收费标准公示",
        clinic_hours: "周一至周五 08:00-17:00",
        materials: ["身份证", "医保卡", "近两周血压记录"],
        booking_channel: "医院微信公众号或门诊自助机预约",
        image_url: "https://example.invalid/demo-cardio.png",
        service_type: "project",
        description: "适用于高血压、冠心病等定期复诊开药及检查评估患者。",
        tag: "门诊流程",
        steps: buildPreviewSteps("心内科复诊"),
      },
      "svc-checkup": {
        service_id: "svc-checkup",
        name: "惠民健康早筛公益活动",
        department: "体检中心",
        price: "惠民专享公益补贴",
        clinic_hours: "周二、周四上午 08:00-11:30",
        materials: ["身份证", "电子健康卡"],
        booking_channel: "体检中心预约窗口登记",
        image_url: "https://example.invalid/demo-checkup.png",
        service_type: "benefit",
        description: "完成复诊或行程打卡后可参与院内健康关怀礼包领取。",
        tag: "惠民服务",
        steps: buildPreviewSteps("惠民早筛"),
      },
    },
    act: [
      {
        id: "act-spring",
        service_id: "svc-checkup",
        t: "惠民服务小转盘",
        kind: "wheel",
        per: "day",
        need: 0,
        start: today,
        end: new Date(now + 90 * 86400000).toISOString().slice(0, 10),
        valid: 30,
        pin: "2580",
        rule: "同一设备每天一次，凭该凭证到院核销，30 天内有效。",
        note: "服务内容和数量由医院设置。",
        items: [
          { t: "定制保温杯一个", d: "到服务台领取", g: "一等奖", q: "数量以现场实际供应为准", w: 10, n: false },
          { t: "文创笔记本套装", d: "到服务台领取", g: "二等奖", q: "每日限 20 份", w: 20, n: false },
          { t: "停车券一张", d: "到服务台领取", g: "三等奖", q: "每日限 30 份", w: 25, n: false },
          { t: "健康手册一本", d: "到服务台领取", g: "参与礼", q: "每日限 100 份", w: 25, n: false },
          { t: "谢谢参与", d: "祝您早日康复", g: "纪念", q: "不限", w: 20, n: true },
        ],
      },
      {
        id: "act-family",
        service_id: "svc-checkup",
        t: "亲子家庭转盘",
        kind: "wheel",
        per: "once",
        need: 0,
        start: today,
        end: new Date(now + 90 * 86400000).toISOString().slice(0, 10),
        valid: 30,
        pin: "2580",
        rule: "同一设备限一次，30 天内凭该凭证到院核销。",
        note: "适合儿科、妇产科等家庭就诊场景。",
        items: [
          { t: "儿童画册一本", d: "到服务台领取", g: "一等奖", q: "每日限 20 份", w: 25, n: false },
          { t: "儿童贴纸一套", d: "到服务台领取", g: "二等奖", q: "每日限 50 份", w: 30, n: false },
          { t: "亲子绘本一本", d: "到服务台领取", g: "三等奖", q: "每日限 30 份", w: 25, n: false },
          { t: "谢谢参与", d: "祝您早日康复", g: "纪念", q: "不限", w: 20, n: true },
        ],
      },
      {
        id: "act-qian",
        service_id: "svc-checkup",
        t: "惠民服务抽签筒",
        kind: "draw",
        per: "day",
        need: 1,
        start: today,
        end: new Date(now + 90 * 86400000).toISOString().slice(0, 10),
        valid: 14,
        pin: "2580",
        rule: "同一设备每天一次，14 天内有效；需先完成一个就诊流程（整理打卡）。",
        note: "签文即服务，由医院提供。",
        items: [
          { t: "便携血压记录本", d: "纸质随访手册 1 份", g: "一等奖", q: "每日限 20 份", w: 30, n: false },
          { t: "健康宣教手册", d: "专科随访指导资料", g: "参与礼", q: "每日限 100 份", w: 50, n: false },
          { t: "谢谢参与", d: "祝您早日康复", g: "纪念", q: "不限", w: 20, n: true },
        ],
      },
      {
        id: "act-visit",
        service_id: "svc-checkup",
        t: "复诊守约签",
        kind: "draw",
        per: "once",
        need: 1,
        start: today,
        end: new Date(now + 90 * 86400000).toISOString().slice(0, 10),
        valid: 60,
        pin: "2580",
        rule: "需整理打卡 1 次，凭证到前台核销，60 天内有效。",
        note: "鼓励按约复诊，由医院提供。",
        items: [
          { t: "咖啡券两张", d: "到院内咖啡区兑换", g: "一等奖", q: "每日限 20 份", w: 25, n: false },
          { t: "停车券一张", d: "到服务台领取", g: "二等奖", q: "每日限 30 份", w: 35, n: false },
          { t: "笔记本一本", d: "到服务台领取", g: "三等奖", q: "每日限 50 份", w: 25, n: false },
          { t: "谢谢参与", d: "感谢配合", g: "纪念", q: "不限", w: 15, n: true },
        ],
      },
      {
        id: "act-fest",
        service_id: "svc-checkup",
        t: "节日惠民签",
        kind: "draw",
        per: "once",
        need: 0,
        start: today,
        end: new Date(now + 90 * 86400000).toISOString().slice(0, 10),
        valid: 30,
        pin: "2580",
        rule: "节日期间同一设备一次，30 天内有效。",
        note: "节日活动，奖项由医院设置。",
        items: [
          { t: "晴雨伞一把", d: "到服务台领取", g: "一等奖", q: "每日限 15 份", w: 25, n: false },
          { t: "文创书签一套", d: "到服务台领取", g: "二等奖", q: "每日限 50 份", w: 35, n: false },
          { t: "文创帆布袋一个", d: "到服务台领取", g: "三等奖", q: "每日限 50 份", w: 25, n: false },
          { t: "谢谢参与", d: "祝您安康", g: "纪念", q: "不限", w: 15, n: true },
        ],
      },
      {
        id: "act-health",
        service_id: "svc-checkup",
        t: "健康小课堂签",
        kind: "draw",
        per: "free",
        need: 0,
        start: today,
        end: new Date(now + 90 * 86400000).toISOString().slice(0, 10),
        valid: 30,
        pin: "2580",
        rule: "无次数限制，可多次参与，仅作互动。",
        note: "抽到的是科普主题，不涉及疾病判断。",
        items: [
          { t: "早餐搭配小贴士", d: "均衡饮食的日常小建议，仅作科普", g: "科普签", q: "不限", w: 25, n: false },
          { t: "饭后散步的好处", d: "适量活动的日常小建议，仅作科普", g: "科普签", q: "不限", w: 25, n: false },
          { t: "规律作息怎么养成", d: "睡眠习惯小建议，仅作科普", g: "科普签", q: "不限", w: 25, n: false },
          { t: "喝水小贴士", d: "日常饮水小建议，仅作科普", g: "科普签", q: "不限", w: 25, n: false },
        ],
      },
    ],
  });

  seededPreviewCatalog = catalog;
  await kv.put("care:catalog:" + PREVIEW_TENANT_ID, JSON.stringify(catalog));
  await kv.put("care:catalog:hosp-demo-002", JSON.stringify({ ...catalog, n: "示范妇幼分院（已到期）", catalog_version: "preview-v0" }));

  await kv.put("sub:" + PREVIEW_TENANT_ID, JSON.stringify({
    tenant_id: PREVIEW_TENANT_ID,
    plan: "year",
    plan_label: "年约 1 年",
    tier: "up",
    status: "active",
    created_at: now - 45 * 86400000,
    renewed_at: now - 45 * 86400000,
    expires_at: now + 320 * 86400000,
  }));
  await kv.put("sub:hosp-demo-002", JSON.stringify({
    tenant_id: "hosp-demo-002",
    plan: "trial",
    plan_label: "试用 7 天",
    status: "expired",
    created_at: now - 20 * 86400000,
    renewed_at: now - 20 * 86400000,
    expires_at: now - 5 * 86400000,
  }));

  await kv.put("access:demo-access-token-001", JSON.stringify({
    tenant_id: PREVIEW_TENANT_ID,
    plan: "year",
    plan_label: "年约 1 年",
    status: "active",
    created_at: now - 14 * 86400000,
    expires_at: now + 320 * 86400000,
    first_scan_at: now - 13 * 86400000,
    last_scan_at: now - 1800000,
    scan_count: 14,
    price_label: "演示口径（未接真实收款）",
  }));
  await kv.put("access:demo-access-token-002", JSON.stringify({
    tenant_id: "hosp-demo-002",
    plan: "trial7",
    plan_label: "试用 7 天",
    status: "expired",
    created_at: now - 18 * 86400000,
    expires_at: now - 5 * 86400000,
    first_scan_at: now - 17 * 86400000,
    last_scan_at: now - 6 * 86400000,
    scan_count: 3,
    price_label: "演示口径（未接真实收款）",
  }));

  await kv.put("renew:demo-renew-pending-001", JSON.stringify({
    tenant_id: PREVIEW_TENANT_ID,
    plan: "year",
    plan_label: "年约 1 年",
    status: "pending_confirm",
    created_at: now - 7200000,
    scanned_at: now - 3600000,
    scanned_by: PREVIEW_STAFF_USER,
    confirmed_at: null,
    price_label: "演示口径（未接真实收款）",
  }));
  await kv.put("renew:demo-renew-confirmed-001", JSON.stringify({
    tenant_id: PREVIEW_TENANT_ID,
    plan: "year",
    plan_label: "年约 1 年",
    status: "confirmed",
    created_at: now - 45 * 86400000,
    scanned_at: now - 45 * 86400000 + 600000,
    scanned_by: PREVIEW_STAFF_USER,
    confirmed_at: now - 45 * 86400000 + 1800000,
    confirmed_by: "admin",
    new_expires_at: now + 320 * 86400000,
    price_label: "演示口径（未接真实收款）",
  }));

  const r3Salt = "preview-salt-r3-01";
  const r3Hash = await previewPbkdf2(PREVIEW_STAFF_PASS, r3Salt);
  const nurseSalt = "preview-salt-nurse-01";
  const nurseHash = await previewPbkdf2(PREVIEW_STAFF_PASS, nurseSalt);
  const patientSalt = "preview-salt-patient-01";
  const patientHash = await previewPbkdf2(PREVIEW_STAFF_PASS, patientSalt);

  await kv.put("user:" + PREVIEW_PATIENT_USER, JSON.stringify({
    salt: patientSalt,
    hash: patientHash,
    staff: false,
    staff_roles: [],
    care_scopes: [{ tenant_id: PREVIEW_TENANT_ID, profile_id: "profile-demo-001" }],
    created: now - 30 * 86400000,
  }));
  await kv.put("user:" + PREVIEW_STAFF_USER, JSON.stringify({
    salt: r3Salt,
    hash: r3Hash,
    staff: true,
    staff_roles: ["R1", "R2", "R3", "R4", "R5", "R6"],
    care_scopes: [{ tenant_id: PREVIEW_TENANT_ID, profile_id: "staff" }],
    created: now - 30 * 86400000,
  }));
  await kv.put("user:demo-nurse", JSON.stringify({
    salt: nurseSalt,
    hash: nurseHash,
    staff: true,
    staff_roles: ["R2", "R5"],
    care_scopes: [{ tenant_id: PREVIEW_TENANT_ID, profile_id: "staff" }],
    created: now - 14 * 86400000,
  }));
  await ensurePreviewSessions(kv);

  const demoEvents = [
    { id: "ev-demo-0001", kind: "followup", occurred_at: new Date(now - 900000).toISOString(), visit_date: today, activity: "心内科复诊打卡", patient_name: "张*", phone_tail: "3812" },
    { id: "ev-demo-0002", kind: "journey", occurred_at: new Date(now - 2400000).toISOString(), activity: "惠民健康早筛流程" },
    { id: "ev-demo-0003", kind: "redeem", occurred_at: new Date(now - 5400000).toISOString(), activity: "惠民健康关怀打卡礼", prize: "便携血压记录本", serial: "A82K9M", patient_name: "李*", phone_tail: "6045" },
  ];
  for (const ev of demoEvents) {
    const at = Date.parse(ev.occurred_at);
    const key = `ev:${PREVIEW_TENANT_ID}:${month}:${String(at).padStart(13, "0")}:${ev.id}`;
    await kv.put(key, JSON.stringify(ev));
  }

  const backupId = "bk-demo-001";
  const backupData = { id: backupId, tenant_id: PREVIEW_TENANT_ID, created_at: now - 86400000, keys: { ["care:catalog:" + PREVIEW_TENANT_ID]: catalog } };
  await kv.put("backup:" + backupId, JSON.stringify(backupData));
  await kv.put("backupmeta:" + backupId, JSON.stringify({ id: backupId, tenant_id: PREVIEW_TENANT_ID, created_at: now - 86400000, count: 1, note: "本地预览自动快照" }));

  const auditItems = [
    { op: "staff-config-save", detail: PREVIEW_TENANT_ID + " 操作人:" + PREVIEW_STAFF_USER + " 版本:preview-v1", at: now - 1200000, ip: "127.0.0.1" },
    { op: "renewal-scan", detail: PREVIEW_TENANT_ID + " 扫码人:" + PREVIEW_STAFF_USER, at: now - 3600000, ip: "127.0.0.1" },
    { op: "access-create", detail: PREVIEW_TENANT_ID + " 年约 1 年", at: now - 18000000, ip: "127.0.0.1" },
    { op: "backup-run", detail: PREVIEW_TENANT_ID + " 快照 " + backupId, at: now - 86400000, ip: "127.0.0.1" },
    { op: "staff-login", detail: PREVIEW_STAFF_USER + " 登录院方工作台", at: now - 1000000, ip: "127.0.0.1" },
  ];
  for (let i = 0; i < auditItems.length; i++) {
    const item = auditItems[i];
    const day = new Date(item.at).toISOString().slice(0, 10);
    const key = `audit:console:${day}:${item.at}-d${i}`;
    await kv.put(key, JSON.stringify(item), { metadata: item });
  }
}

await seedLocalPreviewData(env.KV);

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

app.get("/api/preview/demo-session", async (_req, res) => {
  await ensurePreviewSessions(env.KV);
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    patient_token: PREVIEW_PATIENT_TOKEN,
    patient_user: PREVIEW_PATIENT_USER,
    staff_token: PREVIEW_STAFF_TOKEN,
    staff_user: PREVIEW_STAFF_USER,
    admin_token: PREVIEW_ADMIN_TOKEN,
    tenant_id: PREVIEW_TENANT_ID,
  });
});

app.get("/sw.js", (_req, res) => {
  res.type("application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.send(
    "self.addEventListener('install', function(){ self.skipWaiting(); });\n" +
    "self.addEventListener('activate', function(e){ e.waitUntil(caches.keys().then(function(ks){ return Promise.all(ks.map(function(k){ return caches.delete(k); })); }).then(function(){ return self.registration.unregister(); })); });\n"
  );
});

app.use(["/api", "/v1", "/s"], forwardToWorker);

const frontendDir = path.join(__dirname, "frontend");

function buildPreviewDock(active) {
  const bottom = active === "patient" ? "72px" : "14px";
  const linkStyle = (isOn, accent) =>
    `display:inline-flex;align-items:center;padding:6px 10px;border-radius:6px;font-size:12px;font-weight:600;text-decoration:none;white-space:nowrap;border:1px solid ${isOn ? accent : "rgba(148,163,184,.32)"};background:${isOn ? accent : "rgba(255,255,255,.08)"};color:${isOn ? "#fff" : "#e2e8f0"}`;
  return (
    `<nav aria-label="本地预览入口切换" style="position:fixed;left:10px;bottom:calc(${bottom} + env(safe-area-inset-bottom,0px));z-index:2147483647;display:flex;align-items:center;gap:5px;flex-wrap:wrap;max-width:calc(100vw - 20px);padding:5px 6px;border-radius:10px;background:rgba(15,23,42,.92);backdrop-filter:blur(8px);box-shadow:0 8px 24px rgba(2,6,23,.4);font-family:system-ui,-apple-system,sans-serif">` +
    `<a href="/" style="${linkStyle(active === "patient", "#0ea5e9")}">患者端</a>` +
    `<a href="/staff" style="${linkStyle(active === "staff", "#0d9488")}">医院工作台</a>` +
    `<a href="/console" style="${linkStyle(active === "console", "#2563eb")}">管理控制台</a>` +
    `<a href="/preview?p=${active}" style="${linkStyle(false, "#475569")}">尺寸框</a>` +
    `</nav>`
  );
}

function buildPortalHeadBootstrap(active) {
  if (active !== "patient" && active !== "staff" && active !== "console") return "";
  const accessCfgPayload = active === "patient" && seededPreviewCatalog
    ? JSON.stringify({
        t: Date.now(),
        x: JSON.stringify({
          n: seededPreviewCatalog.n,
          w: seededPreviewCatalog.w,
          c: seededPreviewCatalog.c,
          l: seededPreviewCatalog.l,
          splash: seededPreviewCatalog.splash,
          dept: seededPreviewCatalog.dept,
          tel: seededPreviewCatalog.tel,
          book: seededPreviewCatalog.book,
          vip: seededPreviewCatalog.vip,
          ann: seededPreviewCatalog.ann,
          pre: seededPreviewCatalog.pre,
          campus: seededPreviewCatalog.campus,
          sched: seededPreviewCatalog.sched,
          dis: seededPreviewCatalog.dis,
          rg: seededPreviewCatalog.rg,
          showRef: seededPreviewCatalog.showRef,
          hideRef: seededPreviewCatalog.hideRef,
          services: seededPreviewCatalog.services,
          options: seededPreviewCatalog.options,
          act: seededPreviewCatalog.act,
          ver: seededPreviewCatalog.catalog_version,
          tid: PREVIEW_TENANT_ID,
          up: "1",
          ai: "1",
        }),
        access_exp: Date.now() + 320 * 86400000,
        sub_exp: Date.now() + 320 * 86400000,
      })
    : "";
  return `<script>(function(){
  function patchStorage(name){
    try{var s=window[name];s.setItem('__ca_chk','1');s.removeItem('__ca_chk');return;}catch(e){}
    var mem=new Map();
    var shim={
      getItem:function(k){return mem.has(String(k))?mem.get(String(k)):null;},
      setItem:function(k,v){mem.set(String(k),String(v));},
      removeItem:function(k){mem.delete(String(k));},
      clear:function(){mem.clear();},
      key:function(i){return Array.from(mem.keys())[i]||null;},
      get length(){return mem.size;}
    };
    try{Object.defineProperty(window,name,{configurable:true,get:function(){return shim;}});}catch(err){
      try{
        var proto=window.Storage&&window.Storage.prototype;
        if(proto){
          var og=proto.getItem,os=proto.setItem,od=proto.removeItem;
          proto.getItem=function(k){try{return og.call(this,k);}catch(_){return mem.has(String(k))?mem.get(String(k)):null;}};
          proto.setItem=function(k,v){try{os.call(this,k,v);}catch(_){mem.set(String(k),String(v));}};
          proto.removeItem=function(k){try{od.call(this,k);}catch(_){mem.delete(String(k));}};
        }
      }catch(_2){}
    }
  }
  patchStorage('sessionStorage');
  patchStorage('localStorage');
  try{
    var q=new URLSearchParams(location.search);
    if(q.get('auto')==='1'){
      sessionStorage.removeItem('care.preview.manual');
      localStorage.removeItem('care.preview.manual');
    }
    var manual=q.get('manual')==='1'||sessionStorage.getItem('care.preview.manual')==='1'||localStorage.getItem('care.preview.manual')==='1';
    var custom=sessionStorage.getItem('care.preview.custom')==='1';
    ${accessCfgPayload ? `if(q.get('access')==='demo-access-token-001'){sessionStorage.setItem('companion.accesscfg.demo-access-token-001',${JSON.stringify(accessCfgPayload)});}` : ""}
    if(!manual && !custom){
      localStorage.setItem('companion.auth.token',${JSON.stringify(PREVIEW_PATIENT_TOKEN)});
      localStorage.setItem('companion.auth.user',${JSON.stringify(PREVIEW_PATIENT_USER)});
      localStorage.setItem('companion.auth.staff','0');
      if(!localStorage.getItem('companion.acct')){
        localStorage.setItem('companion.acct','{"priv":1}');
      }
      sessionStorage.removeItem('companion.guest');
      sessionStorage.setItem('care.staff.token',${JSON.stringify(PREVIEW_STAFF_TOKEN)});
      sessionStorage.setItem('care.staff.user',${JSON.stringify(PREVIEW_STAFF_USER)});
      sessionStorage.setItem('care.console.sess',${JSON.stringify(PREVIEW_ADMIN_TOKEN)});
    }
  }catch(e){}
})();</script>`;
}

function buildPortalBodyHelper(active) {
  if (active === "patient") {
    return `<script>(function(){
  var outBtn=document.getElementById('authOut');
  if(outBtn){
    outBtn.addEventListener('click',function(){
      if((outBtn.textContent||'').indexOf('退出')>=0){
        try{sessionStorage.setItem('care.preview.manual','1');localStorage.setItem('care.preview.manual','1');sessionStorage.removeItem('care.preview.custom');}catch(e){}
      }
    },true);
  }
  var form=document.getElementById('authForm');
  if(form){
    form.addEventListener('submit',function(){
      try{sessionStorage.removeItem('care.preview.manual');localStorage.removeItem('care.preview.manual');sessionStorage.setItem('care.preview.custom','1');}catch(e){}
    },true);
  }
  var card=document.querySelector('#authGate .auth-card');
  if(!card)return;
  var box=document.createElement('div');
  box.style.cssText='margin-top:14px;padding:12px;border-radius:10px;background:rgba(148,163,184,.12);border:1px solid rgba(148,163,184,.3);font-size:12.5px;line-height:1.55;text-align:left';
  var p=document.createElement('div');
  p.textContent='当前为本地预览沙箱，数据与线上隔离（线上真实账号不能直接在此登录）。本地演示账号：demo-patient / 密码：demo123456';
  var b=document.createElement('button');
  b.type='button';
  b.textContent='一键免密进入演示患者端';
  b.style.cssText='margin-top:10px;width:100%;min-height:42px;border:0;border-radius:8px;background:#0ea5e9;color:#fff;font:inherit;font-weight:600;cursor:pointer';
  b.addEventListener('click',function(){
    try{
      sessionStorage.removeItem('care.preview.manual');
      localStorage.removeItem('care.preview.manual');
      sessionStorage.removeItem('care.preview.custom');
      sessionStorage.removeItem('companion.guest');
      localStorage.setItem('companion.auth.token',${JSON.stringify(PREVIEW_PATIENT_TOKEN)});
      localStorage.setItem('companion.auth.user',${JSON.stringify(PREVIEW_PATIENT_USER)});
      localStorage.setItem('companion.auth.staff','0');
    }catch(e){}
    location.reload();
  });
  box.appendChild(p);box.appendChild(b);
  card.appendChild(box);
})();</script>`;
  }
  if (active !== "staff" && active !== "console") return "";
  const isStaff = active === "staff";
  const tip = isStaff
    ? "当前为本地预览沙箱，数据与线上隔离（线上真实账号不能直接在此登录）。本地演示账号：demo-r3 / 密码：demo123456"
    : "当前为本地预览沙箱，密钥与线上 Cloudflare Secrets 隔离。本地演示密钥：" + String(env.ADMIN_KEY);
  const btnText = isStaff ? "一键免密进入演示工作台" : "一键免密进入演示控制台";
  return `<script>(function(){
  var lo=document.getElementById('logout');
  if(lo){lo.addEventListener('click',function(){try{sessionStorage.setItem('care.preview.manual','1');localStorage.setItem('care.preview.manual','1');sessionStorage.removeItem('care.preview.custom');}catch(e){}},true);}
  var form=document.getElementById('loginForm');
  if(!form)return;
  form.addEventListener('submit',function(){
    try{sessionStorage.removeItem('care.preview.manual');localStorage.removeItem('care.preview.manual');sessionStorage.setItem('care.preview.custom','1');}catch(e){}
  },true);
  var box=document.createElement('div');
  box.style.cssText='margin-top:14px;padding:12px;border-radius:8px;background:#f8fafc;border:1px solid #cbd5e1;font-size:12.5px;line-height:1.55;color:#334155';
  var p=document.createElement('div');
  p.textContent=${JSON.stringify(tip)};
  var b=document.createElement('button');
  b.type='button';
  b.textContent=${JSON.stringify(btnText)};
  b.style.cssText='margin-top:10px;width:100%;min-height:42px;border:0;border-radius:8px;background:${isStaff ? "#0f766e" : "#2563eb"};color:#fff;font:inherit;font-weight:600;cursor:pointer';
  b.addEventListener('click',function(){
    try{
      sessionStorage.removeItem('care.preview.manual');
      localStorage.removeItem('care.preview.manual');
      sessionStorage.removeItem('care.preview.custom');
      sessionStorage.setItem('care.staff.token',${JSON.stringify(PREVIEW_STAFF_TOKEN)});
      sessionStorage.setItem('care.staff.user',${JSON.stringify(PREVIEW_STAFF_USER)});
      sessionStorage.setItem('care.console.sess',${JSON.stringify(PREVIEW_ADMIN_TOKEN)});
    }catch(e){}
    location.reload();
  });
  box.appendChild(p);box.appendChild(b);
  form.parentNode.insertBefore(box,form.nextSibling);
})();</script>`;
}

function sendHtmlPage(fileName, active) {
  const filePath = path.join(frontendDir, fileName);
  return async (req, res) => {
    if (active === "patient" || active === "staff" || active === "console") {
      await ensurePreviewSessions(env.KV);
    }
    let html = fs.readFileSync(filePath, "utf8");
    const headBoot = buildPortalHeadBootstrap(active);
    if (headBoot) {
      html = html.includes("</head>") ? html.replace("</head>", headBoot + "</head>") : headBoot + html;
    }
    const bodyHelper = buildPortalBodyHelper(active);
    if (bodyHelper) {
      html = html.includes("</body>") ? html.replace("</body>", bodyHelper + "</body>") : html + bodyHelper;
    }
    if (active && req.query.embed !== "1") {
      const dock = buildPreviewDock(active);
      html = html.includes("</body>") ? html.replace("</body>", dock + "</body>") : html + dock;
    }
    res.type("text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.send(html);
  };
}

app.get(["/", "/index.html"], sendHtmlPage("index.html", "patient"));
app.get(["/staff", "/staff.html"], sendHtmlPage("staff.html", "staff"));
app.get(["/console", "/console.html"], sendHtmlPage("console.html", "console"));
app.get(["/preview", "/preview.html"], sendHtmlPage("preview.html", ""));

app.use(express.static(frontendDir, {
  index: "index.html",
  extensions: ["html"],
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
  return sendHtmlPage("index.html", "patient")(req, res);
});

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";

app.listen(PORT, HOST, () => {
  console.log(`就医伴侣 server listening on http://${HOST}:${PORT}`);
});
