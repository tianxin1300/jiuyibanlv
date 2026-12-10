import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { careEnv, makeCatalog, makeService } from "./care-test-helpers.mjs";

const ctx = { waitUntil() {} };
const ADMIN = "test-admin-key-not-real";

function call(env, path, { method = "GET", body, token = "", ip = "10.1.0.1", headers: extraHeaders = {} } = {}) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": ip, ...extraHeaders };
  if (token) headers.Authorization = "Bearer " + token;
  return worker.fetch(new Request("https://worker.test" + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env, ctx);
}
const adminLogin = async (env, ip = "10.1.0.2") => {
  const r = await call(env, "/api/admin/login", { method: "POST", body: { key: ADMIN }, ip });
  return (await r.json()).token;
};

test("院方接口只认已开通的院方账号", async () => {
  const env = careEnv();
  assert.equal((await call(env, "/api/staff/me")).status, 401);
  assert.equal((await call(env, "/api/staff/me", { token: "alice-token" })).status, 403);
  env.KV.seed("user:carol", { staff: true, staff_roles: ["R5", "R3"], care_scopes: [{ tenant_id: "tenant1", profile_id: "staff1" }] });
  env.KV.seed("token:carol-token", "carol");
  const ok = await call(env, "/api/staff/me", { token: "carol-token" });
  assert.equal(ok.status, 200);
  const d = await ok.json();
  assert.deepEqual(d.roles, ["R3", "R5"]);
  assert.deepEqual(d.tenant_ids, ["tenant1"]);
});

test("院方只能读自己医院的配置", async () => {
  const env = careEnv();
  env.KV.seed("user:carol", { staff: true, staff_roles: ["R5"], care_scopes: [{ tenant_id: "tenant1", profile_id: "staff1" }] });
  env.KV.seed("token:carol-token", "carol");
  const own = await call(env, "/api/staff/config?tenant_id=tenant1", { token: "carol-token" });
  assert.equal(own.status, 200);
  const d = await own.json();
  assert.equal(d.tenant_id, "tenant1");
  assert.equal(d.valid, true);
  assert.equal(d.catalog.catalog_version, "v1");
  assert.equal((await call(env, "/api/staff/config?tenant_id=tenant2", { token: "carol-token" })).status, 403);
  assert.equal((await call(env, "/api/staff/config?tenant_id=tenant1", { token: "alice-token" })).status, 403);
});

test("管理员开通院方账号后，角色权限按分配生效，停用后立即失效", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN };
  const token = await adminLogin(env);
  const saved = await call(env, "/api/admin/staff", { method: "POST", token, body: { user: "alice", tenant_id: "tenant1", roles: ["R5", "r5", "R6"] } });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody.roles, ["R5", "R6"]);

  const me = await (await call(env, "/api/staff/me", { token: "alice-token" })).json();
  assert.deepEqual(me.roles, ["R5", "R6"]);

  const forbidden = await call(env, "/api/chat", { method: "POST", token: "alice-token", body: { role: "R3", text: "测试" } });
  assert.equal(forbidden.status, 403);
  assert.equal((await forbidden.json()).code, "CARE_ROLE_FORBIDDEN");

  const list = await (await call(env, "/api/admin/staff", { token })).json();
  assert.equal(list.staff.some((s) => s.username === "alice" && s.staff), true);

  const off = await call(env, "/api/admin/staff", { method: "POST", token, body: { user: "alice", enabled: false } });
  assert.equal(off.status, 200);
  assert.equal((await call(env, "/api/staff/me", { token: "alice-token" })).status, 403);
});

test("管理员读写医院配置：非法目录被拒绝，合法目录落 KV", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN };
  const token = await adminLogin(env, "10.1.0.3");

  const got = await call(env, "/api/admin/config?tenant_id=tenant1", { token });
  assert.equal(got.status, 200);
  assert.equal((await got.json()).valid, true);

  const bad = await call(env, "/api/admin/config", { method: "PUT", token, body: { tenant_id: "tenant1", catalog: { catalog_version: "v2", options: {}, services: {} } } });
  assert.equal(bad.status, 422);

  const good = makeCatalog("v2");
  const put = await call(env, "/api/admin/config", { method: "PUT", token, body: { tenant_id: "tenant1", catalog: good } });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).catalog_version, "v2");

  const after = await (await call(env, "/api/admin/config?tenant_id=tenant1", { token })).json();
  assert.equal(after.catalog.catalog_version, "v2");

  assert.equal((await call(env, "/api/admin/config?tenant_id=tenant9", { token })).status, 404);
});

test("未登录不能调用院方或管理员接口", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN };
  assert.equal((await call(env, "/api/admin/staff")).status, 401);
  assert.equal((await call(env, "/api/admin/config?tenant_id=tenant1")).status, 401);
  assert.equal((await call(env, "/api/staff/config?tenant_id=tenant1")).status, 401);
});

async function seedStaff(env, roles = ["R3"], tenant = "tenant1", username = "carol") {
  env.KV.seed("user:" + username, { staff: true, staff_roles: roles, care_scopes: [{ tenant_id: tenant, profile_id: "staff" }] });
  env.KV.seed("token:" + username + "-token", username);
}
async function createAccess(env, admin, plan = "year", tenant = "tenant1") {
  const r = await call(env, "/api/admin/access", { method: "POST", token: admin, body: { tenant_id: tenant, plan } });
  assert.equal(r.status, 200);
  return (await r.json()).record;
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(16).fill(0)]);
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
const WEBP_BYTES = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

function imageCall(env, path, { method = "POST", bytes, mime = "image/png", token = "carol-token", contentLength } = {}) {
  const headers = {};
  if (token) headers.Authorization = "Bearer " + token;
  if (method !== "GET") {
    headers["Content-Type"] = mime;
    if (contentLength != null) headers["Content-Length"] = String(contentLength);
  }
  return worker.fetch(new Request("https://worker.test" + path, {
    method, headers, body: method === "GET" ? undefined : bytes
  }), env, ctx);
}

function makePublicCatalog() {
  const catalog = makeCatalog("hospital-selected-version");
  Object.assign(catalog, {
    n: "完整同步医院", w: "医院公开配置欢迎语", c: "#123abc", l: "asset:logo-published",
    splash: "就诊资料仅由患者自行整理", dept: ["全科", "儿科", "妇产科"],
    tel: { n: "总服务台", num: "010-12345678" },
    book: { n: "官方预约", url: "https://hospital.example/book" },
    vip: [{ t: "就诊引导", d: "服务内容以院内公示为准" }],
    ann: [{ t: "门诊通知", d: "节假日排班已更新", date: "2026-11-23" }],
    pre: [{ t: "检查前准备", d: "具体要求请听从医生安排" }],
    campus: [{ n: "东院区", addr: "示例路1号", tel: "010-12345678" }],
    sched: [{ wd: "周一", ap: "上午", dp: "全科", dr: "示例医生", nt: "以当日号源为准", st: "08:00", et: "12:00" }],
    dis: ["高血压", "糖尿病"], rg: { 收缩压: [90, 140], 空腹血糖: [3.9, 6.1] },
    showRef: true, hideRef: false,
    tenant_id: "tenant2", tier: "hospital-forged", trial: true,
    up: "https://forged.example/upload", tk: "b".repeat(64), ai: "https://forged.example/ai",
    icp: "伪造备案", gaba: "伪造备案"
  });
  catalog.services = {};
  catalog.options = {};
  for (const [serviceType, count] of [["project", 12], ["benefit", 12]]) {
    for (let index = 0; index < count; index += 1) {
      const id = `${serviceType}-${index}`;
      const service = makeService(id);
      Object.assign(service, {
        name: `${serviceType === "project" ? "医院项目" : "惠民服务"}${index}`,
        department: `科室${index}`, price: `公示价格${index}`, clinic_hours: `门诊时间${index}`,
        materials: [`材料${index}`], booking_channel: `预约渠道${index}`,
        image_url: `asset:${id}-image`, service_type: serviceType
      });
      service.steps = service.steps.map((step, stepIndex) => ({
        ...step, text: `${service.name}第${stepIndex + 1}步`, materials: [`步骤材料${stepIndex + 1}`],
        time: `步骤时间${stepIndex + 1}`, location: `步骤地点${stepIndex + 1}`,
        official_url: `https://hospital.example/${id}/${stepIndex + 1}`
      }));
      catalog.services[id] = service;
      catalog.options[`option-${id}`] = id;
    }
  }
  catalog.act = [{
    id: "health-draw", service_id: "benefit-0", t: "惠民健康礼", kind: "wheel", per: "day", need: 2,
    start: "2026-11-01", end: "2026-12-31", valid: 30, pin: "1234",
    rule: "按活动规则参与", note: "不承诺中奖",
    items: [
      { t: "健康手册", d: "凭凭证领取", g: "参与奖", q: "100份", w: 80, n: false },
      { t: "谢谢参与", d: "欢迎下次参与", g: "", q: "", w: 20, n: true }
    ]
  }];
  return catalog;
}

test("两类二维码分开生成和计数，患者码不会给已有医院偷偷续期", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN }, admin = await adminLogin(env);
  const access = await createAccess(env, admin, "trial7");
  assert.match(access.url, /^https:\/\/worker\.test\/\?hospital=tenant1&access=/);
  assert.equal(access.plan_label, "试用 7 天");
  assert.equal(access.price_label, "价格口径待确认");
  const firstSub = await env.KV.get("sub:tenant1", "json");
  assert.equal(firstSub.expires_at, access.expires_at);

  const oldExpiry = firstSub.expires_at;
  await createAccess(env, admin, "year");
  assert.equal((await env.KV.get("sub:tenant1", "json")).expires_at, oldExpiry);
  const renewed = await call(env, "/api/admin/renewals", { method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "year" } });
  assert.equal(renewed.status, 200);
  const renewal = (await renewed.json()).record;
  assert.equal(renewal.status, "pending_payment");
  assert.match(renewal.url, /\/staff\.html\?renew=/);
  assert.equal((await env.KV.get("sub:tenant1", "json")).expires_at, oldExpiry);

  const accesses = await (await call(env, "/api/admin/access", { token: admin })).json();
  const renewals = await (await call(env, "/api/admin/renewals", { token: admin })).json();
  assert.equal(accesses.rows.length, 2);
  assert.equal(renewals.rows.length, 1);
  assert.notEqual(accesses.rows[0].id, renewal.id);
  const overview = await (await call(env, "/api/admin/overview", { token: admin })).json();
  assert.equal(overview.counts.patient_qr, 2);
  assert.equal(overview.counts.renewal_qr, 1);
  assert.equal(overview.counts.pending_renewals, 0);
  assert.equal((await call(env, "/api/admin/renewals", { method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "trial7" } })).status, 422);
});

test("公开患者访问同时校验患者码和医院订阅，并只返回院方服务配置", async () => {
  const catalog = makeCatalog();
  catalog.services.svcB.service_type = "benefit";
  catalog.hospital_name = "测试医院";
  const env = { ...careEnv(catalog), ADMIN_KEY: ADMIN }, admin = await adminLogin(env);
  const access = await createAccess(env, admin);
  const path = "/api/public/access?tenant_id=tenant1&token=" + access.id;
  const ok = await call(env, path);
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.config.n, "测试医院");
  assert.equal(data.config.show.length, 1);
  assert.equal(data.config.benefits.length, 1);
  assert.equal(data.config.jny.length, 2);
  assert.equal(data.config.act.length, 0);

  const rec = await env.KV.get("access:" + access.id, "json");
  env.KV.seed("access:" + access.id, { ...rec, expires_at: Date.now() - 1 });
  const ownExpired = await call(env, path);
  assert.equal(ownExpired.status, 403);
  assert.equal((await ownExpired.json()).code, "ACCESS_EXPIRED");

  env.KV.seed("access:" + access.id, { ...rec, expires_at: Date.now() + 86400000 });
  env.KV.seed("sub:tenant1", { status: "active", expires_at: Date.now() - 1 });
  const hospitalExpired = await call(env, path);
  assert.equal(hospitalExpired.status, 403);
  const locked = await hospitalExpired.json();
  assert.equal(locked.code, "HOSPITAL_EXPIRED");
  assert.equal(locked.msg, "医院服务已到期，请联系医院续期");
  assert.equal(locked.config, undefined);
});

test("续费必须院方扫码再由管理员确认，续期只解医院锁", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN }, admin = await adminLogin(env);
  await seedStaff(env);
  const access = await createAccess(env, admin);
  const originalAccessExpiry = access.expires_at;
  env.KV.seed("sub:tenant1", { tenant_id: "tenant1", status: "active", expires_at: Date.now() - 1000 });
  const made = await call(env, "/api/admin/renewals", { method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "trial" } });
  const renewal = (await made.json()).record;
  assert.equal((await call(env, "/api/admin/renewals/confirm", { method: "POST", token: admin, body: { id: renewal.id } })).status, 409);

  await seedStaff(env, ["R3"], "tenant2", "other");
  assert.equal((await call(env, "/api/staff/renewals/scan", { method: "POST", token: "other-token", body: { tenant_id: "tenant2", token: renewal.id } })).status, 404);
  const scanned = await call(env, "/api/staff/renewals/scan", { method: "POST", token: "carol-token", body: { tenant_id: "tenant1", token: renewal.id } });
  assert.equal(scanned.status, 200);
  assert.equal((await scanned.json()).status, "pending_confirm");
  assert.equal((await call(env, "/api/public/access?token=" + access.id)).status, 403);

  const confirmed = await call(env, "/api/admin/renewals/confirm", { method: "POST", token: admin, body: { id: renewal.id } });
  assert.equal(confirmed.status, 200);
  const result = await confirmed.json();
  assert.equal(result.subscription.state, "active");
  assert.ok(result.subscription.expires_at > Date.now() + 29 * 86400000);
  assert.equal(result.record.scanned_by, "carol");
  assert.match(result.msg, /未发生真实扣款/);
  const publicAgain = await call(env, "/api/public/access?token=" + access.id);
  assert.equal(publicAgain.status, 200);
  assert.equal((await env.KV.get("access:" + access.id, "json")).expires_at, originalAccessExpiry);
  assert.equal((await call(env, "/api/admin/renewals/confirm", { method: "POST", token: admin, body: { id: renewal.id } })).status, 409);

  const rec = await env.KV.get("access:" + access.id, "json");
  env.KV.seed("access:" + access.id, { ...rec, expires_at: Date.now() - 1 });
  assert.equal((await (await call(env, "/api/public/access?token=" + access.id)).json()).code, "ACCESS_EXPIRED");
});

test("R3 只能修改本院配置，其他岗位和其他医院均被拒绝", async () => {
  const env = careEnv();
  for (const role of ["R1", "R2", "R4", "R5", "R6"]) {
    await seedStaff(env, [role]);
    assert.equal((await call(env, "/api/staff/config?tenant_id=tenant1", { token: "carol-token" })).status, 200);
    assert.equal((await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: makeCatalog("v2") } })).status, 403);
  }
  await seedStaff(env, ["R3"]);
  assert.equal((await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant2", catalog: makeCatalog("v2") } })).status, 403);
  assert.equal((await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: {} } })).status, 422);
  const saved = await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: makeCatalog("v2") } });
  assert.equal(saved.status, 200);
  const version = (await env.KV.get("care:catalog:tenant1", "json")).catalog_version;
  assert.match(version, /^staff-/);
  assert.notEqual(version, "v2");
  assert.equal((await saved.json()).catalog_version, version);
});

test("R3 管理本院已有注册人员，不能接管其他医院的院方账号", async () => {
  const env = careEnv();
  await seedStaff(env, ["R3"]);
  env.KV.seed("user:dave", { care_scopes: [] });
  const assigned = await call(env, "/api/staff/members", { method: "POST", token: "carol-token", body: { tenant_id: "tenant1", user: "dave", roles: ["R1", "R5"] } });
  assert.equal(assigned.status, 200);
  assert.deepEqual((await assigned.json()).roles, ["R1", "R5"]);
  assert.equal((await call(env, "/api/staff/me", { token: "alice-token" })).status, 403);
  const list = await (await call(env, "/api/staff/members?tenant_id=tenant1", { token: "carol-token" })).json();
  assert.equal(list.staff.some((s) => s.username === "dave"), true);

  env.KV.seed("user:shared", { staff: true, staff_roles: ["R3"], care_scopes: [{ tenant_id: "tenant2" }] });
  assert.equal((await call(env, "/api/staff/members", { method: "POST", token: "carol-token", body: { tenant_id: "tenant1", user: "shared", roles: ["R1"] } })).status, 409);
  const disabled = await call(env, "/api/staff/members", { method: "POST", token: "carol-token", body: { tenant_id: "tenant1", user: "dave", enabled: false } });
  assert.equal(disabled.status, 200);
  assert.equal((await env.KV.get("user:dave", "json")).staff, false);
  await seedStaff(env, ["R5"], "tenant1", "limited");
  assert.equal((await call(env, "/api/staff/members?tenant_id=tenant1", { token: "limited-token" })).status, 403);
});

test("管理员会话、院方会话和患者公开码不能混用", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN }, admin = await adminLogin(env);
  await seedStaff(env);
  const access = await createAccess(env, admin);
  assert.equal((await call(env, "/api/staff/me", { token: admin })).status, 401);
  assert.equal((await call(env, "/api/admin/overview", { token: "carol-token" })).status, 401);
  assert.equal((await call(env, "/api/staff/billing?tenant_id=tenant1", { token: "alice-token" })).status, 403);
  assert.equal((await call(env, "/api/public/access?token=" + access.id)).status, 200);
  const billing = await (await call(env, "/api/staff/billing?tenant_id=tenant1", { token: "carol-token" })).json();
  assert.equal(billing.subscription.state, "active");
  assert.equal(billing.price_label, "价格口径待确认");
});

test("R3 发布后完整同步公开资料且不截断，控制台字段和订阅只能保留原值", async () => {
  const protectedCatalog = makeCatalog("v1");
  const protectedFields = {
    tenant_id: "tenant1", tier: "contract-year", trial: false,
    up: "https://control.example/upload", tk: "a".repeat(64), ai: "https://control.example/ai",
    icp: "控制台备案号", gaba: "控制台公安备案号"
  };
  Object.assign(protectedCatalog, protectedFields);
  const env = { ...careEnv(protectedCatalog), ADMIN_KEY: ADMIN };
  const admin = await adminLogin(env);
  await seedStaff(env);
  const access = await createAccess(env, admin);
  const subscriptionBefore = await env.KV.get("sub:tenant1", "json");

  const saved = await call(env, "/api/staff/config", {
    method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: makePublicCatalog() }
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  const stored = await env.KV.get("care:catalog:tenant1", "json");
  assert.match(stored.catalog_version, /^staff-/);
  assert.notEqual(stored.catalog_version, "hospital-selected-version");
  assert.equal(savedBody.catalog_version, stored.catalog_version);
  for (const [key, value] of Object.entries(protectedFields)) assert.deepEqual(stored[key], value, `${key} 不得被院方篡改`);
  assert.deepEqual(await env.KV.get("sub:tenant1", "json"), subscriptionBefore);

  const response = await call(env, "/api/public/access?tenant_id=tenant1&token=" + access.id);
  assert.equal(response.status, 200);
  const config = (await response.json()).config;
  assert.equal(config.ver, stored.catalog_version);
  assert.equal(config.tid, "tenant1");
  assert.equal(config.tenant_id, undefined);
  for (const key of ["n", "w", "c", "l", "splash", "dept", "tel", "book", "vip", "ann", "pre", "campus", "sched", "dis", "rg", "showRef", "hideRef"]) {
    assert.deepEqual(config[key], stored[key], `${key} 应同步到患者端`);
  }
  for (const key of ["tier", "trial", "up", "ai", "icp", "gaba"]) assert.deepEqual(config[key], protectedFields[key]);
  assert.equal(Object.hasOwn(config, "tk"), false);
  assert.equal(config.show.length, 12);
  assert.equal(config.benefits.length, 12);
  assert.equal(config.jny.length, 24);
  assert.deepEqual(config.act, stored.act);

  for (const card of [...config.show, ...config.benefits]) {
    const service = stored.services[card.service_id];
    assert.equal(card.t, service.name);
    assert.equal(card.department, service.department);
    assert.equal(card.clinic_hours, service.clinic_hours);
    assert.equal(card.price, service.price);
    assert.deepEqual(card.materials, service.materials);
    assert.equal(card.booking_channel, service.booking_channel);
    assert.equal(card.service_type, service.service_type);
    assert.equal(card.img, service.image_url);
    assert.deepEqual(card.option_ids, [`option-${service.service_id}`]);
  }
  for (const flow of config.jny) {
    const service = stored.services[flow.service_id];
    assert.equal(flow.steps.length, 7);
    assert.deepEqual(flow.option_ids, [`option-${service.service_id}`]);
    assert.equal(flow.img, service.image_url);
    flow.steps.forEach((step, index) => {
      const source = service.steps[index];
      assert.equal(step.step, index + 1);
      assert.equal(step.t, source.text);
      assert.deepEqual(step.materials, source.materials);
      assert.equal(step.time, source.time);
      assert.equal(step.location, source.location);
      assert.equal(step.official_url, source.official_url);
    });
  }
});

test("PNG/JPEG/WebP 可上传预览，患者只能读已发布图片且图片请求不增加扫码次数", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN };
  const admin = await adminLogin(env);
  await seedStaff(env);
  const access = await createAccess(env, admin);
  const assets = {};

  for (const [mime, bytes] of [["image/png", PNG_BYTES], ["image/jpeg", JPEG_BYTES], ["image/webp", WEBP_BYTES]]) {
    const uploaded = await imageCall(env, "/api/staff/config/image?tenant_id=tenant1&service_id=svcA", { mime, bytes });
    assert.equal(uploaded.status, 200);
    const body = await uploaded.json();
    assert.equal(body.mime, mime);
    assert.equal(body.size, bytes.length);
    assert.match(body.image_url, /^asset:/);
    assets[mime] = { ...body, bytes };
    const object = await env.KV.getWithMetadata(`catalog/tenant1/${body.asset_id}`, "arrayBuffer");
    assert.equal(object.metadata.tenant_id, "tenant1");
    assert.equal(object.metadata.service_id, "svcA");
    assert.equal(object.metadata.contentType, mime);
    assert.deepEqual(new Uint8Array(object.value), bytes);
    const preview = await imageCall(env, `/api/staff/config/image?tenant_id=tenant1&asset_id=${body.asset_id}`, { method: "GET" });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("Content-Type"), mime);
    assert.deepEqual(new Uint8Array(await preview.arrayBuffer()), bytes);
  }

  const png = assets["image/png"], webp = assets["image/webp"];
  const publicPath = (assetId, tenant = "tenant1") => `/api/public/catalog-image?access=${access.id}&tenant_id=${tenant}&asset_id=${assetId}`;
  assert.equal((await imageCall(env, publicPath(png.asset_id), { method: "GET", token: "" })).status, 404);
  assert.equal((await imageCall(env, publicPath(png.asset_id, "tenant2"), { method: "GET", token: "" })).status, 404);

  await seedStaff(env, ["R5"], "tenant1", "limited");
  assert.equal((await imageCall(env, "/api/staff/config/image?tenant_id=tenant1", { token: "limited-token", bytes: PNG_BYTES })).status, 403);
  assert.equal((await imageCall(env, `/api/staff/config/image?tenant_id=tenant1&asset_id=${png.asset_id}`, { method: "GET", token: "limited-token" })).status, 200);
  await seedStaff(env, ["R3"], "tenant2", "other");
  assert.equal((await imageCall(env, `/api/staff/config/image?tenant_id=tenant1&asset_id=${png.asset_id}`, { method: "GET", token: "other-token" })).status, 403);

  const catalog = makeCatalog("png-draft");
  catalog.services.svcA.image_url = png.image_url;
  assert.equal((await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog } })).status, 200);
  const published = await imageCall(env, publicPath(png.asset_id), { method: "GET", token: "" });
  assert.equal(published.status, 200);
  assert.equal(published.headers.get("Content-Type"), "image/png");
  assert.equal(published.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(published.headers.get("Content-Disposition"), "inline");
  assert.match(published.headers.get("Cache-Control"), /private/);
  assert.deepEqual(new Uint8Array(await published.arrayBuffer()), PNG_BYTES);
  assert.equal((await imageCall(env, publicPath(webp.asset_id), { method: "GET", token: "" })).status, 404);

  catalog.services.svcA.image_url = webp.image_url;
  assert.equal((await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog } })).status, 200);
  assert.equal((await imageCall(env, publicPath(webp.asset_id), { method: "GET", token: "" })).status, 200);
  assert.equal((await imageCall(env, publicPath(png.asset_id), { method: "GET", token: "" })).status, 404);
  assert.ok((await env.KV.getWithMetadata(`catalog/tenant1/${png.asset_id}`, "arrayBuffer")).value, "替换发布后旧文件仍应保留缓冲");

  const accessRecord = await env.KV.get("access:" + access.id, "json");
  const subscription = await env.KV.get("sub:tenant1", "json");
  env.KV.seed("access:" + access.id, { ...accessRecord, expires_at: Date.now() - 1 });
  assert.equal((await (await imageCall(env, publicPath(webp.asset_id), { method: "GET", token: "" })).json()).code, "ACCESS_EXPIRED");
  env.KV.seed("access:" + access.id, accessRecord);
  env.KV.seed("sub:tenant1", { ...subscription, expires_at: Date.now() - 1 });
  assert.equal((await (await imageCall(env, publicPath(webp.asset_id), { method: "GET", token: "" })).json()).code, "HOSPITAL_EXPIRED");
  assert.equal((await env.KV.get("access:" + access.id, "json")).scan_count, accessRecord.scan_count);
});

test("上传拒绝超限、空文件、GIF/SVG、伪造 MIME 和异常魔数", async () => {
  const env = { ...careEnv() };
  await seedStaff(env);
  const path = "/api/staff/config/image?tenant_id=tenant1";
  assert.equal((await imageCall(env, path, { bytes: new Uint8Array(2 * 1024 * 1024 + 1) })).status, 413);
  assert.equal((await imageCall(env, path, { bytes: PNG_BYTES, contentLength: 2 * 1024 * 1024 + 1 })).status, 413);
  assert.equal((await imageCall(env, path, { bytes: new Uint8Array() })).status, 422);
  for (const [mime, bytes] of [
    ["image/jpeg", PNG_BYTES],
    ["image/png", JPEG_BYTES],
    ["image/gif", new TextEncoder().encode("GIF89a-not-an-upload")],
    ["image/svg+xml", new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")],
    ["image/png", Uint8Array.from([0x89, 0x50, 0x4e, 0x47])]
  ]) {
    const response = await imageCall(env, path, { mime, bytes });
    assert.equal(response.status, 415);
    assert.equal((await response.json()).code, "IMAGE_TYPE_INVALID");
  }
  assert.equal([...env.KV.data.keys()].filter((key) => key.startsWith("catalog/")).length, 0);
});

test("目录写入失败不假报发布成功，也不删除或替换旧公开图片", async () => {
  const current = makeCatalog("v1");
  current.services.svcA.image_url = "asset:old-public";
  const env = { ...careEnv(current), ADMIN_KEY: ADMIN };
  await env.KV.put("catalog/tenant1/old-public", PNG_BYTES, { metadata: { contentType: "image/png", size: PNG_BYTES.length } });
  const admin = await adminLogin(env);
  await seedStaff(env);
  const access = await createAccess(env, admin);
  const candidate = makeCatalog("new-draft");
  candidate.services.svcA.image_url = "asset:new-unpublished";

  env.KV.failKey = "care:catalog:tenant1";
  const failed = await call(env, "/api/staff/config", { method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: candidate } });
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).ok, false);
  env.KV.failKey = "";
  assert.equal((await env.KV.get("care:catalog:tenant1", "json")).services.svcA.image_url, "asset:old-public");
  assert.ok((await env.KV.getWithMetadata("catalog/tenant1/old-public", "arrayBuffer")).value);
  const oldImage = await imageCall(env, `/api/public/catalog-image?access=${access.id}&tenant_id=tenant1&asset_id=old-public`, { method: "GET", token: "" });
  assert.equal(oldImage.status, 200);
  const newImage = await imageCall(env, `/api/public/catalog-image?access=${access.id}&tenant_id=tenant1&asset_id=new-unpublished`, { method: "GET", token: "" });
  assert.equal(newImage.status, 404);
});

test("患者与续费二维码跟随 OSS/COS 前端来源，并支持显式公开地址覆盖", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN };
  const admin = await adminLogin(env);
  const ossOrigin = "https://demo-bucket.oss-cn-beijing.aliyuncs.com";
  const cosOrigin = "https://demo-bucket.cos.ap-beijing.myqcloud.com";

  const accessResponse = await call(env, "/api/admin/access", {
    method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "trial7" },
    headers: { Origin: ossOrigin }
  });
  assert.equal(accessResponse.status, 200);
  const access = (await accessResponse.json()).record;
  assert.ok(access.url.startsWith(ossOrigin + "/?hospital=tenant1&access="));
  assert.equal(accessResponse.headers.get("Access-Control-Allow-Origin"), "*");

  const renewalResponse = await call(env, "/api/admin/renewals", {
    method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "year" },
    headers: { Origin: cosOrigin }
  });
  assert.equal(renewalResponse.status, 200);
  const renewal = (await renewalResponse.json()).record;
  assert.ok(renewal.url.startsWith(cosOrigin + "/staff.html?renew="));

  const listed = await (await call(env, "/api/admin/access", {
    token: admin, headers: { Referer: cosOrigin + "/console.html" }
  })).json();
  assert.ok(listed.rows[0].url.startsWith(cosOrigin + "/?hospital=tenant1&access="));

  const configured = { ...env, PATIENT_BASE_URL: "https://demo-bucket.oss-cn-beijing.aliyuncs.com/patient/" };
  const overridden = await call(configured, "/api/admin/access", {
    method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "trial7" },
    headers: { Origin: cosOrigin }
  });
  const overriddenRecord = (await overridden.json()).record;
  assert.ok(overriddenRecord.url.startsWith("https://demo-bucket.oss-cn-beijing.aliyuncs.com/patient/?hospital=tenant1&access="));
});

test("两档制（通用版 basic / 智能版 up）：通用版开放全部非 AI 功能并拦截智能端，可由控制台切换恢复", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN, DEEPSEEK_KEY: "test-ds-key" };
  const admin = await adminLogin(env, "10.1.0.9");
  await seedStaff(env, ["R3"], "tenant1", "carol");

  const badTier = await call(env, "/api/admin/tenants/tier", {
    method: "POST", token: admin, body: { tenant_id: "tenant1", tier: "enterprise" }
  });
  assert.equal(badTier.status, 422);

  const created = await call(env, "/api/admin/access", {
    method: "POST", token: admin, body: { tenant_id: "tenant1", plan: "year", tier: "basic" }
  });
  assert.equal(created.status, 200);
  const access = (await created.json()).record;
  assert.equal(access.tier, "basic");
  assert.equal(access.tier_label, "通用版（全功能·无智能端）");

  const tenantsRes = await (await call(env, "/api/admin/tenants", { token: admin })).json();
  const t1 = tenantsRes.tenants.find((x) => x.tenant_id === "tenant1");
  assert.equal(t1.tier, "basic");
  assert.equal(t1.subscription.tier, "basic");

  const pub = await (await call(env, `/api/public/access?tenant_id=tenant1&token=${access.id}`)).json();
  assert.equal(pub.config.tier, "basic");
  assert.equal(pub.subscription.tier, "basic");

  const staffMe = await (await call(env, "/api/staff/me", { token: "carol-token" })).json();
  assert.equal(staffMe.tenant_tiers.tenant1, "basic");

  const billing = await (await call(env, "/api/staff/billing?tenant_id=tenant1", { token: "carol-token" })).json();
  assert.equal(billing.tier, "basic");
  assert.equal(billing.subscription.tier, "basic");

  // 通用版开放全部非 AI 功能（多科室/多服务/无上限裁切 + 月报）
  const rich = makeCatalog("basic-full-v1");
  rich.dept = Array.from({ length: 10 }, (_, i) => "科室" + (i + 1));
  for (let i = 1; i <= 10; i++) {
    const sid = "extra-" + i;
    rich.services[sid] = makeService(sid, { name: "服务" + i, service_type: i <= 6 ? "benefit" : "project" });
    rich.options["opt-extra-" + i] = sid;
  }
  const cfgPut = await call(env, "/api/staff/config", {
    method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: rich }
  });
  assert.equal(cfgPut.status, 200);
  const pubAfterCfg = await (await call(env, `/api/public/access?tenant_id=tenant1&token=${access.id}`)).json();
  assert.equal(pubAfterCfg.config.tier, "basic");
  assert.equal(pubAfterCfg.config.dept.length, 10);
  assert.equal(pubAfterCfg.config.benefits.length, 6);

  const evtPost = await call(env, "/api/public/events", {
    method: "POST", body: { tenant_id: "tenant1", access: access.id, events: [{ id: "ev-test-001", kind: "followup", activity: "月度复诊", occurred_at: new Date().toISOString() }] }
  });
  assert.equal(evtPost.status, 200);
  const month = new Date().toISOString().slice(0, 7);
  const evtMonth = await (await call(env, `/api/staff/events?tenant_id=tenant1&month=${month}`, { token: "carol-token" })).json();
  assert.equal(evtMonth.ok, true);
  assert.equal(evtMonth.report.total, 1);

  // 通用版拦截所有 AI 端入口
  for (const [path, token, body] of [
    ["/api/ai/chat", "", { tenant_id: "tenant1", access: access.id, text: "帮我整理资料" }],
    ["/api/intel/match", "alice-token", { tenant_id: "tenant1", option_ids: ["opt-001"] }],
    ["/api/care/tasks", "alice-token", { tenant_id: "tenant1", option_ids: ["opt-001"], service_id: "svcA", catalog_version: pubAfterCfg.config.ver, confirmed: true }],
    ["/api/medical/summarize", "alice-token", { tenant_id: "tenant1", access: access.id, text: "血常规偏高" }],
    ["/api/chat", "carol-token", { role: "R3", tenant_id: "tenant1", text: "生成配置" }],
    ["/api/chat", "carol-token", { chat: "web:staff-assistant", text: "工作台怎么用" }]
  ]) {
    const res = await call(env, path, { method: "POST", token, body });
    assert.equal(res.status, 403, `${path} 在通用版应返回 403`);
    const err = await res.json();
    assert.equal(err.code, "TIER_UPGRADE_REQUIRED");
  }

  // 管理员切换到智能版 up 后立即恢复 AI 能力
  const upgrade = await call(env, "/api/admin/tenants/tier", {
    method: "POST", token: admin, body: { tenant_id: "tenant1", tier: "up" }
  });
  assert.equal(upgrade.status, 200);
  const upBody = await upgrade.json();
  assert.equal(upBody.tier, "up");
  assert.equal(upBody.tier_label, "智能版（含 AI 智能端）");

  const pubUp = await (await call(env, `/api/public/access?tenant_id=tenant1&token=${access.id}`)).json();
  assert.equal(pubUp.config.tier, "up");
  assert.notEqual(pubUp.config.ver, pubAfterCfg.config.ver);

  const staffMeUp = await (await call(env, "/api/staff/me", { token: "carol-token" })).json();
  assert.equal(staffMeUp.tenant_tiers.tenant1, "up");

  const matchUp = await call(env, "/api/intel/match", {
    method: "POST", token: "alice-token", body: { tenant_id: "tenant1", option_ids: ["optA"] }
  });
  assert.equal(matchUp.status, 200);
});

test("R5 前台核销：前台人员登记核销并入账，其他无权限角色被拒绝", async () => {
  const env = careEnv();
  env.KV.seed("user:frank", { staff: true, staff_roles: ["R5"], care_scopes: [{ tenant_id: "tenant1", profile_id: "staff_r5" }] });
  env.KV.seed("token:frank-token", "frank");
  env.KV.seed("user:eve", { staff: true, staff_roles: ["R1"], care_scopes: [{ tenant_id: "tenant1", profile_id: "staff_r1" }] });
  env.KV.seed("token:eve-token", "eve");

  // R1 无权核销
  const r1Try = await call(env, "/api/staff/redeem", {
    method: "POST", token: "eve-token", body: { tenant_id: "tenant1", activity: "新春抽奖", prize: "一等奖" }
  });
  assert.equal(r1Try.status, 403);

  // R5 前台核销成功
  const r5Ok = await call(env, "/api/staff/redeem", {
    method: "POST", token: "frank-token",
    body: { tenant_id: "tenant1", activity: "新春抽奖", prize: "免费血糖筛查", patient_name: "张三", phone_tail: "8899" }
  });
  assert.equal(r5Ok.status, 200);
  const r5Body = await r5Ok.json();
  assert.equal(r5Body.ok, true);
  assert.ok(r5Body.event_id.startsWith("red-"));

  // 前台读取事件台账包含刚才核销的记录
  const eventsRes = await (await call(env, "/api/staff/events?tenant_id=tenant1&limit=10", { token: "frank-token" })).json();
  assert.equal(eventsRes.ok, true);
  const found = eventsRes.rows.find((x) => x.id === r5Body.event_id);
  assert.ok(found, "核销台账中应包含新登记的记录");
  assert.equal(found.kind, "redeem");
  assert.equal(found.activity, "新春抽奖");
  assert.equal(found.prize, "免费血糖筛查");
  assert.equal(found.patient_name, "张三");
  assert.equal(found.phone_tail, "8899");
});

test("医疗/广告法禁用词硬拦截，但放行合规免责声明", async () => {
  const env = careEnv();
  await seedStaff(env, ["R3"], "tenant1", "carol");

  const safeCatalog = makeCatalog("safe-v1");
  safeCatalog.w = "本工具不替代医生诊断，不承诺检查结果";
  const okRes = await call(env, "/api/staff/config", {
    method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: safeCatalog }
  });
  assert.equal(okRes.status, 200);

  for (const [field, value] of [
    ["w", "本院疗法包治百病，绝对安全"],
    ["ann", [{ t: "新项目", d: "100%治愈，可替代医生做判断", date: "2026-11-23" }]],
    ["tag", "特效药"]
  ]) {
    const badCatalog = makeCatalog("bad-v1");
    if (field === "tag") badCatalog.services.svcA.tag = value;
    else badCatalog[field] = value;
    const res = await call(env, "/api/staff/config", {
      method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: badCatalog }
    });
    assert.equal(res.status, 422, `${field} 包含禁用词应被拦截`);
    const body = await res.json();
    assert.equal(body.code, "CATALOG_FORBIDDEN_WORDS");
  }
});

test("R3 提交审核 → R6 驳回/批准 → 历史版本回滚与控制字段保护", async () => {
  const initial = makeCatalog("init-v1");
  initial.tier = "up";
  initial.n = "初始医院";
  const env = { ...careEnv(initial), ADMIN_KEY: ADMIN };
  const admin = await adminLogin(env, "10.1.0.15");
  const access = await createAccess(env, admin, "year", "tenant1");
  await seedStaff(env, ["R3"], "tenant1", "r3user");
  await seedStaff(env, ["R6"], "tenant1", "r6user");

  // 1) R3 提交待审草稿，不直接覆盖线上版本
  const draft1 = makeCatalog("draft-1");
  draft1.n = "待审新院名";
  draft1.tier = "basic"; // 试图篡改控制字段，应被忽略
  const sub1 = await call(env, "/api/staff/config", {
    method: "PUT", token: "r3user-token", body: { tenant_id: "tenant1", catalog: draft1, mode: "submit_review" }
  });
  assert.equal(sub1.status, 200);
  const sub1Body = await sub1.json();
  assert.equal(sub1Body.status, "pending");

  const pubBeforeApprove = await (await call(env, `/api/public/access?tenant_id=tenant1&token=${access.id}`)).json();
  assert.equal(pubBeforeApprove.config.n, "初始医院");

  // 2) R3 无权自审自批
  const selfApprove = await call(env, "/api/staff/config/review", {
    method: "POST", token: "r3user-token", body: { tenant_id: "tenant1", decision: "approve" }
  });
  assert.equal(selfApprove.status, 403);

  // 3) R6 驳回并写明原因
  const rej = await call(env, "/api/staff/config/review", {
    method: "POST", token: "r6user-token", body: { tenant_id: "tenant1", decision: "reject", reason: "请补充挂号时间说明" }
  });
  assert.equal(rej.status, 200);
  assert.equal((await rej.json()).status, "rejected");
  const cfgRejected = await (await call(env, "/api/staff/config?tenant_id=tenant1", { token: "r3user-token" })).json();
  assert.equal(cfgRejected.pending.status, "rejected");
  assert.equal(cfgRejected.pending.reason, "请补充挂号时间说明");

  // 4) R3 重新提交并由 R6 审批上线，保留原 tier 且旧版本进入历史
  const draft2 = makeCatalog("draft-2");
  draft2.n = "审核通过院名";
  await call(env, "/api/staff/config", {
    method: "PUT", token: "r3user-token", body: { tenant_id: "tenant1", catalog: draft2, mode: "submit_review" }
  });
  const app = await call(env, "/api/staff/config/review", {
    method: "POST", token: "r6user-token", body: { tenant_id: "tenant1", decision: "approve" }
  });
  assert.equal(app.status, 200);
  const appBody = await app.json();
  assert.equal(appBody.status, "approved");
  assert.match(appBody.catalog_version, /^r6-/);

  const pubAfterApprove = await (await call(env, `/api/public/access?tenant_id=tenant1&token=${access.id}`)).json();
  assert.equal(pubAfterApprove.config.n, "审核通过院名");
  assert.equal(pubAfterApprove.config.tier, "up");

  const cfgHistory = await (await call(env, "/api/staff/config?tenant_id=tenant1", { token: "r6user-token" })).json();
  assert.equal(cfgHistory.pending, null);
  assert.equal(cfgHistory.history.length, 1);
  assert.equal(cfgHistory.history[0].catalog_version, "init-v1");

  // 5) 回滚到 init-v1，线上恢复旧名称且保留控制字段
  const rb = await call(env, "/api/staff/config/rollback", {
    method: "POST", token: "r6user-token", body: { tenant_id: "tenant1", catalog_version: "init-v1" }
  });
  assert.equal(rb.status, 200);
  const rbBody = await rb.json();
  assert.match(rbBody.catalog_version, /^rb-/);
  const pubAfterRollback = await (await call(env, `/api/public/access?tenant_id=tenant1&token=${access.id}`)).json();
  assert.equal(pubAfterRollback.config.n, "初始医院");
  assert.equal(pubAfterRollback.config.tier, "up");
});

test("患者撤回已上传事件按 device_id 精准删除且备份完整包含 ev: 前缀无 800 条截断", async () => {
  const env = { ...careEnv(), ADMIN_KEY: ADMIN };
  const admin = await adminLogin(env, "10.1.0.21");
  const access = await createAccess(env, admin, "year", "tenant1");
  await seedStaff(env, ["R3"], "tenant1", "carol");

  const devA = "aaaa1111bbbb2222";
  const devB = "cccc3333dddd4444";
  const nowIso = new Date().toISOString();

  const uploadRes = await call(env, "/api/public/events", {
    method: "POST",
    body: {
      tenant_id: "tenant1",
      access: access.id,
      events: [
        { id: "ev-devA-001", device_id: devA, kind: "followup", activity: "复诊", occurred_at: nowIso, patient_name: "甲" },
        { id: "ev-devA-002", device_id: devA, kind: "journey", activity: "检验", occurred_at: nowIso },
        { id: "ev-devB-001", device_id: devB, kind: "followup", activity: "复诊", occurred_at: nowIso, patient_name: "乙" }
      ]
    }
  });
  assert.equal(uploadRes.status, 200);

  // 缺少合法 device_id 时拒绝撤回
  const badWithdraw = await call(env, "/api/public/events/withdraw", {
    method: "POST", body: { tenant_id: "tenant1", access: access.id, device_id: "bad" }
  });
  assert.equal(badWithdraw.status, 422);
  assert.equal((await badWithdraw.json()).code, "INVALID_DEVICE");

  // 按 event_ids + device_id 精确删除其中 1 条
  const partWithdraw = await call(env, "/api/public/events", {
    method: "DELETE", body: { tenant_id: "tenant1", access: access.id, device_id: devA, event_ids: ["ev-devA-001"] }
  });
  assert.equal(partWithdraw.status, 200);
  assert.equal((await partWithdraw.json()).deleted, 1);

  // 全量撤回 devA 剩余 1 条，不影响 devB
  const allWithdraw = await call(env, "/api/public/events/withdraw", {
    method: "POST", body: { tenant_id: "tenant1", access: access.id, device_id: devA }
  });
  assert.equal(allWithdraw.status, 200);
  assert.equal((await allWithdraw.json()).deleted, 1);

  const afterWithdraw = await (await call(env, "/api/staff/events?tenant_id=tenant1", { token: "carol-token" })).json();
  assert.equal(afterWithdraw.rows.length, 1);
  assert.equal(afterWithdraw.rows[0].id, "ev-devB-001");

  // 构造 850 条 ev: 记录测试备份不因 800 条截断也不丢 ev:{tenantId}: 前缀
  const nowMs = Date.now();
  const ym = new Date(nowMs).toISOString().slice(0, 7);
  for (let i = 0; i < 850; i++) {
    const id = `bulk-ev-${String(i).padStart(4, "0")}`;
    await env.KV.put(`ev:tenant1:${ym}:${String(nowMs + i).padStart(13, "0")}:${id}`, JSON.stringify({
      id, tenant_id: "tenant1", kind: "followup", occurred_at: nowIso
    }));
  }
  const bkRes = await call(env, "/api/admin/backups/run", {
    method: "POST", token: admin, body: { tenant_id: "tenant1" }
  });
  assert.equal(bkRes.status, 200);
  const bkBody = await bkRes.json();
  assert.equal(bkBody.backup.truncated, false);
  const snap = await env.KV.get("backup:" + bkBody.backup.id, "json");
  const evKeys = Object.keys(snap.keys).filter((k) => k.startsWith("ev:tenant1:"));
  assert.equal(evKeys.length, 851); // 850 + 1 (ev-devB-001)
});

test("gen.html 旧版导出经 /api/staff/catalog/migrate 转换后补全字段即可校验入库", async () => {
  const env = careEnv();
  await seedStaff(env, ["R3"], "tenant1", "carol");

  const legacyGenExport = {
    n: "示范门诊部",
    w: "辅助整理就诊资料",
    c: "#0f766e",
    key: "tenant1",
    dept: ["口腔科"],
    show: [
      {
        t: "儿童口腔检查",
        d: "口腔基础检查说明",
        price: "以门诊公示为准",
        img: "img/tenant1/oral.jpg",
        steps: Array.from({ length: 7 }, (_, i) => ({ t: `第${i + 1}步说明`, d: "现场办理" }))
      }
    ]
  };
  const migRes = await call(env, "/api/staff/catalog/migrate", {
    method: "POST", token: "carol-token", body: legacyGenExport
  });
  assert.equal(migRes.status, 200);
  const migBody = await migRes.json();
  assert.equal(migBody.ok, true);
  assert.ok(migBody.draft.services["svc-1"]);
  assert.equal(migBody.draft.options["opt-svc-1"], "svc-1");

  // 补齐必填的营业时间、材料与预约渠道后直接通过 R3 发布检验
  migBody.draft.services["svc-1"].clinic_hours = "周一至周六 08:30-17:30";
  migBody.draft.services["svc-1"].materials = ["身份证", "医保卡"];
  migBody.draft.services["svc-1"].booking_channel = "门诊服务台现场或官方小程序预约";
  const pubRes = await call(env, "/api/staff/config", {
    method: "PUT", token: "carol-token", body: { tenant_id: "tenant1", catalog: migBody.draft }
  });
  assert.equal(pubRes.status, 200);
});

test("server.js 在生产环境关闭演示会话、默认管理员密钥与页面自动登录注入", async () => {
  const { spawn } = await import("node:child_process");
  const port = 39147;
  const child = spawn(process.execPath, ["server.js"], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", NODE_ENV: "production", APP_ENV: "production", ADMIN_KEY: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("server.js startup timeout")), 5000);
      child.stdout.on("data", (d) => {
        if (String(d).includes("local_preview=off")) { clearTimeout(deadline); resolve(); }
      });
      child.once("exit", (code) => { clearTimeout(deadline); reject(new Error("unexpected exit " + code)); });
    });

    const demoSess = await fetch(`http://127.0.0.1:${port}/api/preview/demo-session`);
    assert.equal(demoSess.status, 404);

    const html = await (await fetch(`http://127.0.0.1:${port}/console`)).text();
    assert.equal(html.includes("preview-admin-session"), false);
    assert.equal(html.includes("一键免密进入"), false);

    const defaultLogin = await fetch(`http://127.0.0.1:${port}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "preview-admin-2026" })
    });
    assert.notEqual(defaultLogin.status, 200);
  } finally {
    child.kill("SIGTERM");
  }
});




