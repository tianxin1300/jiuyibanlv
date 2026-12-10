# 就医伴侣 · 就医智能端（jiuyibanlv）

就医伴侣是面向医院诊前准备、院内指引与患者复诊整理的多租户轻量化平台，由 **静态多端页面（`frontend/`）** 与 **Cloudflare Worker 后端（`worker.js` + `care.js` + `care-catalog.js` + `care-prompts.js`）** 组成；根目录 `server.js` 仅用于本地开发与演示预览。

## 架构与三端入口

| 入口 | 文件 | 职责与数据边界 | 鉴权方式 |
|---|---|---|---|
| **患者端** | `frontend/index.html`（配 `sw.js` 离线缓存） | 医院指引、检查前准备、七步就诊任务、复诊备忘、AI 智能助手（仅限智能版 `up`） | 患者访问码 `access` + 医院订阅 `sub:{tenant}` 双锁；浏览器本机存储档案与凭证 |
| **院方工作台** | `frontend/staff.html` | R1–R6 分岗协同、R3 在线配置/旧版迁移/图片上传、R6 医务审核与回滚、R5 现场核销、月报与 CSV 导出 | 院方账号 Bearer Token + `care_scopes` 租户归属 + `staff_roles` 岗位校验 |
| **运营控制台** | `frontend/console.html` | 多医院租户管理、两档切换（通用版 `basic` / 智能版 `up`）、生成患者码/续费码、备份与恢复、审计日志 | `POST /api/admin/login` 获取管理员会话 Token |
| **离线表单生成器** | `frontend/gen.html` | 无登录离线填写旧版医院配置草稿，导出后在工作台通过 `/api/staff/catalog/migrate` 转为标准 `options/services` 结构并经审核上线 | 纯浏览器运行，导出 `_待发布检查.json` 需转交工作台校验 |

## 两档产品口径（已定型）

- **通用版（`basic`）**：开放全部非 AI 功能（多科室/多项目/流程指引与导诊位置导航/复诊打卡/惠民转盘抽签/R5 前台核销/月报图表与 CSV 导出），不开放智能端，服务端与前端统一拦截所有 AI 入口（返回 `403 TIER_UPGRADE_REQUIRED`）。
- **智能版（`up`）**：在通用版全部能力基础上开放患者智能助手、医患双向沟通翻译（术语转大白话与方言转普通话）、六角色工作台助手、七步任务匹配与加密摘要。

## 核心后端 API 契约

- **统一网关地址**：前端只读取 `frontend/deploy-config.js` 中的 `window.CARE_API_BASE_URL`（由单文件统一切换 Cloudflare / 阿里云 FC / 腾讯云 SCF 入口）；医院配置里的 `ai` 字段不再覆盖全站后端地址。
- **患者访问、导诊地图与事件**：
  - `GET /api/public/access?tenant_id=...&token=...`：双锁校验并返回公开配置与当前套餐档位（公开响应绝不下发 `tk` 等敏感凭证字段）。
  - `GET /api/public/catalog-image`：校验双锁后仅读取已发布目录引用的图片资源（`asset:`）。
  - `GET/POST/DELETE /api/location`、`POST /api/places/*`（`/suggest`、`/route`、`/nearby`、`/staticmap`）：支持已登录账号或 QR 患者访问码（`access` + `tenant_id` / `X-Care-Access`）双锁鉴权与每分钟 30 次 KV 限流，`basic`/`up` 两档均可用于院内步骤位置指引、到院路线规划与周边便民设施检索。
  - `POST /api/public/events`：仅接收白名单打卡/核销事件，经 `CARE_TASKS` Durable Object 事务原子去重后写入 KV；`POST /api/public/events/withdraw` / `DELETE /api/public/events` 支持患者按当前设备 `device_id` 撤回删除已传记录。
- **患者 AI、医患翻译与加密摘要（需 `up` 档 + 双锁 + 服务端脱敏）**：
  - `POST /api/ai/chat`：医院患者码正式问答入口（患者端智能助手页与七步任务页均走此接口；强制 `role: "R1"` + 患者码与订阅双锁 + `basic` 档拦截 + KV 每分钟 20 次限流 + 服务端病历脱敏 + SSE `stream: true` / JSON）。
  - `POST /api/care/translate`：医患双向沟通翻译入口（支持 `med_to_plain` 医学术语转通俗大白话、`dialect_to_std` 地方方言转标准就医普通话；支持患者码或已登录账号、`basic` 档拦截、KV 限流、服务端病历脱敏、国内模型与急症 120 红线强置前置）。
  - `POST /api/medical/summarize`、`GET /api/medical/summary`、`DELETE /api/medical/data`：前端脱敏并授权后加密存储 300 字内就诊摘要，支持患者彻底清除并写 tombstone。
- **七步任务与账务幂等（Durable Object 事务边界）**：
  - `POST /api/intel/match`（支持本地目录精确匹配或 FastGPT 转发）、`POST/GET/PATCH /api/care/tasks*`。
  - `POST /api/admin/renewals/confirm` 通过 `CARE_TASKS` DO 按租户串行加锁与幂等认领，防止并发确认导致重复延长期限。
- **院方与审核流**：
  - `/api/staff/me`、`GET/PUT /api/staff/config`（自动执行医疗/广告法禁用词硬拦截 `CATALOG_FORBIDDEN_WORDS`；支持 `mode: "submit_review"` 提交 R6 待审）、`POST /api/staff/config/review`（R6 批准/驳回）、`POST /api/staff/config/rollback`（历史版本回滚，控制台控制字段不可篡改）。
  - `POST /api/staff/catalog/migrate`：旧版 `gen.html` 配置无损转为标准 Schema 草稿（返回 `draft`、`blockers`、`warnings`；外链 `https://` 图片会明确提示公开端仅展示托管 `asset:` 或静态 `img/`）。
  - `/api/staff/config/image`、`/api/staff/members`、`/api/staff/events`、`/api/staff/redeem`、`/api/staff/billing`、`/api/staff/renewals/scan`。
- **AI 路由与脱敏边界**：
  - 医院患者问答走 `POST /api/ai/chat`、院方 R1–R6 走 `POST /api/chat`（`role`），均强制经 `care.js` `redactCareMessages` 脱敏并走国内模型（`DOMESTIC_LLM_ONLY = "1"`，默认千帆/通义）。
  - 控制台管理助手走 `POST /api/chat`（`chat: "web:console-assistant"` + admin session）；非控制台网页兜底同样触发服务端脱敏与 M2 医疗红线；非医疗通用多模态接口 `/v1/chat/completions` 在 `DOMESTIC_LLM_ONLY = "1"` 下已锁定禁用（`403 DOMESTIC_LLM_LOCKED`）。
- **定时调度**：
  - `wrangler.toml` 配置 `*/5 * * * *` 每 5 分钟触发提醒推送与定时任务；患者码过期清理与全量快照备份内置按日去重标记，每天只执行一次。

## 患者数据去向与留存边界（四分类）

| 数据类别 | 授权前提 | 处理/存储位置 | 留存周期与过期清理 | 撤回/清除机制 |
|---|---|---|---|---|
| **仅本机个人档案**（档案、时间线、指标、图片） | 本机新建或恢复导出备份 | 仅浏览器 `localStorage` | 跟随设备本地存储；清缓存或换机即清空 | 页面内直接删档或清理浏览器数据；备份不恢复上传授权 |
| **复诊打卡与核销事件**（日期、流程、流水号、奖项） | 患者主动勾选同意上传 + `access` 患者码 + 医院 `sub` 有效 | Worker `/api/public/events` → KV `ev:` / `evid:` | 仅接收 180 天内事件；随租户备份最多留存 90 天 | `POST /api/public/events/withdraw` / `DELETE /api/public/events` 按 `device_id` 一键撤回删除 |
| **智能助手问答**（`up` 档患者码） | `up` 档 + 双锁 + 每分钟 20 次 KV 限流 | `/api/ai/chat` 服务端脱敏后直连国内模型（千帆/通义） | 助手对话历史与提醒记录 KV TTL **7 天**自动过期删除 | 患者页随时清空会话；提醒支持单条完成/删除 |
| **加密就诊摘要**（≤300 字，可选） | 患者登录账号 + `care_scopes` + 明确知情同意 | `/api/medical/summarize` 脱敏+对称加密存 KV `summary:` | 主动保存直到患者删除；快照备份最多留存 90 天 | `DELETE /api/medical/data` 彻底清除服务端摘要、专项快照并写 tombstone 防快照恢复 |

## 目录结构

```text
frontend/
  index.html         患者端单页（APP_VER 与 sw.js 版本必须一致）
  sw.js              患者端离线缓存（显式跳过 /staff /console /preview）
  staff.html         院方工作台（R1–R6 协同、配置发布与 R6 审核回滚）
  console.html       平台运营控制台
  gen.html           离线旧版配置生成器
  preview.html       多端预览外壳
  deploy-config.js   全站唯一公开后端网关地址配置
  ca-extras.js       提醒铃铛与本地辅助脚本
  qr.js              二维码生成库
worker.js            Cloudflare Worker 业务主入口
care.js              医疗脱敏、国内模型路由（DOMESTIC_LLM_ONLY）与 Durable Object 状态机
care-catalog.js      医院配置单一规范 Schema 校验、禁用词门禁与旧版迁移
care-prompts.js      M1–M6 共享内核与 R1–R6 角色提示词
wrangler.toml        Cloudflare Worker / KV / Durable Object / Cron 部署配置
server.js            本地开发与演示沙箱入口（非生产持久化环境）
templates/           配置模板（通用版 / 智能版）
docs/                共享内核提示词与历史更新日志
tests/               Node 原生自动化测试（npm test）
```

## 本地预览与安全边界

```bash
npm test
npm run build
npm run lint
npm run dev
```

- `server.js` **仅用于本地开发与沙箱预览**（使用内存 `MemoryKV` / 内存 DO 模拟，重启即清空状态）。
- 在生产环境（`NODE_ENV=production` 或 `APP_ENV=production`）下，`server.js` 会自动关闭演示数据初始化、停用 `/api/preview/demo-session`、取消 HTML 自动登录注入，并拒绝使用默认演示管理员密钥。
- 本地运行建议保持 `LOCAL_ONLY=1`（监听 `127.0.0.1`），正式生产应由静态托管服务分发 `frontend/` 并由 Cloudflare Worker（或国内云函数对等网关）承载 `/api/*`。
