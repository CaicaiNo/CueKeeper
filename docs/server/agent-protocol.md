# 服务端 / 客户端协议

协议版本 `1`，定义在 `shared/src/protocol.ts`。传输为 HTTP/1.1；服务端推送使用 SSE。所有接口返回 JSON（下载接口除外），错误统一为：

```json
{
  "requestId": "req_...",
  "error": {
    "status": 403,
    "code": "FORBIDDEN",
    "retryable": false,
    "message": "..."
  }
}
```

## 认证

| 角色 | 请求头 | 说明 |
| --- | --- | --- |
| 管理台 | `Authorization: Bearer <admin-token>` | 配置中 `scopes` 含 `admin` |
| 客户端 | `Authorization: Bearer <agent-token>` | enrollment 换取，或 `agents[].tokenSha256` 对应明文 |
| 报告上传 | `Authorization: Bearer <runs-token>` | 原有 `runs:read` / `runs:write` |

token 只以 SHA-256 摘要保存在配置或 `meta/state.json`。agent token 响应只在 enrollment 时返回一次。

## 客户端接入

客户端可以由工作台顶栏的「连接服务器」按钮接入，也可以直接使用 CLI。接入是可选的：不连接服务器时，录制、编辑和本地回放都照常工作。接入后顶栏会显示「已连接服务器 <主机名>」并亮绿灯。

```sh
# 首次接入：用 enrollment token 换取 clientId + agent token，写入 ~/.cuekeeper/agent.json（0600）
cuekeeper agent enroll --server https://server.example.com --token <enrollment-token> --name "Mac mini 01"

# 保持在线并接收任务；--flows 指定本地工作流扫描目录
cuekeeper agent start --allow-shell --flows ~/.cuekeeper/recordings

# 查看本地配置、最近同步时间和已下载的更新（不输出 token）
cuekeeper agent status

# 手动检查并下载最新发布包，校验 SHA-256 后落盘，不替换当前 App
cuekeeper agent update
```

- 工作台按钮通过本地回环 `/api/agent/state|start|stop` 调用同一套逻辑；enrollment token 只在该回环请求里传递，不进入页面状态或日志。Agent 是工作台的子进程，工作台关闭时一并停止。通过工作台启动的 Agent 固定带 `--allow-shell --auto-update`，界面上不再提供这两个开关，也不提供单独的停止按钮。
- 每个 `agent.json` 同一时间只允许一个 Agent：`agent.lock` 记录 pid，直接再启动会报 `AGENT_ALREADY_RUNNING`；工作台启动新 Agent 前会先停掉锁里属于同一 config 的旧进程，避免同一 clientId 出现两条 SSE。
- 直接运行 CLI 的 `agent start` 默认不执行 Shell；必须显式加 `--allow-shell`，并且服务端 `settings.allowShell` 不能是 `false` 才会放行 Shell 步骤。
- 自动更新只负责下载和校验，替换/重启由客户端的 updater 完成；`--auto-update` 在连接时下载，`cuekeeper agent update` 手动下载。
- 本地工作流按 `*.flow.json` 扫描，文件名只用于告警，绝对路径不会上报。sync 只上报清单，不会自动上传文档；管理员在客户端详情勾选工作流后，服务端发送 `flow.upload`，agent 只上传所选摘要。
- 任务结束后，含 `flow` 步骤的任务会把最终报告自动 `PUT` 到 `/api/v1/agent/tasks/{id}/report`；上传前在 `~/.cuekeeper/agent-reports/` 保留一份 0600 本地副本，并带上 `X-Report-Sha256`。瞬时失败按指数退避重试；最终失败只记日志并保留本地副本，不重跑任务。报告摘要与任务工作流不一致时不上传。纯 `shell` 任务的步骤结果仍通过事件回传。
- 每个任务结束时，agent 还会把本次运行的纯文本执行日志 `PUT` 到 `/api/v1/agent/tasks/{id}/log`：顶层每个步骤一段，`flow` 步骤内再按工作流条目分段，包含 Shell 的 stdout/stderr。日志上限 1 MiB，服务端存到 `results/<taskId>/task.log`，报告页和任务详情都能直接下载。
- 管理台可给客户端设置显示别名：`PATCH /api/v1/admin/clients/{id}` 带 `{ "alias": "机房 A" }`，留空清除。别名只影响服务端展示（列表、任务、详情、工作台标题），enrollment 的 `name` 保留；agent 每次 sync 不会覆盖它。

## 服务端工作台视图

管理台客户端详情的「工作台」标签不是 iframe 镜像，而是服务端自己的界面，布局参考客户端的三栏（会话 / 步骤 / 步骤详情）。它只通过一组固定的 workbench API 读取和修改客户端当前流程：

```text
浏览器 /admin/clients/<clientId>#workbench
  -> 服务端 WorkbenchApi
  -> SSE http.request 帧
  -> agent fetch http://127.0.0.1:<workbench-port>/<path>
  -> POST /api/v1/agent/proxy 回传状态、头和 base64 响应体
```

- 请求体上限 8 MiB；普通请求 60 秒超时，`/api/run` 允许 15 分钟。管理台只做隧道，不复制客户端的业务逻辑。

- `GET /api/v1/admin/clients/{id}/workbench`：汇总 `/api/state`、`/api/batch/state`、`/api/run/status`。
- `POST /api/v1/admin/clients/{id}/workbench`：

| action | 载荷 | 作用 |
| --- | --- | --- |
| `open` | `{ path }` | 从客户端本地队列打开一条工作流 |
| `edit` | `{ op }` | 一个 `EditOp`：`update`/`delete`/`move`/`insert`/`assert`，写回客户端草稿 |
| `save` | `{}` | 在客户端生成修订文件 |
| `undo` / `redo` | `{}` | 撤销/重做编辑 |
| `run` | `{ mode: "live"\|"dry-run", confirm, target?, inputs? }` | 运行当前流程；实时回放需要 `confirm: true` |
| `stop` | `{}` | 停止当前运行 |
| `status` | `{}` | 刷新运行状态 |

- 传输仍是 agent 隧道的 `http.request` 帧和 `POST /api/v1/agent/proxy` 回传，但服务端只允许上表涉及的路径；客户端本地配置（权限、导入目录、sudo 密码、Agent 连接）没有对应接口。
- 页面可直接编辑常用字段：应用/窗口、控件角色/名称/标识、输入文本或参数名、按键、点击次数/鼠标键、等待超时、滚动方向/幅度，并支持删除与上移/下移。拾取控件、插入步骤、解决捕获缺口等仍需在客户端工作台完成。
- 左侧本地工作流来自客户端的批次队列（`test-*` / `flow.edited-*`）；原始 `recording-*.flow.json` 不在队列里，但当前已打开的录制会照常显示在中间时间线。
- agent 端仍会拒绝 `/api/import`、`/api/agent/*`、`/api/guide/*`、`/api/sudo/*`、`/api/report/export`、`/api/batch/{reveal,alias,copy,delete}` 和 `/mcp`，作为第二道防线；`/api/batch/open` 允许，因为它是从客户端队列里选中一条工作流来编辑。
- 服务端 UI 每 1.5 秒轮询一次工作台状态；实时回放前必须确认，存在未保存修改时要先保存。
- 一致性：工作台里的成功修改会让 agent 在 600 ms 后自动 sync 工作流；服务端任务仍走 `task.updated` / sync 快照，断线重连后用 sync 快照恢复。
- Workbench 的 `agent start` 由工作台启动时自动带上 `--workbench http://127.0.0.1:<port>`；单独运行 agent 时没有工作台，相关接口返回 503。

## 接入流程

### 1. Enrollment

```http
POST /api/v1/agent/enroll
Authorization: Bearer <enrollment-token>
Content-Type: application/json

{
  "name": "Mac mini 01",
  "hostname": "mini.local",
  "os": "macos",
  "arch": "arm64",
  "version": "0.1.0",
  "capabilities": ["replay", "shell", "screenshot"],
  "labels": ["lab"]
}
```

```json
{
  "protocol": 1,
  "clientId": "cli_...",
  "token": "<agent-token>",
  "serverTime": "2026-12-04T00:00:00.000Z"
}
```

agent 把 `clientId` 和 `token` 存到本地私有配置（权限 0600）。token 丢失只能重新 enrollment 或由管理员在配置中预置。

### 2. 同步

```http
POST /api/v1/agent/sync
Authorization: Bearer <agent-token>
```

```json
{
  "version": "0.1.0",
  "hostname": "mini.local",
  "os": "macos",
  "arch": "arm64",
  "capabilities": ["replay", "shell"],
  "flows": [
    {
      "id": "login",
      "name": "登录回归",
      "sha256": "<flow 原始字节 sha256>",
      "bytes": 12345,
      "updatedAt": "2026-12-04T00:00:00.000Z"
    }
  ]
}
```

响应：

```json
{
  "protocol": 1,
  "serverTime": "...",
  "client": { "id": "cli_...", "status": "online", "connected": false, "...": "..." },
  "tasks": [ /* 未终结任务，按创建时间排序 */ ],
  "missingFlows": ["<sha256>"],
  "settings": {
    "heartbeatIntervalMs": 15000,
    "allowShell": true,
    "requireLocalShellApproval": true,
    "updateCheckIntervalMs": 300000
  },
  "update": { "available": false, "currentVersion": "0.1.0" }
}
```

`missingFlows` 为兼容保留字段，现在恒为空；文档上传改由管理端选择性触发（见 `flow.upload`）。上传体必须与摘要对应的原始 JSON 字节完全一致。

### 3. SSE 连接

```http
GET /api/v1/agent/stream
Authorization: Bearer <agent-token>
Accept: text/event-stream
```

连接建立后第一条事件是 `hello`，内容为：

```json
{
  "protocol": 1,
  "serverTime": "...",
  "client": { "...": "..." },
  "tasks": [ /* 未终结任务 */ ],
  "settings": { "...": "..." },
  "update": { "...": "..." }
}
```

之后服务端按需推送：

| 事件 | 载荷 | 客户端动作 |
| --- | --- | --- |
| `task.assigned` | `{ seq, type, at, task }` | 若本地没有该任务，开始执行；已有则按 `stepStates` 恢复 |
| `task.updated` | `{ task }` | 更新待执行步骤；运行中的前缀步骤不变 |
| `task.paused` | `{ taskId, revision }` | 当前步骤完成后暂停，不再启动下一步 |
| `task.resumed` | `{ taskId, revision }` | 从当前步骤继续 |
| `task.cancelled` | `{ taskId, revision, reason }` | 终止当前步骤并回传 `task.finished(cancelled)` |
| `flow.upload` | `{ sha256s }` | 从本地清单中按摘要上传指定工作流 |
| `flow.sync` | `{}` | 旧版全量 sync；服务端不再发送 |
| `release.available` | `{ release }` | 可选：立即提示/下载更新 |
| `server.notice` | `{ level, message }` | 展示或记录 |

`hello.tasks` 和 sync 响应里的 `tasks` 包含该客户端所有未终结任务（含 `queued`）。agent 只执行 `assigned`、`running`、`paused`；`queued` 只用于展示队列和断线恢复，不要提前执行。

SSE 注释行 `: heartbeat` 每 `heartbeatIntervalMs` 发送一次。断线后客户端应指数退避重连，重连后以 `hello` 快照为准；服务端不重放旧事件。

### 4. 事件回传

```http
POST /api/v1/agent/events
Authorization: Bearer <agent-token>
Content-Type: application/json
```

```json
{
  "events": [
    { "seq": 1, "type": "task.started", "taskId": "tsk_...", "revision": 1, "at": "..." },
    { "seq": 2, "type": "step.started", "taskId": "tsk_...", "revision": 1, "at": "...",
      "stepId": "s1", "index": 0 },
    { "seq": 3, "type": "flow.step", "taskId": "tsk_...", "revision": 1, "at": "...",
      "stepId": "s1", "entry": { "id": "inner-1", "kind": "click", "status": "passed" } },
    { "seq": 4, "type": "step.finished", "taskId": "tsk_...", "revision": 1, "at": "...",
      "stepId": "s1", "index": 0, "state": "passed", "durationMs": 40 },
    { "seq": 5, "type": "task.finished", "taskId": "tsk_...", "revision": 1, "at": "...",
      "state": "passed", "counts": { "total": 1, "passed": 1, "failed": 0,
      "blocked": 0, "skipped": 0, "notCompleted": 0 } }
  ]
}
```

响应：

```json
{ "protocol": 1, "accepted": 5, "lastSeq": 5, "serverTime": "..." }
```

- `seq` 按任务单调递增，从 1 开始。服务端忽略 `seq <= lastAgentSeq` 的重复事件，所以网络重试是安全的。
- 一个批次最多 500 条、1 MiB。服务端先校验整批的目标任务和归属，再统一写入；批次中任一条非法则整批拒绝。
- `revision` 是客户端收到的任务修订号；服务端用它做诊断，不据此丢弃步骤事件。
- `step.finished.state`：`passed`、`failed`、`blocked`、`skipped`、`cancelled`、`interrupted`。
- `task.finished.state`：`passed`、`failed`、`blocked`、`cancelled`、`interrupted`。
- `task.finished` 之后服务端把该客户端队列中的下一个任务置为 `assigned` 并推送。

### 5. 结果回收

任务结束后，agent 应把完整报告传回服务端。客户端 agent 对包含 `flow` 步骤的任务会自动上传 `cuekeeper run --json --report` 产生的报告（`dry-run` 也上传）；纯 `shell`/`wait`/`note` 任务没有工作流报告，步骤结果仍通过事件回收。服务端按内容类型接受两种格式：

```http
PUT /api/v1/agent/tasks/{taskId}/report
Authorization: Bearer <agent-token>
Content-Type: application/json
X-Report-Sha256: <sha256>        # 可选，带上则服务端必须校验一致
```

或：

```http
PUT /api/v1/agent/tasks/{taskId}/report
Authorization: Bearer <agent-token>
Content-Type: application/zip
Content-Length: <bytes>
```

- JSON：`report.json`（v1 或 v2 schema），上限 16 MiB。适合工作流包含 Shell、无法打包 ZIP 的情况；服务端生成的只读结果页按时间线展示每一步的偏移、耗时、状态和字段，并附上 `task.log` 原文与下载。
- 客户端上传前会把 JSON 写到 `~/.cuekeeper/agent-reports/<taskId>.json`（0600），请求带 `X-Report-Sha256`；瞬时失败指数退避重试，最终失败保留本地副本。任务绑定的工作流摘要不一致时客户端不会发起上传。
- ZIP：`report pack` 生成的包（`index.html`、`report.json`、`flow.json`、`manifest.json`），上限 256 MiB；服务端按不可信归档校验，并保留预渲染查看器。
- 如果任务绑定了一个工作流，报告的 `flowSha256` 必须与该工作流的规范化摘要一致，否则返回 `409 TASK_REPORT_FLOW_MISMATCH`。
- 同一任务可以重传；摘要相同的重复上传幂等返回。
- 成功后任务多出 `result`：

```json
{
  "format": "json",
  "sha256": "...",
  "bytes": 12345,
  "flowId": "login",
  "status": "passed",
  "mode": "replay",
  "uploadedAt": "...",
  "viewer": true
}
```

管理端下载：`GET /api/v1/admin/tasks/{id}/report`；查看：`GET /api/v1/admin/tasks/{id}/viewer`。管理台任务详情会显示「查看报告 / 下载结果」。

### 6. 执行日志

任务结束后，agent 还会上传一份纯文本执行日志（shell 步骤的 stdout/stderr、流程运行的 stderr 与报告里的 shell 输出），上限 1 MiB：

```http
PUT /api/v1/agent/tasks/{taskId}/log
Authorization: Bearer <agent-token>
Content-Type: text/plain; charset=utf-8
```

服务端保存为 `results/<taskId>/task.log`：

- 管理端下载：`GET /api/v1/admin/tasks/{id}/log`
- 报告查看器会内嵌日志并给出「下载日志」链接；任务详情也有「下载日志」按钮
- 删除任务时日志随结果目录一起清理

## 任务模型

服务端下发的任务默认就是**一条工作流文件**：`POST /api/v1/admin/tasks` 可以只传 `flowSha256`（可带 `inputs`），服务端自动生成一个 `flow` 步骤。工作流内部可以包含 Shell 步骤，客户端执行时一并处理；服务端不需要把 Shell 拆成独立任务步骤。

- 服务端按 `flowSha256` 使用**自己保存的工作流文件**下发；客户端按摘要下载到私有工作目录，不读取也不依赖客户端的本地路径。
- 下发前服务端会校验这份文件：含未解决 `gap` 步骤的流程直接返回 `409 FLOW_HAS_GAPS` 并列出 step id，客户端不会收到任务。工作流列表同时返回 `gapCount` / `gapSteps`，管理台会标「缺口」并禁用「下发」。

```json
{
  "id": "tsk_...",
  "clientId": "cli_...",
  "name": "回归 · 登录",
  "state": "queued",
  "revision": 1,
  "flowId": "login",
  "flowSha256": "<工作流文件摘要>",
  "flowHash": "<规范化工作流摘要>",
  "flowName": "登录回归",
  "steps": [
    {
      "id": "flow",
      "kind": "flow",
      "flowId": "login",
      "flowSha256": "<工作流文件摘要>",
      "inputs": { "account": "demo" },
      "dryRun": false,
      "headed": true
    }
  ],
  "stepStates": [
    { "stepId": "flow", "kind": "flow", "state": "pending" }
  ],
  "counts": { "total": 1, "passed": 0, "failed": 0, "blocked": 0,
    "skipped": 0, "notCompleted": 1 },
  "createdAt": "...",
  "updatedAt": "..."
}
```

高级调用仍可以传显式 `steps` 数组，按 `flow` / `shell` / `wait` / `note` 组合；管理台默认只走工作流文件。

步骤约束：

- `flow`：`flowSha256` 必须已在服务端工作流库中；agent 可通过 `GET /api/v1/agent/flows/{sha256}` 取文档。`inputs` 最多 100 个字符串键值；`dryRun`/`headed` 透传。
- `shell`：`argv` 与 `command` 二选一；`argv` 1–65 项，逐项原样传参；`command` 走客户端配置的 shell。`env` 最多 32 项，值可以是普通字符串或 `{ "secretEnv": "NAME" }`；服务端不保存 secret 值。
- `wait`：1–300,000 ms。
- `note`：最多 4,000 字符，不执行。
- 一个任务最多 200 步、1 MiB。

### 状态机

```text
queued → assigned → running → passed | failed | blocked | interrupted
                         ↘ paused → running
queued/assigned/running/paused → cancelled
```

一个客户端同一时间只有一个 `assigned`/`running`/`paused` 任务；其余 `queued`。

### 实时修改

```http
PATCH /api/v1/admin/tasks/{taskId}
Authorization: Bearer <admin-token>
```

```json
{
  "revision": 3,
  "name": "可选的新名称",
  "appendSteps": [{ "id": "s5", "kind": "wait", "durationMs": 1000 }]
}
```

- 必须带当前 `revision`；不匹配返回 `409 TASK_REVISION_CONFLICT`。
- `queued` / `assigned` / `paused` 可以替换整个 `steps`。
- `running` 时，`0..currentStepIndex`（含当前步）必须保持完全一致；改动已开始的步骤返回 `409 TASK_STEP_LOCKED`。需要改前缀时先 `POST /pause`。
- 修改成功后 `revision + 1`，服务端向 agent 推送 `task.updated`；agent 在下一步开始前应用新的待执行步骤。
- 暂停、恢复、取消分别使用 `POST /tasks/{id}/pause|resume|cancel`。

## 工作流

```http
PUT /api/v1/agent/flows/{sha256}
Authorization: Bearer <agent-token>
Content-Type: application/json
```

- body 是 flow 文档原始字节；`sha256` 必须匹配。
- 服务端按 v1/v2 schema 校验；允许带 `gap` 的录制草稿。
- 已存在同摘要时幂等返回已有记录。
- 库存按“当前客户端清单 ∪ 任务引用的文档”维护：客户端每次 sync 后、任务删除/批量清理后、服务重启时都会清理不再被引用的旧版本，避免录制/编辑修订无限堆积。

管理端：

- `GET /api/v1/admin/flows`：库列表。
- `GET /api/v1/admin/flows/{sha256}?download=1`：原始 JSON（附件）。
- `DELETE /api/v1/admin/flows/{sha256}`：删除工作流文档。
- `GET /api/v1/admin/clients/{id}/flows`：客户端本地清单及 `server` 是否已有文档。
- `POST /api/v1/admin/clients/{id}/flows/upload`：`{ sha256s }`，向在线客户端推送 `flow.upload`，只上传选中的工作流。

跨机器复用：管理员在客户端 A 详情里勾选需要的本地工作流同步到服务端 → 在任务里选择该 `flowSha256` → 下发给客户端 B；B 通过 `GET /api/v1/agent/flows/{sha256}` 获取后再执行。

## 发布 / 自动更新

1. `POST /api/v1/admin/releases` 创建元数据（版本、平台、架构、通道、文件名、字节数、SHA-256、说明、是否强制）。
2. `PUT /api/v1/admin/releases/{id}/artifact` 以原始字节上传，服务端边写边算摘要，长度/摘要不符拒绝。
3. 客户端可随时：

```http
GET /api/v1/agent/update?version=0.1.0&platform=macos&arch=arm64&channel=stable
```

```json
{
  "available": true,
  "currentVersion": "0.1.0",
  "latest": {
    "id": "rel_...",
    "version": "0.2.0",
    "platform": "macos",
    "arch": "arm64",
    "channel": "stable",
    "filename": "cuekeeper-0.2.0-macos-arm64.tar.gz",
    "bytes": 12345678,
    "sha256": "<sha256>",
    "mandatory": false,
    "url": "/api/v1/releases/rel_.../artifact",
    "publishedAt": "..."
  }
}
```

4. 下载 `url`（同一 agent token 即可）。客户端负责校验 SHA-256、解包、替换和重启；服务端不执行安装。

## 管理 API 摘要

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/admin/overview` | 汇总计数 |
| GET | `/api/v1/admin/clients` | 客户端列表（不含 token 摘要） |
| GET | `/api/v1/admin/clients/{id}` | 客户端 + 任务 + 本地工作流 |
| PATCH | `/api/v1/admin/clients/{id}` | 设置别名（`alias`，留空清除）、enrollment 名称、标签、禁用 |
| GET | `/api/v1/admin/tasks?clientId=&state=&limit=` | 任务列表 |
| POST | `/api/v1/admin/tasks` | 下发任务；首选 `{ name, clientIds, flowSha256, inputs? }`，也接受显式 `steps` |
| GET | `/api/v1/admin/tasks/{id}` | 任务 + 客户端 |
| PATCH | `/api/v1/admin/tasks/{id}` | 实时修改（见上） |
| DELETE | `/api/v1/admin/tasks/{id}` | 删除一个已结束任务（连同事件和结果文件） |
| DELETE | `/api/v1/admin/clients/{id}/tasks?finished=1` | 清理该客户端所有已结束任务 |
| POST | `/api/v1/admin/tasks/{id}/cancel` | `{ reason? }` |
| POST | `/api/v1/admin/tasks/{id}/pause` | 暂停 |
| POST | `/api/v1/admin/tasks/{id}/resume` | 恢复 |
| GET | `/api/v1/admin/tasks/{id}/events?after=&limit=` | 事件明细 |
| GET | `/api/v1/admin/tasks/{id}/report` | 下载结果包（JSON 或 ZIP） |
| GET | `/api/v1/admin/tasks/{id}/viewer` | 只读结果页 |
| GET | `/api/v1/admin/tasks/{id}/log` | 下载执行日志 |
| GET | `/api/v1/admin/stream` | 管理台 SSE：客户端/任务/工作流/发布事件 |
| GET/POST | `/api/v1/admin/flows` | 工作流列表 |
| GET/DELETE | `/api/v1/admin/flows/{sha256}` | 下载/删除 |
| GET/POST | `/api/v1/admin/releases` | 发布列表 / 创建元数据 |
| PUT | `/api/v1/admin/releases/{id}/artifact` | 上传发布包 |
| DELETE | `/api/v1/admin/releases/{id}` | 删除发布包 |

管理台 SSE 事件类型：`client.updated`、`client.online`、`client.offline`、`client.flows`、`task.created`、`task.updated`、`task.event`、`task.finished`、`task.deleted`、`flow.updated`、`release.updated`。`task.event` 的载荷含完整 `task` 和原始 agent `event`，便于表格增量更新。
