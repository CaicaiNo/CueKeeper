# 服务端部署与运维

## 部署形态

首版是单进程 Node 服务，配套一个静态管理台：

```text
server/dist/server/src/cli.js   # 服务端入口
server/dist/shared/src/*.js     # 共享协议/校验
server/web/                     # 管理台静态文件
<data>/                         # 元数据、报告、工作流、事件、发布包
```

服务端与客户端运行时解耦：服务端只需要 Node 22+，不需要 macOS、辅助功能或桌面驱动。推荐把服务端放在一台常开的 macOS/Linux 机器上，客户端通过内网或 VPN 连出。

## 最小启动

```sh
# token 摘要
printf '%s' "$ADMIN_TOKEN" | node server/dist/server/src/cli.js hash-token
printf '%s' "$ENROLL_TOKEN" | node server/dist/server/src/cli.js hash-token

# 配置
cat > server.json <<EOF
{
  "version": 2,
  "host": "0.0.0.0",
  "port": 8787,
  "projects": [{ "id": "default", "name": "Default" }],
  "tokens": [
    { "id": "admin", "tokenSha256": "<admin sha256>", "scopes": ["admin", "runs:read", "runs:write"] }
  ],
  "enrollment": [
    { "id": "default", "tokenSha256": "<enroll sha256>" }
  ],
  "settings": { "allowShell": true, "requireLocalShellApproval": true }
}
EOF

node server/dist/server/src/cli.js serve --config server.json --data server-data
```

监听 `0.0.0.0` 时前面必须有 TLS 反向代理；直接暴露明文 admin token 不可接受。

## 反向代理

Nginx 示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;          # SSE 必须关闭缓冲
    proxy_read_timeout 3600s;
    client_max_body_size 1100m;   # 发布包 + 报告 ZIP
}
```

Caddy 默认支持 SSE，只需：

```caddyfile
cuekeeper.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

如果代理修改了 Host，需要把代理后的主机名写进配置的 `host`，或者把服务端放在 `--host 127.0.0.1` 并只允许代理访问。服务端只接受配置中的 Host，防止 DNS rebinding。

## 进程管理与自动启动

`cuekeeper-server install-service` 会写入登录/开机自启项并立即启动：

```sh
# macOS -> ~/Library/LaunchAgents/com.cuekeeper.server.plist
# Linux  -> ~/.config/systemd/user/cuekeeper-server.service
cuekeeper-server install-service --config ~/.cuekeeper/server/config.json --data ~/.cuekeeper/server/data

# 指定 node 路径（Homebrew 升级会删除旧 Cellar 路径，建议用稳定入口）
cuekeeper-server install-service --config ... --data ... --node /opt/homebrew/bin/node

cuekeeper-server service-status      # running / stopped，退出码始终为 0
cuekeeper-server uninstall-service   # 停止并删除自启项
```

- launchd：`RunAtLoad` + `KeepAlive`（仅异常退出时重启，限流 10 秒）；日志写到 `<data>/logs/server.log` 和 `server.err.log`。
- systemd user unit：`Restart=on-failure`。需要用户未登录也启动时，额外执行 `loginctl enable-linger <user>`。
- `--host` / `--port` 会写入启动参数；`--label` 可改服务名（默认 `com.cuekeeper.server` / `cuekeeper-server.service`）。
- 重新执行 `install-service` 会先卸载旧定义再写入并启动，可安全用于升级。

用普通用户运行；不要用 root。服务端本身不执行 shell 步骤，Shell 在客户端执行。

## 备份与恢复

- 停服务后复制整个数据目录；`meta/state.json`、`objects/`、`views/`、`flows/`、`releases/`、`events/`、`results/` 必须一起备份。
- 配置单独备份（只含 token 摘要）。
- 恢复：把目录放回同一路径，启动服务。`state.json` 损坏时服务拒绝启动，需换回最近备份，不会自动清空。
- 事件日志是明细流；`state.json` 中的任务投影是恢复进度所需的最小状态。丢失事件日志不影响任务状态，但会丢失历史明细。

## 升级服务端

1. 备份数据目录。
2. 停止服务。
3. 更新 `server/dist` 和 `server/web`。
4. 启动服务；`state.json` 版本迁移是向前兼容的（当前为 2，可读取版本 1）。
5. 检查 `/api/v1/admin/overview` 和 `/admin/`。

服务端不自动更新自己；客户端自动更新由发布包 + 客户端 updater 负责。

## 发布客户端

1. 打包客户端（客户端目录的发布脚本）。
2. 在管理台「发布」页填写版本/平台/架构/通道，选择文件上传；服务端计算并校验 SHA-256。
3. 客户端下次 `sync` 或更新检查会收到 `update.available`。
4. 强制更新时把 `mandatory` 设为 true；客户端应据此阻止继续执行或提示。

发布包必须保留稳定安装路径，否则 macOS 辅助功能授权可能失效。

## 监控与故障排查

- `GET /api/v1/admin/overview`：客户端在线数、任务运行数、失败数。
- 管理台 SSE 状态变成「未连接」：检查 token、反向代理 `proxy_buffering off`、网络。
- 客户端显示离线但进程在：检查 `/api/v1/agent/stream` 是否被代理缓冲/超时；客户端应重连。
- 任务停在 `assigned`：确认客户端收到 `task.assigned`；断线重连后 `hello` 会带回未终结任务。
- 任务停在 `running`：查看 `/api/v1/admin/tasks/{id}/events` 最后一条；可能是客户端崩溃，重新连接后 agent 按 `stepStates` 恢复。
- `409 TASK_REVISION_CONFLICT`：管理台拿旧 revision 修改；刷新任务后重试。
- `409 TASK_STEP_LOCKED`：运行中不能改已开始的步骤；先暂停。
- 发布包上传 409：`bytes`/`sha256` 与实际文件不符；重新计算。
- 工作流上传 409 `FLOW_DIGEST_MISMATCH`：agent 上报的摘要和上传字节不一致；检查是否重新序列化了 JSON。

## 容量

- 单节点文件系统，适合数十到数百台客户端、每日数千个任务。
- 每个任务事件日志最多 20,000 条；状态快照随任务数增长，定期归档旧任务需要额外脚本（当前未内置）。
- 报告产物按项目 `artifactTtlDays` 清理；工作流、发布包和任务记录当前不自动清理。
