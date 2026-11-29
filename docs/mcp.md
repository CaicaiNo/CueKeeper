# MCP 接入

CueKeeper 通过本机 MCP 让外部 AI 客户端读取录制、检查当前窗口、从零创建工作流并校验。它**不**通过 MCP 提供原始鼠标/键盘输入，也不在 MCP 里启动实时回放。

## 架构

```
外部 MCP 客户端
      │ stdio JSON-RPC
      ▼
cuekeeper mcp  （桥接进程，只转发工具调用）
      │ HTTP + 每次启动生成的 token
      ▼
CueKeeper.app 内置工作台
      │ agent-desktop 只读查询
      ▼
当前桌面
```

- 真正的窗口读取由 `CueKeeper.app` 启动的 Node 工作台执行，因此辅助功能/输入监控权限仍归属 `CueKeeper.app`。
- 桥接进程不读桌面，只把 MCP 工具调用转发给 App；外部客户端无需单独授予屏幕/辅助功能权限。
- 工具调用只能创建工作流和做只读发现，不能点击、输入或运行。真实回放仍由工作台或 CLI 发起，并由用户确认。
- 每次 App 启动生成新的 token，写在 `~/.cuekeeper/mcp.json`（`0600`）。桥接进程读取该文件，不接受远程连接。

## 启用

打包的 App 由 Tauri 以 `CUEKEEPER_APP_PATH` 启动工作台，因此自动启用 MCP。源码运行时显式开启：

```sh
bin/cuekeeper workbench --mcp
```

`cuekeeper mcp` 是供外部客户端启动的桥接命令。App 未运行时它会尝试 `open -b com.cuekeeper.app` 并等待 `mcp.json`。

## 客户端配置

Claude Desktop、Cursor 等支持 stdio MCP 的客户端，把命令指向安装包里的启动器：

```json
{
  "mcpServers": {
    "cuekeeper": {
      "command": "/Users/<you>/Applications/CueKeeper.app/Contents/Resources/cuekeeper/bin/cuekeeper",
      "args": ["mcp"]
    }
  }
}
```

工具会以 `cuekeeper_` 前缀出现。

## 工具

| 工具 | 用途 |
| --- | --- |
| `cuekeeper_guide` | 先读这个：flow v2 结构、scope/locator 规则和示例 |
| `cuekeeper_list_apps` | 已安装 App 的 bundle id、名称、路径 |
| `cuekeeper_list_windows` | 当前可见窗口、标题、window id、焦点、所属 bundle id |
| `cuekeeper_inspect_window` | 只读读取一扇窗口的 AX 树，返回可直接写入 flow 的 locator 候选；输入框同时返回当前 value |
| `cuekeeper_list_flows` | 列出 `~/.cuekeeper` 下的录制和生成工作流 |
| `cuekeeper_get_flow` | 读取一条 flow，用于克隆/改参数 |
| `cuekeeper_create_flow` | 校验完整 flow 并写入新的运行目录 `~/.cuekeeper/generated/<name>/flow.json` |
| `cuekeeper_validate_flow` | schema + 语义校验，不写文件、不读桌面 |
| `cuekeeper_dry_run_flow` | 只做计划，报告坐标点击、屏幕 hover、窗口回退风险 |

`create_flow` 每次创建新目录，不覆盖已有文件。工作台可以直接导入该目录（里面有 `flow.json`）。返回值包含 `path`、`directory`、`id`、`hash` 和风险计数。

## 从零创建工作流

推荐顺序：

1. `cuekeeper_guide`
2. `cuekeeper_list_apps`：确定 bundle id。
3. `cuekeeper_list_windows`：确定窗口的精确标题和 `windowKey` 分组。
4. `cuekeeper_inspect_window`：拿到 `locator` 候选。
5. `cuekeeper_create_flow`：提交完整 flow。
6. `cuekeeper_validate_flow`、`cuekeeper_dry_run_flow`：检查结果。
7. 把 `directory` 导入工作台，检查目标并人工确认后运行。

录制后的“举一反三”：

- 用 `cuekeeper_get_flow` 读取原 flow。
- 只改 `id`、`name`、输入参数或明确的目标；不要改原始录制。
- 用 `cuekeeper_inspect_window` 重新证明新目标的 locator。
- 每条变体都调用 `cuekeeper_create_flow`，得到独立目录。

## 安全边界

- 只监听 `127.0.0.1`，token 每次启动轮换，配置文件 `0600`。
- 不提供 `click`、`type`、`key`、`shell`、任意文件写入或任意 URL 工具。
- 读取 flow 限制在 `~/.cuekeeper/recordings`、`generated`、`applied`；不允许读取 `.values.json`。
- 单条 flow 最大 2 MiB；工具参数和结果由现有 schema 约束。
- 实时回放不通过 MCP 暴露，避免模型在用户未确认时操作真实桌面。
- 新增 MCP 工具时必须先经过 allowlist 和只读/授权评审；不要让工具名直接映射到 HTTP 路径。

## 后续

实时回放可以作为下一阶段工具加入，但需要独立的运行队列、进度事件和人工确认 token。当前阶段的目标是让 AI 能安全地“读取现场 + 创建/校验多条 flow”，运行仍由人确认。
