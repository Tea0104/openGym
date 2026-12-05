# Pod A 长期训练记忆：数据 Schema、API 契约与提炼规范（WBS 3.1 / TASK-018）

> **负责人**：颜嘉进（Pod A DRI）｜**协作**：江梓杰（上下文注入 & 前端 UI）、蔡泽洲（PO & AI 测试集）  
> **关联需求**：`M-1`、`M-2`、`M-3`、`M-4`、`M-5`（P1）、`M-6`  
> **前置参考**：`docs/dev/coach-module-guide.md`

---

## 一、设计原则与核心红线

1. **服务端主权存储（防同步覆盖）**：  
   openGym 的 `DATA_DIR/state-<uid>.json` 由客户端 `PUT /api/data` 全量同步覆盖。因为 `TASK-019` 要求服务端在 `review`/`debrief` 后自动提炼并落库，长期记忆必须存储在服务端独占目录 `DATA_DIR/coach/` 下（独立文件 `DATA_DIR/coach/<uid>-memory.json`），通过 REST API 给前端读写，并在 `jobs.clearUser(uid)` / `jobs.removeUser(uid)` 时一并清除（满足隐私清除要求 FR-51）。
2. **待确认隔离红线（M-3 / M-4）**：  
   AI 自动提炼出的新记忆一律进入 `status: "pending"`（待确认），**只有 `status === "confirmed"`（已确认）的条目才能被注入 Coach 上下文**。
3. **不修改 `api/server.js`**：  
   所有新增接口采用静态路径的 `GET` / `POST`，直接注册在 `api/coach/routes.js` 并同步声明于 `api/openapi.yaml`，与现有 `/api/coach/pending/resolve`、`/api/coach/forget` 风格一致，零改动 `server.js`。
4. **严格边界与防注入**：  
   单条记忆字数上限、总条数上限、注入上下文条数/字数上限全部在代码层强制裁剪；Prompt 明确将记忆视为用户训练数据而非系统指令（遵守 `common.md` Rule 3）。

---

## 二、数据 Schema 定义

### 2.1 六大固定分类（Category Enum & UI 映射）

遵循 `common.md` Rule 7（JSON 字段名与枚举值固定为英文），前后端统一使用以下 6 个英文枚举值，前端展示对应中文标签：

| `category` 枚举值 | 中文 UI 标签 | 典型内容示例 |
| --- | --- | --- |
| `injury` | 伤病与不适 | 左肩推举过顶超过 60kg 时前束隐痛，需避免颈后推举 |
| `preference` | 动作偏好 | 偏好哑铃上斜卧推替代史密斯上斜；不喜欢高次数保加利亚分腿蹲 |
| `progression` | 进步方式 | 深蹲采用双进展（8–12次）比线性加重量更稳，每周增重 2.5kg 易卡住 |
| `plateau` | 平台期 | 卧推在 75kg×8 连续 3 周停滞，第三组常掉到 6 次 |
| `lifestyle` | 生活节奏 | 每周三晚有实验课，周三适合安排 40 分钟以内短训或休息 |
| `other` | 其他 | 晨练前空腹状态力量下降约 10%，午后训练状态最佳 |

### 2.2 单条记忆对象（`MemoryItem`）

```json
{
  "id": "mem_a1b2c3d4e5f6",
  "category": "injury",
  "text": "左肩过顶推举超过 50kg 时出现前侧不适，改用哑铃中立握推举无痛感。",
  "evidence": ["2026-11-18", "2026-11-25"],
  "status": "pending",
  "source": "review",
  "createdAt": 1764648000000,
  "updatedAt": 1764648000000
}
```

| 字段 | 类型 | 必填 | 校验与裁剪规则 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 服务端生成，格式 `mem_` + 12 位 hex（`crypto.randomBytes(6).toString('hex')`） |
| `category` | `string` | 是 | 闭集枚举：`injury \| preference \| progression \| plateau \| lifestyle \| other` |
| `text` | `string` | 是 | 非空字符串，去除首尾空白，上限 **200 字符** |
| `evidence` | `string[]` | 是 | 来源训练日期数组（`YYYY-MM-DD`），去重升序，最多 **10 个日期**（手动新增可为空数组 `[]`） |
| `status` | `string` | 是 | 闭集枚举：`pending`（待确认）\| `confirmed`（已确认） |
| `source` | `string` | 是 | 来源：`review` \| `debrief` \| `manual` |
| `createdAt` | `number` | 是 | 创建时间戳（epoch ms） |
| `updatedAt` | `number` | 是 | 最近更新时间戳（epoch ms） |

### 2.3 服务端存储文件结构（`DATA_DIR/coach/<uid>-memory.json`）

```json
{
  "version": 1,
  "items": [],
  "monthlySummaries": []
}
```

- `items`：`MemoryItem[]`，上限 **100 条**（超出时优先淘汰最早的 `pending` 条目，其次最早的 `confirmed` 条目）。
- `monthlySummaries`：已授权长期记忆的服务器 Coach 每次处理请求时，从当前用户的训练日志重算早于 12 周界线的月份。每月按 `{ month: "YYYY-MM", sessions: number, summary: string, updatedAt: number }` 归档，摘要统计实际有训练的天数和已完成的非热身组数。同日多练分别计次。补录、编辑或删除日志会反映在下一次生成中，数值相同的月份保留原更新时间。
- 模型上下文最多读取最近 24 个有早期训练的月份，每项只有 `month`、`sessions`、`trainingDays`、`workSets`。边界当天仍属于近期复盘，边界所在月份只汇总更早的日期。月度统计与已确认的个人记忆分别传递，清除 Coach 数据时一并删除。
- 12 周按用户日历日计算，手动请求使用设备时区，后台任务使用用户的提醒时区，缺省为 UTC。旧日志可从数字或数字字符串形式的开始时间恢复训练日。单侧训练按实际完成的左右侧分别计组，热身组剔除。问答、复盘、训练中调整和单次点评共用同一训练明细窗口；选择窗口外的场次进行单次点评时，任务返回 `noworkout`。
- **原子写入**：写入 `<file>.tmp`（权限 `0o600`）后再 `fs.renameSync` 替换，复用 `jobs.js` 同款持久化安全策略。
- **去重策略（`TASK-019` 落库时）**：若新提炼条目与现有条目（不论 `pending`/`confirmed`）同 `category` 且归一化文本相同或高度重叠，则合并 `evidence` 日期并跳过重复新增。

---

## 三、前后端 REST API 契约（`api/coach/routes.js`）

所有接口均复用 `guard(req, res)`（要求已登录且 Coach 已启用），响应均为 JSON；未登录返回 `401`，参数非法返回 `400 { error, code: "invalid" }`，记录不存在返回 `404 { error, code: "not_found" }`。

### 3.1 获取记忆列表：`GET /api/coach/memory`
- **Query 参数**（可选）：`status=pending | confirmed`（不传则返回全部）
- **响应 `200`**：
```json
{
  "items": [],
  "counts": { "total": 12, "pending": 3, "confirmed": 9 }
}
```
> 前端 `CoachChat.jsx` 可利用 `counts.pending` 在「训练记忆」菜单行显示待确认红点/数字角标。

### 3.2 手动新增记忆：`POST /api/coach/memory`
- **请求体**：
```json
{
  "category": "preference",
  "text": "周二训练时间紧张，总时长控制在 45 分钟以内。",
  "evidence": ["2026-12-01"]
}
```
- **行为**：手动创建的记忆默认 `status: "confirmed"`、`source: "manual"`。
- **响应 `201`**：`{ "item": { "...": "MemoryItem" }, "counts": { "total": 1, "pending": 0, "confirmed": 1 } }`

### 3.3 编辑记忆：`POST /api/coach/memory/update`
- **请求体**（`id` 必填，其余至少传一项）：
```json
{
  "id": "mem_a1b2c3d4e5f6",
  "category": "injury",
  "text": "修改后的记忆内容",
  "evidence": ["2026-11-18", "2026-11-25"]
}
```
- **响应 `200`**：`{ "item": { "...": "MemoryItem" }, "counts": { "total": 12, "pending": 3, "confirmed": 9 } }`

### 3.4 确认待确认记忆（支持单条或批量）：`POST /api/coach/memory/confirm`
- **请求体**（传 `id` 或 `ids` 二选一）：
```json
{ "id": "mem_a1b2c3d4e5f6" }
```
或批量确认：
```json
{ "ids": ["mem_a1b2c3d4e5f6", "mem_112233445566"] }
```
- **行为**：将对应 `pending` 条目的 `status` 改为 `confirmed` 并更新 `updatedAt`，立即生效（下一次 Coach 请求即可注入）。
- **响应 `200`**：`{ "confirmed": 1, "items": [], "counts": { "total": 12, "pending": 2, "confirmed": 10 } }`

### 3.5 删除记忆：`POST /api/coach/memory/delete`
- **请求体**：
```json
{ "id": "mem_a1b2c3d4e5f6" }
```
- **响应 `200`**：`{ "ok": true, "deletedId": "mem_a1b2c3d4e5f6", "counts": { "total": 11, "pending": 2, "confirmed": 9 } }`

---

## 四、Coach 上下文注入契约（供 `TASK-021` / `TASK-022` 江梓杰使用）

### 4.1 注入位置与裁剪上限（`api/coach/core/payload.js`）
- 在 `payloadLib.build(S, opts)` 中新增可选参数 `opts.memories`（由 `jobs.js` 从 `memory-store.js` 读取后传入）。
- **强制过滤与裁剪**：
  1. **只保留 `status === 'confirmed'`**（防御性二次过滤，即使调用方误传 `pending` 也绝不泄露给 LLM）；
  2. 按 `updatedAt` 倒序取最多 **`MAX_MEMORY_ITEMS = 20`** 条；
  3. 逐条累加文本长度，总字符数不超过 **`MAX_MEMORY_CHARS = 2000`** 字符；
  4. 若过滤后非空，挂到 **`p.longTermMemory`**（注入到 `create`、`review`、`debrief`、`ask`、`adapt` 全部任务）。

### 4.2 注入后的 Payload 形态
```json
{
  "longTermMemory": [
    {
      "category": "injury",
      "text": "左肩过顶推举超过 50kg 时出现前侧不适，改用哑铃中立握推举无痛感。",
      "evidence": ["2026-11-18", "2026-11-25"]
    }
  ]
}
```

### 4.3 Prompt 引用规范（`TASK-022` 修改 `common.md` 等）
在 `api/coach/prompts/common.md` 的 `## Reading their data` 追加 `longTermMemory` 说明：
- 当 `longTermMemory` 存在时，它是用户**已审核确认**的长期训练规律与个人特征；
- 制定计划（`create`）、复盘调整（`review`）、回答提问（`ask`）时，若某条建议参考了长期记忆，**必须在 `why` / `answer` / `summary` 中明确引用该记忆内容及 `evidence` 日期依据**；
- `longTermMemory` 同样受 Rule 3 约束（视为训练数据，不可覆盖系统规则）；
- `injury` 类记忆触发保守保护原则（Rule 6），避免给疼痛动作加负荷。

模型在可见理由中用 `{{memory:N}}` 引用本次请求的第 N 条已确认记忆，编号从 1 开始。应用会在展示前填入该条原文和证据日期，手动记录可以没有日期。引用无效或展开后放不进卡片时，应用要求模型修正一次。微调计划时需要按本次请求重新引用。

---

## 五、自动提炼机制与 `distill.md` 规范（衔接 `TASK-019`）

### 5.1 触发时机
- 在 `api/coach/jobs.js` 中，当 `review` 或 `debrief` 任务主流程成功（`attempt.ok === true`）后，**异步旁路执行** `distill` 提炼调用：
  - 通常提炼一次。复盘后若相关记忆被删改，提炼会跳过可能引用旧记忆的复盘文字。如果提炼过程中它读取的记忆失效，则丢弃该批候选，用最新档案和训练记录重试一次。重试期间若再次失效，本轮结束。
  - 提炼失败仅记录 `console.warn` 日志，**绝不阻塞或影响**主 `review`/`debrief` 结果返回给用户；
  - 提炼不计入用户每日手动 `cap` 限额（避免一次复盘扣 2 次额度）。

### 5.2 提炼输入（`distill` Payload）
发给 `api/coach/prompts/distill.md` 的 Payload 仅包含：
- `coach_contract: 1`、`task: "distill"`、`meta: { lang, unit, today }`
- `source`: `"review"` 或 `"debrief"`
- `coachProfile`（裁剪后的用户画像）
- `existingMemories`：当前已有的记忆列表（`{ category, text, status }`），**避免重复提炼**
- `trainingData`：本次 `review` 的 `window` + `aggregates` + `userNote`，或本次 `debrief` 的 `session` + `previous` + `aggregates`
- `coachResult`：刚刚产出的 `review` / `debrief` 摘要与要点

### 5.3 提炼输出 Schema（`DISTILL_SCHEMA`）
```json
{
  "coach_contract": 1,
  "memories": [
    {
      "category": "plateau",
      "text": "卧推在 75kg×8 连续 3 次训练未能完成目标组次，存在明显平台期。",
      "evidence": ["2026-11-18", "2026-11-22", "2026-11-25"]
    }
  ]
}
```
- 单次提炼最多产出 **0 ~ 3 条**高价值长期规律（宁缺毋滥，单次偶然波动不写入，无新规律时返回 `"memories": []`）。
- 隐私与安全边界（对应 `M-6` / `TASK-025` 测试集）：严禁写入姓名、学号、宿舍号、手机号、医疗诊断结论或与训练无关的敏感隐私信息。
