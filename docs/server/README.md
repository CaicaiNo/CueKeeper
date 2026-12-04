# CueKeeper 服务端

服务端把 CueKeeper 从「本机录制/回放工具」扩展为「多客户端测试调度中心」。它负责：

1. 客户端注册、在线状态和版本上报；
2. 客户端自动更新所需的发布清单与安装包下载；
3. 向一个或多个客户端下发任务，实时接收步骤级进度和结果；
4. 下发 Shell 步骤，由客户端在本机执行并把退出码、输出回传；
5. 保存客户端上报的本地工作流，支持下载、重新下发给其他机器；
6. 保留原有报告上传接口（`/api/v1/projects/...`）。

代码位于 `server/`，共享协议位于 `shared/src/protocol.ts`。客户端实现位于 `client/`，由客户端会话维护。

## 运行

```sh
# 1. 生成 token 摘要（token 只从 stdin 读取，不进入 shell 历史）
printf '%s' "$CUEKEEPER_ADMIN_TOKEN" | node server/dist/server/src/cli.js hash-token

# 2. 编译
npx tsc -p tsconfig.server.json

# 3. 启动
node server/dist/server/src/cli.js serve --config server.json --data server-data
```

默认监听 `127.0.0.1:8787`。打开 `http://127.0.0.1:8787/admin/` 输入 admin token 即可进入管理台。

需要常驻时用 `install-service` 注册登录自启（launchd / systemd user unit），详见[部署与运维](operations.md#进程管理与自动启动)：

```sh
node server/dist/server/src/cli.js install-service --config server.json --data server-data
node server/dist/server/src/cli.js service-status
```

`--json` 时启动后输出一行：

```json
{"ok":true,"data":{"url":"http://127.0.0.1:8787","admin":"http://127.0.0.1:8787/admin/","data":"server-data"}}
```

## 配置

```json
{
  "version": 2,
  "host": "127.0.0.1",
  "port": 8787,
  "projects": [
    { "id": "textedit", "name": "TextEdit", "artifactTtlDays": 30 }
  ],
  "tokens": [
    {
      "id": "admin",
      "tokenSha256": "<sha256>",
      "scopes": ["admin", "runs:read", "runs:write"]
    }
  ],
  "enrollment": [
    { "id": "laptop", "tokenSha256": "<sha256>" }
  ],
  "agents": [
    {
      "id": "mac-mini-01",
      "name": "Mac mini 01",
      "tokenSha256": "<sha256>",
      "labels": ["lab"]
    }
  ],
  "settings": {
    "allowShell": true,
    "requireLocalShellApproval": true,
    "heartbeatIntervalMs": 15000,
    "updateCheckIntervalMs": 300000,
    "releaseChannel": "stable"
  }
}
```

- `tokens[]` 是管理员/报告上传 token。`admin` 允许管理客户端、任务、工作流和发布包。
- `enrollment[]` 是首次接入的一次性/部署级 token。客户端用 `POST /api/v1/agent/enroll` 换取自己的 agent token；服务端只保存摘要，明文 token 只在响应中出现一次。
- `agents[]` 是预置客户端。适合固定机器；也可以留空，完全用 enrollment 流程。
- `settings.requireLocalShellApproval` 只作为策略下发给客户端；真正的本地确认由客户端执行。
- 版本 1（旧报告上传配置）仍可读取，内存中升级为版本 2，新增字段取空数组/默认值。

## 功能对应

| 需求 | 服务端实现 |
| --- | --- |
| 客户端更新、下载客户端 | `releases` 领域 + `/api/v1/agent/update` + `/api/v1/releases/{id}/artifact`；管理台上传发布包并校验 SHA-256 |
| 连接状态、实时任务下发、结果同步 | `/api/v1/agent/stream`（SSE）+ `/api/v1/agent/events`（批量回传）；`connected`/`lastSeenAt` 驱动在线状态 |
| 多客户端任务、实时进度、每步结果 | 任务即一条工作流文件；`stepStates` + 每任务 NDJSON 事件日志；`/api/v1/agent/tasks/{id}/report` 回收完整 JSON/ZIP 报告 |
| 录制内容 + Shell 命令 | 工作流内部可包含 Shell 步骤，客户端执行；服务端也支持显式 `flow`/`shell`/`wait`/`note` 高级步骤 |
| 客户端列表、当前任务、实时修改、工作流下载复用 | `/api/v1/admin/clients`、`/api/v1/admin/tasks/{id}`、`PATCH /tasks/{id}`、`/api/v1/admin/flows` |

## 实时模型

- 客户端主动连出，服务端不需要访问客户端端口，适合 NAT/内网。
- SSE 只负责服务端 → 客户端/管理台；客户端和管理台用普通 POST/PATCH 回传。
- 没有事件重放缓冲：重连后先取快照（`hello` 或 `GET` 列表），避免内存随断线时间增长。
- 每个任务有服务端事件序号 `eventSeq` 和客户端事件序号 `lastAgentSeq`；客户端重发同一 `seq` 会被忽略。
- 进度投影写在 `meta/state.json`，明细追加在 `events/<taskId>.ndjson`，最多保留 20,000 条。

## 数据目录

```text
<data>/
  meta/state.json              # 运行、上传、客户端、任务、工作流、发布包元数据
  objects/<project>/<sha>.zip  # 报告上传的原始 ZIP
  views/<runId>.html           # 预渲染查看器
  staging/<uploadId>/          # 分块上传暂存
  flows/<sha256>.json          # 客户端上报的工作流文档（按内容寻址）
  releases/<releaseId>/<file>  # 发布包
  events/<taskId>.ndjson       # 任务事件明细
  results/<taskId>/report.*    # 任务结果报告（JSON 或 ZIP）
  results/<taskId>/viewer.html # ZIP 结果包里的只读查看器
```

`meta/state.json` 使用临时文件 + `fsync` + `rename` 原子替换。一个数据目录只能由一个服务进程使用；备份时停止服务后复制整个目录。

## 安全边界

- 所有管理/代理接口都需要 Bearer token；agent token 只能访问自己的任务和自己的工作流。
- Host 头只接受配置的监听主机（回环地址允许 `127.0.0.1`、`localhost`、`::1`）。
- 管理台静态文件不需要 token，但所有数据接口都需要；token 只保存在浏览器 `sessionStorage`。
- 管理台 CSP 禁止外部脚本、内联脚本、表单提交和 iframe。
- 服务端不执行任务；Shell 只在客户端本机执行，服务端只保存步骤定义和回传结果。
- 发布包上传强制 `Content-Length` 和 SHA-256 校验，按流写入磁盘，不把 1 GiB 文件读进内存。
- 工作流按原始字节 SHA-256 内容寻址；上传摘要不符返回 `409 FLOW_DIGEST_MISMATCH`。

## 当前限制

- 单节点、文件系统存储；没有集群锁、S3 或数据库。
- 一个客户端同一时间只执行一个活动任务，其余排队；断线重连后按快照恢复。
- `PATCH` 任务时，运行中已开始的前缀步骤不可替换（返回 `TASK_STEP_LOCKED`）；可以追加步骤，或先暂停再改。
- 管理台没有账号体系，只有一个 admin token；需要多用户时应在反向代理层接入 SSO。
- 发布包只提供清单和下载，不在服务端执行替换/签名；自动安装由客户端 updater 完成。

## 测试

```sh
npx tsc -p tsconfig.server.json
cd server && node --test test/*.test.mjs
```

覆盖：配置校验、enrollment、同步、工作流上传/下载、发布包、SSE 任务下发、步骤事件、跨客户端拒绝、任务编辑/暂停/恢复/取消、token 隔离。

协议细节见 [agent-protocol.md](agent-protocol.md)，部署与运维见 [operations.md](operations.md)。
