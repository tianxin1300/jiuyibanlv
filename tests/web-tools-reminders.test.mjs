import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import worker from "../worker.js";
import { careEnv, makeCatalog } from "./care-test-helpers.mjs";

const ORIGIN = "https://worker.test";
function callWorker(env, path, opts = {}) {
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  if (opts.token !== undefined) headers["Authorization"] = "Bearer " + (opts.token || "");
  return worker.fetch(new Request(ORIGIN + path, {
    method: opts.method || (opts.body ? "POST" : "GET"),
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  }), env, { waitUntil: async () => {}, passThroughOnException: () => {} });
}
async function jbody(res) { return { status: res.status, body: await res.json().catch(() => null) }; }

function llmEnv() {
  const env = { ...careEnv(), GROQ_KEYS: "test-only-key" };
  env.KV.seed("admin:sess:admin-token-1", { user: "admin1", expires: Date.now() + 86400000, ip: "127.0.0.1" });
  return env;
}
// 让模型依次返回 responses 里的内容；用尽后重复最后一条
function mockLlm(responses) {
  const queue = [...responses];
  const last = responses[responses.length - 1] || '{"reply":"好的"}';
  const orig = globalThis.fetch;
  globalThis.fetch = async function (_url) {
    const content = queue.length ? queue.shift() : last;
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return () => { globalThis.fetch = orig; };
}
afterEach(() => { /* fetch restored individually */ });

// ---------- 提醒接口（不依赖 LLM）----------
test("提醒：创建/列表/完成/删除 + 缺少 uid 拒绝", async () => {
  const env = { ...careEnv() };
  // 缺 uid → 400
  let r = await jbody(await callWorker(env, "/api/reminders", { body: { text: "喝水" } }));
  assert.equal(r.status, 400); assert.equal(r.body.code, "UID_REQUIRED");

  // 创建
  r = await jbody(await callWorker(env, "/api/reminders", { body: { text: "记得喝水", when: "明天上午9点", uid: "uid-user-a-1234" } }));
  assert.equal(r.status, 200); assert.ok(r.body.ok); assert.ok(r.body.added && r.body.added.id);
  const id = r.body.added.id;

  // 列表能看到
  r = await jbody(await callWorker(env, "/api/reminders?uid=uid-user-a-1234"));
  assert.equal(r.status, 200); assert.ok(r.body.items.some((t) => t.id === id));

  // 标记完成
  r = await jbody(await callWorker(env, "/api/reminders/done", { body: { id, uid: "uid-user-a-1234" } }));
  assert.equal(r.status, 200); assert.ok(r.body.ok);

  // 完成后不在 open 列表
  r = await jbody(await callWorker(env, "/api/reminders?uid=uid-user-a-1234"));
  assert.equal(r.body.items.filter((t) => t.id === id).length, 0);

  // 删除
  r = await jbody(await callWorker(env, "/api/reminders", { body: { text: "临时", uid: "uid-user-a-1234" } }));
  const id2 = r.body.added.id;
  r = await jbody(await callWorker(env, "/api/reminders/delete", { body: { id: id2, uid: "uid-user-a-1234" } }));
  assert.equal(r.status, 200);
});

test("提醒：uid 只在 URL 查询参数里（前端 api() 的写法）POST 也能创建/完成/删除，时间支持 datetime-local 格式", async () => {
  const env = { ...careEnv() };
  const q = "?uid=uid-query-only-1234";
  let r = await jbody(await callWorker(env, "/api/reminders" + q, { body: { text: "就医", when: "明天9点" } }));
  assert.equal(r.status, 200); assert.equal(r.body.ok, true);
  r = await jbody(await callWorker(env, "/api/reminders" + q, { body: { text: "带片子", when: "2099-01-05T08:30" } }));
  assert.equal(r.status, 200); assert.equal(r.body.due, "2099-01-05 08:30");
  const id = r.body.added.id;
  r = await jbody(await callWorker(env, "/api/reminders/done" + q, { body: { id } }));
  assert.equal(r.status, 200); assert.equal(r.body.ok, true);
  r = await jbody(await callWorker(env, "/api/reminders/delete" + q, { body: { id } }));
  assert.equal(r.status, 200); assert.equal(r.body.ok, true);
  r = await jbody(await callWorker(env, "/api/reminders", { body: { text: "没有 uid", when: "明天9点" } }));
  assert.equal(r.status, 400); assert.equal(r.body.code, "UID_REQUIRED");
});

test("提醒：跨用户隔离 + /due 返回到期并标记 notified", async () => {
  const env = { ...careEnv() };
  // A 创建一条
  await jbody(await callWorker(env, "/api/reminders", { body: { text: "A 的事", when: "明天上午9点", uid: "uid-user-a-1234" } }));
  // B 看不到 A 的
  const listB = await jbody(await callWorker(env, "/api/reminders?uid=uid-user-b-5678"));
  assert.equal(listB.body.items.filter((t) => t.text === "A 的事").length, 0);

  // 直接造一条已到期的提醒给 C，验证 /due
  env.KV.seed("todos:web:anon:uid-user-c-9012", [
    { id: "past-1", text: "到期该吃药", due_at: Date.now() - 5000, notified: false, done: false, created_at: Date.now() - 6000 }
  ]);
  let due = await jbody(await callWorker(env, "/api/reminders/due?uid=uid-user-c-9012"));
  assert.equal(due.status, 200); assert.ok(due.body.ok);
  assert.equal(due.body.due.length, 1); assert.equal(due.body.due[0].text, "到期该吃药");
  // 已标记 notified，再轮询为空
  due = await jbody(await callWorker(env, "/api/reminders/due?uid=uid-user-c-9012"));
  assert.equal(due.body.due.length, 0);
});

// ---------- 工具循环（mock LLM）----------
test("工具循环：管理员可执行只读工具 list_tenants", async () => {
  const env = llmEnv();
  const restore = mockLlm(['{"tool":"list_tenants","args":{}}', '{"reply":"查到了，共 N 家"}']);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:console-assistant", text: "看看有哪些医院", token: "admin-token-1", uid: "uid-console-1234" } }));
    assert.equal(r.status, 200); assert.ok(r.body.ok);
    assert.ok((r.body.tools || []).includes("list_tenants"));
    assert.ok(r.body.steps.some((s) => s.tool === "list_tenants" && s.ok === true));
  } finally { restore(); }
});

test("工具循环：管理员可创建提醒 create_reminder", async () => {
  const env = llmEnv();
  const restore = mockLlm(['{"tool":"create_reminder","args":{"text":"吃药","when":"明天上午9点"}}', '{"reply":"好的，已记下明天9点提醒你吃药"}']);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:console-assistant", text: "提醒我明天上午9点吃药", token: "admin-token-1", uid: "uid-console-1234" } }));
    assert.equal(r.status, 200); assert.ok(r.body.ok);
    assert.ok((r.body.tools || []).includes("create_reminder"));
    // 提醒确实落库（同一 uid）
    const list = await jbody(await callWorker(env, "/api/reminders?uid=uid-console-1234"));
    assert.ok(list.body.items.some((t) => t.text === "吃药"));
  } finally { restore(); }
});

test("工具循环：普通网页用户（无管理员 sess）也能创建提醒，但不能调管理后台工具", async () => {
  const env = llmEnv();
  // 1) 普通用户能创建提醒
  let restore = mockLlm(['{"tool":"create_reminder","args":{"text":"复诊","when":"下周三10点"}}', '{"reply":"记下了"}']);
  try {
    let r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:patient", text: "提醒我下周三10点去复诊", uid: "uid-patient-1234" } }));
    assert.ok(r.body.ok); assert.ok((r.body.tools || []).includes("create_reminder"));
  } finally { restore(); }
  // 2) 普通用户想生成患者码 → 工具不在白名单，不执行
  restore = mockLlm(['{"tool":"generate_patient_qr","args":{"tenant_id":"hosp-x","plan":"year"}}', '{"reply":"你没有管理权限，不能生成患者码"}']);
  try {
    const before = await env.KV.list({ prefix: "access:tokens:" });
    const r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:patient", text: "给 hosp-x 生成年约患者码", uid: "uid-patient-1234" } }));
    assert.ok(r.body.ok); assert.equal((r.body.tools || []).includes("generate_patient_qr"), false);
    const after = await env.KV.list({ prefix: "access:tokens:" });
    assert.equal(after.keys.length, before.keys.length, "不应创建任何患者码");
  } finally { restore(); }
});

test("工具循环：危险操作 clear_tenant 先拦下待确认，用户确认后才执行", async () => {
  const env = llmEnv();
  env.KV.seed("sub:hosp-demo-001", { tenant_id: "hosp-demo-001", state: "active" });
  const PEND_KEY = "webpend:sess:admin-token-1";

  // 第一轮：模型要清医院 → 拦下
  let restore = mockLlm(['{"tool":"clear_tenant","args":{"tenant_id":"hosp-demo-001"}}']);
  let r;
  try {
    r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:console-assistant", text: "把 hosp-demo-001 删了", token: "admin-token-1", uid: "uid-console-1234" } }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.ok(/确认|危险/.test(r.body.reply), "回复应要求确认：" + r.body.reply);
  const pend = await env.KV.get(PEND_KEY, "json");
  assert.ok(pend, "应写入待确认记录"); assert.equal(pend.tool, "clear_tenant");
  assert.ok(r.body.steps.some((s) => s.tool === "clear_tenant" && s.held === true));

  // 第二轮：用户回复「确认」→ 放行执行
  restore = mockLlm(['{"tool":"clear_tenant","args":{"tenant_id":"hosp-demo-001"},"confirmed":true}', '{"reply":"已清除"}']);
  try {
    r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:console-assistant", text: "确认", token: "admin-token-1", uid: "uid-console-1234" } }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.equal(await env.KV.get(PEND_KEY, "json"), null, "待确认记录应已清除");
  assert.ok(r.body.steps.some((s) => s.tool === "clear_tenant" && s.held === false), "确认后应实际调度执行");
  // 路由被调用 → 写入审计
  const audit = await env.KV.list({ prefix: "audit:" });
  const auditVals = await Promise.all(audit.keys.map((k) => env.KV.get(k.name, "json")));
  assert.ok(auditVals.some((a) => a && a.op === "clear-tenant"), "应写入 clear-tenant 审计日志");
});

test("工具循环：未登录控制台（无 sess 无 uid）退回纯聊天不报错", async () => {
  const env = llmEnv();
  const restore = mockLlm(['{"reply":"你好，我可以帮你查数据"}']);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:console-assistant", text: "你好" } }));
    assert.equal(r.status, 200); assert.ok(r.body.ok);
    assert.equal((r.body.tools || []).length, 0);
  } finally { restore(); }
});

test("工具循环：服务端急症兜底，console 回复首句强制 120", async () => {
  const env = llmEnv();
  const restore = mockLlm(['{"reply":"可能是胃的问题，建议观察"}']);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", { body: { chat: "web:console-assistant", text: "我胸痛呼吸困难", token: "admin-token-1", uid: "uid-console-1234" } }));
    assert.ok(r.body.ok); assert.ok(/^请立即就医或拨打120/.test(r.body.reply));
  } finally { restore(); }
});

// ---------- 患者主面板（/api/ai/chat）AI 建提醒 ----------
const PATIENT_TOKEN = "patient-token-001";
function patientReminderEnv() {
  const env = { ...careEnv(), GROQ_KEYS: "test-only-key" };
  env.KV.seed("access:" + PATIENT_TOKEN, { tenant_id: "tenant1", status: "active", expires_at: Date.now() + 3600000 });
  env.KV.seed("sub:tenant1", { status: "active", expires_at: Date.now() + 3600000 });
  return env;
}
function patientReminderBody(overrides = {}) {
  return { access: PATIENT_TOKEN, tenant_id: "tenant1", role: "R1", uid: "uid-patient-9988", ...overrides };
}

test("患者主面板：AI 说『提醒我…』会真的创建提醒，铃铛同 uid 可见且跨 uid 隔离", async () => {
  const env = patientReminderEnv();
  const restore = mockLlm(['{"tool":"create_reminder","args":{"text":"明早9点吃降压药","when":"明天上午9点"}}', '{"reply":"好的，已帮你记下明天上午9点吃降压药，到点会提醒你。"}']);
  try {
    const r = await jbody(await callWorker(env, "/api/ai/chat", { body: patientReminderBody({ text: "提醒我明天上午9点吃降压药" }), token: "" }));
    assert.equal(r.status, 200); assert.ok(r.body.ok);
    assert.ok((r.body.tools || []).includes("create_reminder"), "应调用 create_reminder：" + JSON.stringify(r.body.tools));
    // 右上角铃铛用同一个 uid 拉列表 → 能看到
    const list = await jbody(await callWorker(env, "/api/reminders?uid=uid-patient-9988"));
    assert.ok(list.body.items.some((t) => t.text === "明早9点吃降压药"), "提醒应落库且同 uid 可见：" + JSON.stringify(list.body.items));
    // 别的 uid 看不到（隔离）
    const other = await jbody(await callWorker(env, "/api/reminders?uid=uid-other-0000"));
    assert.equal(other.body.items.filter((t) => t.text === "明早9点吃降压药").length, 0);
  } finally { restore(); }
});

test("患者主面板：非提醒医疗消息不走提醒工具、不写提醒库", async () => {
  const env = patientReminderEnv();
  const restore = mockLlm(["头痛可能有多种原因，建议先测量血压并记录，持续不缓解请及时就医。"]);
  try {
    const r = await jbody(await callWorker(env, "/api/ai/chat", { body: patientReminderBody({ text: "我这两天头痛怎么办" }), token: "" }));
    assert.equal(r.status, 200); assert.ok(r.body.ok);
    assert.equal((r.body.tools || []).length, 0, "普通问诊不应调用提醒工具：" + JSON.stringify(r.body.tools));
    const list = await jbody(await callWorker(env, "/api/reminders?uid=uid-patient-9988"));
    assert.equal(list.body.items.length, 0, "不应创建任何提醒：" + JSON.stringify(list.body.items));
  } finally { restore(); }
});

test("患者主面板：提醒意图走 SSE 流式也能返回结果并落库", async () => {
  const env = patientReminderEnv();
  const restore = mockLlm(['{"tool":"create_reminder","args":{"text":"喝水","when":"10分钟后"}}', '{"reply":"记下了，10分钟后提醒你喝水。"}']);
  try {
    const res = await callWorker(env, "/api/ai/chat", { body: patientReminderBody({ text: "提醒我10分钟后喝水", stream: true }), token: "" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type"), /^text\/event-stream/);
    const text = await res.text();
    assert.ok(text.includes("记下了"), "SSE 应包含回复内容：" + text);
    const list = await jbody(await callWorker(env, "/api/reminders?uid=uid-patient-9988"));
    assert.ok(list.body.items.some((t) => t.text === "喝水"));
  } finally { restore(); }
});

// ---------- 控制台全权限工具（21 项管理 + 5 项定时任务 + 危险确认）----------
test("控制台 AI 助手：可生成患者二维码、保存配置、开通/确认停用院方人员并管理定时任务", async () => {
  const env = llmEnv();
  env.KV.seed("sub:hosp-new-001", { tenant_id: "hosp-new-001", tier: "up", state: "active", expires_at: Date.now() + 30 * 86400000 });
  env.KV.seed("user:nurse-a", { salt: "s", hash: "h", care_scopes: [{ tenant_id: "hosp-new-001", profile_id: "default" }] });
  env.KV.seed("audit:console:2026-01-01:bad", { op: "login", detail: "管理员登录控制台", at: Date.now() - 86400000 });

  // 1) 生成患者码并验证返回链接 + 概览/Token/备份只读工具
  let restore = mockLlm([
    '{"tool":"generate_patient_qr","args":{"tenant_id":"hosp-new-001","plan":"year","tier":"up"}}',
    '{"tool":"get_overview","args":{}}',
    '{"tool":"list_tokens","args":{}}',
    '{"tool":"list_backups","args":{}}',
    '{"tool":"prune_audit","args":{}}',
    '{"reply":"已生成患者码并完成概览与审计清理"}'
  ]);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "给 hosp-new-001 发个年码并清理登录日志", token: "admin-token-1", uid: "uid-console-admin" }
    }));
    assert.equal(r.status, 200);
    assert.ok(r.body.ok);
    assert.deepEqual(r.body.tools, ["generate_patient_qr", "get_overview", "list_tokens", "list_backups", "prune_audit"]);
    const qrStep = r.body.steps.find((s) => s.tool === "generate_patient_qr");
    assert.ok(qrStep && qrStep.ok && qrStep.text.includes("access="), "生成患者码应返回访问链接：" + (qrStep && qrStep.text));
  } finally { restore(); }

  // 2) 保存医院目录配置
  const cat = makeCatalog("hosp-new-001", { hospital_name: "新测试医院" });
  restore = mockLlm([
    JSON.stringify({ tool: "save_config", args: { tenant_id: "hosp-new-001", catalog: cat } }),
    '{"reply":"配置已保存"}'
  ]);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "保存 hosp-new-001 配置", token: "admin-token-1", uid: "uid-console-admin" }
    }));
    assert.ok(r.body.ok);
    assert.ok((r.body.tools || []).includes("save_config"));
    assert.ok(r.body.steps.some((s) => s.tool === "save_config" && s.ok));
  } finally { restore(); }

  // 3) 开通院方人员 + 停用院方人员危险确认门禁
  restore = mockLlm([
    '{"tool":"upsert_staff","args":{"user":"nurse-a","tenant_id":"hosp-new-001","roles":["R3","R5"]}}',
    '{"tool":"disable_staff","args":{"user":"nurse-a"}}'
  ]);
  let r;
  try {
    r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "先给 nurse-a 开通 R3 R5 再停用", token: "admin-token-1", uid: "uid-console-admin" }
    }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.ok((r.body.tools || []).includes("upsert_staff"));
  assert.ok(/确认|危险/.test(r.body.reply));
  assert.ok(r.body.steps.some((s) => s.tool === "disable_staff" && s.held === true));

  restore = mockLlm([
    '{"tool":"disable_staff","args":{"user":"nurse-a"},"confirmed":true}',
    '{"reply":"已停用 nurse-a"}'
  ]);
  try {
    r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "确认", token: "admin-token-1", uid: "uid-console-admin" }
    }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.ok(r.body.steps.some((s) => s.tool === "disable_staff" && s.held === false && s.ok === true));

  // 4) 控制台创建/查看/修改/执行定时任务 + 删除定时任务危险确认
  restore = mockLlm([
    '{"tool":"create_schedule","args":{"title":"巡检简报","time":"08:30","repeat":"daily","prompt":"汇总今日医院运行情况"}}',
    '{"tool":"list_schedules","args":{}}',
    '{"reply":"定时任务已创建"}'
  ]);
  try {
    r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "每天早上8点半定时巡检", token: "admin-token-1", uid: "uid-console-admin" }
    }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.deepEqual(r.body.tools, ["create_schedule", "list_schedules"]);
  const tasks = await env.KV.get("tasks:admin:console", "json");
  assert.ok(Array.isArray(tasks) && tasks.length === 1 && tasks[0].title === "巡检简报");
  const tid = tasks[0].id;

  restore = mockLlm([
    JSON.stringify({ tool: "update_schedule", args: { id: tid, enabled: false } }),
    JSON.stringify({ tool: "run_schedule", args: { id: tid } }),
    JSON.stringify({ tool: "delete_schedule", args: { id: tid } })
  ]);
  try {
    r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "暂停并试跑然后删掉那个任务", token: "admin-token-1", uid: "uid-console-admin" }
    }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.deepEqual(r.body.tools, ["update_schedule", "run_schedule"]);
  assert.ok(/确认|危险/.test(r.body.reply));
  assert.ok(r.body.steps.some((s) => s.tool === "delete_schedule" && s.held === true));

  restore = mockLlm([
    JSON.stringify({ tool: "delete_schedule", args: { id: tid }, confirmed: true }),
    '{"reply":"定时任务已删除"}'
  ]);
  try {
    r = await jbody(await callWorker(env, "/api/chat", {
      body: { chat: "web:console-assistant", text: "确认", token: "admin-token-1", uid: "uid-console-admin" }
    }));
  } finally { restore(); }
  assert.ok(r.body.ok);
  assert.ok(r.body.steps.some((s) => s.tool === "delete_schedule" && s.held === false && s.ok === true));
  const afterDel = await env.KV.get("tasks:admin:console", "json");
  assert.equal((afterDel || []).length, 0);
});

test("控制台定时任务 REST 接口支持 admin session 且 DOMESTIC_LLM_ONLY 下可立即执行", async () => {
  const env = { ...llmEnv(), DOMESTIC_LLM_ONLY: "1", DASHSCOPE_KEY: "qwen-test-key" };
  const restore = mockLlm(["今日巡检已完成：暂无异常告警。"]);
  try {
    let r = await jbody(await callWorker(env, "/api/tasks/schedules", {
      token: "admin-token-1",
      body: { title: "早间核查", time: "09:00", repeat: "daily", prompt: "生成早间核查摘要" }
    }));
    assert.equal(r.status, 200);
    assert.ok(r.body.ok && r.body.task && r.body.task.id);
    const id = r.body.task.id;

    r = await jbody(await callWorker(env, "/api/tasks/schedules", { token: "admin-token-1" }));
    assert.equal(r.status, 200);
    assert.ok(r.body.items.some((x) => x.id === id));

    r = await jbody(await callWorker(env, "/api/tasks/schedules/" + id + "/run", {
      method: "POST", token: "admin-token-1", body: {}
    }));
    assert.equal(r.status, 200);
    assert.ok(r.body.ok);
    assert.ok(String(r.body.result || "").includes("今日巡检已完成"));
  } finally { restore(); }
});

test("院方工作台：R3 提醒意图走工具循环，GUIDE 助手支持多轮 history 上下文", async () => {
  const env = llmEnv();
  env.KV.seed("sub:hosp-staff-1", { tenant_id: "hosp-staff-1", tier: "up", state: "active", expires_at: Date.now() + 86400000 });
  env.KV.seed("user:staff-r3", { salt: "s", hash: "h", staff: true, staff_roles: ["R3"], care_scopes: [{ tenant_id: "hosp-staff-1", profile_id: "default" }] });
  env.KV.seed("token:staff-r3-tok", "staff-r3");

  // 1) R3 角色创建提醒
  let restore = mockLlm(['{"tool":"create_reminder","args":{"text":"审核新院区目录","when":"明天上午10点"}}', '{"reply":"好的，已记下明天10点提醒你审核目录"}']);
  try {
    const r = await jbody(await callWorker(env, "/api/chat", {
      body: { role: "R3", tenant_id: "hosp-staff-1", text: "提醒我明天上午10点审核新院区目录", token: "staff-r3-tok", uid: "uid-staff-r3" }
    }));
    assert.equal(r.status, 200);
    assert.ok(r.body.ok && (r.body.tools || []).includes("create_reminder"));
  } finally { restore(); }

  // 2) GUIDE 助手接收 history 并透传到模型消息
  let capturedMessages = null;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async function (_url, init) {
    try { capturedMessages = JSON.parse(init && init.body || "{}").messages; } catch {}
    return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"reply":"R6审核提交后可在版本与审核区一键批准上线"}' } }] }), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  };
  try {
    const r = await jbody(await callWorker(env, "/api/chat", {
      body: {
        chat: "web:staff-assistant",
        tenant_id: "hosp-staff-1",
        token: "staff-r3-tok",
        uid: "uid-staff-r3",
        history: [{ role: "user", content: "怎么修改医院配置" }, { role: "assistant", content: "在配置编辑区修改并提交审核" }],
        text: "然后怎么上线？",
        assistant_hint: "院方工作台 6 大分区说明"
      }
    }));
    assert.equal(r.status, 200);
    assert.ok(r.body.ok);
    assert.ok(Array.isArray(capturedMessages) && capturedMessages.some((m) => m.role === "user" && m.content.includes("怎么修改医院配置")));
    assert.ok(capturedMessages[0].content.includes("院方工作台 6 大分区说明"));
  } finally { globalThis.fetch = origFetch; }
});

test("三端单助手契约：每端仅保留 1 个 AI 助手并具备页面布局/流程感知与全局提醒/语音支持", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const consoleHtml = fs.readFileSync(path.join(root, "frontend", "console.html"), "utf8");
  const staffHtml = fs.readFileSync(path.join(root, "frontend", "staff.html"), "utf8");
  const indexHtml = fs.readFileSync(path.join(root, "frontend", "index.html"), "utf8");
  const extrasJs = fs.readFileSync(path.join(root, "frontend", "ca-extras.js"), "utf8");

  // 控制台：保留单助手 #caPanel，读取 care.console.sess，含定时任务面板与完整三端导览 hint
  assert.ok(consoleHtml.includes('id="caPanel"'));
  assert.ok(consoleHtml.includes('id="panel-schedules"'));
  assert.ok(consoleHtml.includes('care.console.sess'));
  assert.ok(consoleHtml.includes('care:console-refresh'));
  assert.ok(consoleHtml.includes('window.__CA_HINT__') && consoleHtml.includes('9 个功能分区') && consoleHtml.includes('全权限的 AI 智能助手'));

  // 院方工作台：移除浮窗 #caPanel，只保留 #sec-assistant，左侧AI按钮跳转工作台并含 GUIDE 向导
  assert.equal(staffHtml.includes('id="caPanel"'), false, "staff.html 不应存在重复浮窗 #caPanel");
  assert.ok(staffHtml.includes('id="sec-assistant"'));
  assert.ok(staffHtml.includes("switchSection('assistant')"));
  assert.ok(staffHtml.includes("web:staff-assistant") && staffHtml.includes("GUIDE"));
  assert.ok(staffHtml.includes('window.__CA_HINT__') && staffHtml.includes('6 大工作区'));

  // 患者端：保留单个 #aich/#aiin 患者助手
  assert.ok(indexHtml.includes('id="aich"') && indexHtml.includes('id="aiin"'));
  assert.ok(indexHtml.includes('window.__CA_HINT__') && indexHtml.includes('患者端'));

  // ca-extras.js：支持语音输入与朗读
  assert.ok(extrasJs.includes('scanDynamic') && extrasJs.includes('speakNew'));
});

