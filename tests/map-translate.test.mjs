import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import worker from "../worker.js";
import { careEnv } from "./care-test-helpers.mjs";

const ctx = { waitUntil() {} };

function callWorker(env, path, { method = "POST", body, token = "", headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders["Content-Type"] = "application/json";
  if (token) requestHeaders.Authorization = "Bearer " + token;
  return worker.fetch(new Request("https://worker.test" + path, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env, ctx);
}

async function withMockFetch(fn, run) {
  const orig = globalThis.fetch;
  globalThis.fetch = fn;
  try {
    return await run();
  } finally {
    globalThis.fetch = orig;
  }
}

test("导诊地图接口支持患者二维码双锁与限流，basic 档同样可用且无密钥时友好降级", async () => {
  const env = careEnv();
  env.KV.seed("access:qr-map-ok", { tenant_id: "tenant1", status: "active", expires_at: Date.now() + 3600000 });
  env.KV.seed("sub:tenant1", { tenant_id: "tenant1", status: "active", tier: "basic", expires_at: Date.now() + 86400000 });

  // 未登录且无患者码 -> 401
  const unauth = await callWorker(env, "/api/places/suggest", { body: { q: "康宁医院" } });
  assert.equal(unauth.status, 401);

  // Cors 预检允许 X-Care-Access
  const cors = await callWorker(env, "/api/places/suggest", { method: "OPTIONS" });
  assert.match(cors.headers.get("Access-Control-Allow-Headers") || "", /X-Care-Access/i);

  // 无上游密钥时返回 unconfigured: true（不报错，允许前端降级到地址复制和外部地图）
  const unconfRes = await callWorker(env, "/api/places/suggest", {
    body: { q: "康宁医院", access: "qr-map-ok", tenant_id: "tenant1" }
  });
  assert.equal(unconfRes.status, 200);
  const unconfJson = await unconfRes.json();
  assert.equal(unconfJson.ok, true);
  assert.equal(unconfJson.unconfigured, true);
  assert.deepEqual(unconfJson.list, []);

  // 持有高德/百度密钥时，患者码可通过 X-Care-Access 与 body 存取定位、搜地点、算路线、查周边、出静态图
  const mapEnv = { ...env, AMAP_KEY: "test-amap-key", BAIDU_MAP_AK: "test-baidu-ak" };
  // 保存与读取 /api/location
  const locPost = await callWorker(mapEnv, "/api/location", {
    headers: { "X-Care-Access": "qr-map-ok" },
    body: { tenant_id: "tenant1", location: { lat: 39.908, lng: 116.397, cs: "wgs84", name: "我的出发地" } }
  });
  assert.equal(locPost.status, 200);
  assert.equal((await locPost.json()).ok, true);

  const locGet = await callWorker(mapEnv, "/api/location?tenant_id=tenant1&access=qr-map-ok", { method: "GET" });
  assert.equal(locGet.status, 200);
  const locData = await locGet.json();
  assert.equal(locData.location.name, "我的出发地");

  const pngBytes = new Uint8Array(600);
  pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);

  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes("restapi.amap.com/v3/assistant/inputtips")) {
      return new Response(JSON.stringify({
        status: "1",
        tips: [{ name: "康宁医院本部", district: "北京市朝阳区", address: "康宁路1号", location: "116.45,39.92" }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("restapi.amap.com/v3/place/text")) {
      return new Response(JSON.stringify({
        status: "1",
        pois: [{ name: "康宁医院本部", pname: "北京市", adname: "朝阳区", address: "康宁路1号", location: "116.45,39.92" }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("restapi.amap.com/v3/place/around")) {
      return new Response(JSON.stringify({
        status: "1",
        pois: [{ name: "康宁医院地面停车场", address: "康宁路1号南门", location: "116.451,39.921", distance: "140", type: "交通设施服务;停车场;公共停车场", typecode: "150904" }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("api.map.baidu.com/geoconv/v1/")) {
      return new Response(JSON.stringify({ status: 0, result: [{ x: 116.456, y: 39.926 }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("api.map.baidu.com/reverse_geocoding/v3/")) {
      return new Response(JSON.stringify({ status: 0, result: { formatted_address: "北京市朝阳区康宁路附近", addressComponent: { city: "北京市" } } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("api.map.baidu.com/directionlite/v1/transit") || u.includes("api.map.baidu.com/direction/v2/transit")) {
      return new Response(JSON.stringify({
        status: 0,
        result: {
          routes: [{
            distance: 3200,
            duration: 900,
            steps: [[{ instruction: "步行至地铁站，乘坐10号线至康宁路站" }]]
          }]
        }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("api.map.baidu.com/directionlite/v1/walking")) {
      return new Response(JSON.stringify({
        status: 0,
        result: { routes: [{ distance: 160, duration: 130 }] }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("api.map.baidu.com/place/v2/search")) {
      return new Response(JSON.stringify({
        status: 0,
        results: [{ name: "康宁医院地面停车场", address: "康宁路1号南门", location: { lat: 39.925, lng: 116.455 }, detail_info: { distance: 120 } }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.includes("restapi.amap.com/v3/staticmap") || u.includes("api.map.baidu.com/staticimage/v2")) {
      return new Response(pngBytes, { status: 200, headers: { "Content-Type": "image/png" } });
    }
    throw new Error("Unexpected fetch: " + u);
  }, async () => {
    const sug = await callWorker(mapEnv, "/api/places/suggest", {
      body: { q: "康宁医院", access: "qr-map-ok", tenant_id: "tenant1" }
    });
    assert.equal(sug.status, 200);
    const sugJson = await sug.json();
    assert.equal(sugJson.list.length, 1);
    assert.equal(sugJson.list[0].name, "康宁医院本部");

    const rt = await callWorker(mapEnv, "/api/places/route", {
      body: {
        mode: "transit",
        from: { name: "起点", lat: 39.908, lng: 116.397, cs: "wgs84" },
        to: sugJson.list[0],
        access: "qr-map-ok",
        tenant_id: "tenant1"
      }
    });
    assert.equal(rt.status, 200);
    const rtJson = await rt.json();
    assert.equal(rtJson.ok, true);
    assert.equal(rtJson.routes.length, 1);

    const nb = await callWorker(mapEnv, "/api/places/nearby", {
      body: { cat: "parking", center: sugJson.list[0], radius: 500, access: "qr-map-ok", tenant_id: "tenant1" }
    });
    assert.equal(nb.status, 200);
    const nbJson = await nb.json();
    assert.equal(nbJson.ok, true);
    assert.equal(nbJson.list[0].name, "康宁医院地面停车场");

    const sm = await callWorker(mapEnv, "/api/places/staticmap", {
      body: { c: nbJson.center, p: [nbJson.list[0]], access: "qr-map-ok", tenant_id: "tenant1" }
    });
    assert.equal(sm.status, 200);
    assert.match(sm.headers.get("Content-Type") || "", /^image\/png/);
  });

  // 订阅过期返回 403；超限返回 429
  env.KV.seed("sub:tenant-exp", { tenant_id: "tenant-exp", status: "expired", expires_at: Date.now() - 1000 });
  env.KV.seed("access:qr-map-exp", { tenant_id: "tenant-exp", status: "active", expires_at: Date.now() + 3600000 });
  const expRes = await callWorker(env, "/api/places/suggest", { body: { q: "医院", access: "qr-map-exp", tenant_id: "tenant-exp" } });
  assert.equal(expRes.status, 403);

  const minuteBucket = Math.floor(Date.now() / 60000);
  env.KV.seed("rl:care-map:qr-map-ok:" + minuteBucket, "30");
  const rlRes = await callWorker(env, "/api/places/suggest", { body: { q: "医院", access: "qr-map-ok", tenant_id: "tenant1" } });
  assert.equal(rlRes.status, 429);
  assert.equal((await rlRes.json()).code, "MAP_RATE_LIMITED");
});

test("医患双向沟通翻译接口支持术语译大白话与方言转普通话，严格执行 basic 拦截、脱敏、国内模型与急症红线", async () => {
  const env = { ...careEnv(), DOMESTIC_LLM_ONLY: "1", DASHSCOPE_KEY: "test-dashscope-key", GEMINI_API_KEY: "should-not-use" };
  env.KV.seed("access:qr-up-tr", { tenant_id: "tenant1", status: "active", expires_at: Date.now() + 3600000 });
  env.KV.seed("sub:tenant1", { tenant_id: "tenant1", status: "active", tier: "up", expires_at: Date.now() + 86400000 });

  // 参数校验与未登录拦截
  assert.equal((await callWorker(env, "/api/care/translate", { body: { mode: "bad", text: "测试", access: "qr-up-tr", tenant_id: "tenant1" } })).status, 400);
  assert.equal((await callWorker(env, "/api/care/translate", { body: { mode: "med_to_plain", text: "", access: "qr-up-tr", tenant_id: "tenant1" } })).status, 400);
  assert.equal((await callWorker(env, "/api/care/translate", { body: { mode: "med_to_plain", text: "测试" } })).status, 401);

  // basic 档阻断（患者码 + 登录账号都阻断）
  env.KV.seed("sub:tenant-basic", { tenant_id: "tenant-basic", status: "active", tier: "basic", expires_at: Date.now() + 86400000 });
  env.KV.seed("access:qr-basic-tr", { tenant_id: "tenant-basic", status: "active", expires_at: Date.now() + 3600000 });
  const basicRes = await callWorker(env, "/api/care/translate", {
    body: { mode: "med_to_plain", text: "糖化血红蛋白", access: "qr-basic-tr", tenant_id: "tenant-basic" }
  });
  assert.equal(basicRes.status, 403);
  assert.equal((await basicRes.json()).code, "TIER_UPGRADE_REQUIRED");

  env.KV.seed("token:basic-user-tok", "basicuser");
  env.KV.seed("user:basicuser", { care_scopes: [{ tenant_id: "tenant-basic", profile_id: "p1" }] });
  const basicUserRes = await callWorker(env, "/api/care/translate", {
    token: "basic-user-tok",
    body: { mode: "dialect_to_std", text: "心慌", tenant_id: "tenant-basic" }
  });
  assert.equal(basicUserRes.status, 403);
  assert.equal((await basicUserRes.json()).code, "TIER_UPGRADE_REQUIRED");

  const capturedBodies = [];
  const calledUrls = [];
  await withMockFetch(async (url, opts) => {
    calledUrls.push(String(url));
    const parsed = JSON.parse(opts.body);
    capturedBodies.push(parsed);
    const userMsg = parsed.messages.find((m) => m.role === "user")?.content || "";
    if (userMsg.includes("方言提示：川渝话")) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: "【给医生看的标准普通话】\n我这两天上腹部隐隐发胀，晚上躺下觉得胸口憋气。\n【方言词句对照说明】\n“心口窝不得劲”指胸骨下方闷胀不适。\n【建议可向患者补充确认】\n1. 持续几天了？\n2. 活动后是否加重？\n仅供诊室沟通辅助，请医生向患者本人核实为准。" } }]
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: "【大白话意思】\n这是一项反映近两三个月平均血糖情况的抽血检查。\n【复诊或检查前核对】\n请以医院开单要求为准。\n【下次可以问医生的问题】\n1. 这次数值比上次有变化吗？\n2. 下一次复查大概隔多久？\n以上仅帮助理解医学用语，不作诊疗结论，具体请以接诊医生为准。" } }]
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }, async () => {
    // 1. 医学术语转大白话 + 服务端脱敏校验
    const medRes = await callWorker(env, "/api/care/translate", {
      body: {
        mode: "med_to_plain",
        text: "糖化血红蛋白 7.8%，联系手机 13800138000，身份证 110101196501011234",
        access: "qr-up-tr",
        tenant_id: "tenant1"
      }
    });
    assert.equal(medRes.status, 200);
    const medJson = await medRes.json();
    assert.equal(medJson.ok, true);
    assert.equal(medJson.mode, "med_to_plain");
    assert.equal(medJson.redacted, true);
    assert.match(medJson.translated, /【大白话意思】/);

    // 确认发送给国内大模型的报文已脱敏且绝不走海外接口
    const sentPrompt = JSON.stringify(capturedBodies[0]);
    assert.equal(sentPrompt.includes("13800138000"), false);
    assert.equal(sentPrompt.includes("110101196501011234"), false);
    assert.ok(calledUrls.every((u) => u.includes("dashscope.cn-beijing.aliyuncs.com")));

    // 2. 方言转普通话 + 急症 120 强制前置校验
    const diaRes = await callWorker(env, "/api/care/translate", {
      body: {
        mode: "dialect_to_std",
        dialect: "川渝话",
        text: "心口窝不得劲，还有点胸痛和呼吸困难",
        access: "qr-up-tr",
        tenant_id: "tenant1"
      }
    });
    assert.equal(diaRes.status, 200);
    const diaJson = await diaRes.json();
    assert.equal(diaJson.ok, true);
    assert.equal(diaJson.dialect, "川渝话");
    assert.ok(diaJson.translated.startsWith("请立即就医或拨打120。"), "急症词汇必须强置 120 提示在最前");
    assert.match(diaJson.translated, /【给医生看的标准普通话】/);
  });
});

test("患者端 frontend/index.html 导诊地图与医患翻译前端契约及脚本语法完整", async () => {
  const html = await readFile(new URL("../frontend/index.html", import.meta.url), "utf8");
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 3);
  for (let i = 0; i < scripts.length; i++) {
    const code = scripts[i][1].trim();
    if (!code) continue;
    assert.doesNotThrow(() => new Script(code), `frontend/index.html 内联脚本 #${i + 1} 语法必须正确`);
  }

  for (const symbol of [
    "openMapGuide",
    "openCareTranslate",
    "openCareBigCard",
    "/api/places/suggest",
    "/api/places/route",
    "/api/places/nearby",
    "/api/places/staticmap",
    "/api/location",
    "/api/care/translate",
    "data-act=\"mapguide\"",
    "data-act=\"mapstep\"",
    "data-act=\"caretr\""
  ]) {
    assert.ok(html.includes(symbol), `frontend/index.html 必须接入 ${symbol}`);
  }
});
