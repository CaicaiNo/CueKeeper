<div align="center">

# CueKeeper

**录制整个桌面的操作，编辑成可回放的测试，跑完给一份可导出的报告。**

不用写选择器，不用预先指定 App。点开始录制，正常操作 Finder、Chrome、企业微信，停止后就是一个可编辑、可断言、可回放的流程。

[![CI](https://github.com/CaicaiNo/CueKeeper/actions/workflows/ci.yml/badge.svg)](https://github.com/CaicaiNo/CueKeeper/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/CaicaiNo/CueKeeper?style=flat)](LICENSE)

[快速开始](#快速开始第一次接入) · [工作台](#本地工作台) · [MCP](docs/mcp.md) · [支持矩阵](docs/support-matrix.md) · [架构](docs/architecture.md)

</div>

<p align="center">
  <img src="docs/assets/workbench.png" alt="CueKeeper 工作台：录制会话、动作时间线、目标详情和运行报告" width="100%">
</p>

---

## 为什么用它

- **记录目标，不记坐标**：按可访问性树定位控件，窗口移动、改名都不影响回放；坐标只在无法命名时兜底，并明确标记。
- **跨 App**：Finder、浏览器、Electron 应用可以在一条流程里连续操作，切换 App 自动记录激活步骤。
- **可编辑**：改目标、调顺序、删步骤、插等待和断言；原始录制永远不改，保存时写工作流副本。
- **可复用**：把工作流里会变的值（地址、文件名、窗口标题）标成变量存成模板，填值后生成一条新工作流。
- **可回放**：dry-run 先校验，实时回放逐步高亮结果，失败停在具体步骤并给出错误码。
- **可交付**：报告是离线 JSON 或 ZIP，能直接发给别人排查。

## 快速开始（第一次接入）

源码运行，一条命令：

```sh
git clone git@github.com:CaicaiNo/CueKeeper.git
cd CueKeeper
npm run quickstart
```

`npm run quickstart` 会自动完成：

1. 安装依赖并构建（`npm install` / `npm run build`）；
2. 编译录制器（`npm run build:recorder`）；
3. 运行 `doctor` 检查环境；
4. 启动工作台并打开浏览器 `http://127.0.0.1:17899`。

首次打开工作台会自动显示 4 步使用引导（授权录制器 → 录制 → 检查流程 → 回放报告）；之后可从顶部「使用引导」重新打开。引导里的“重新检查环境”会实时读取录制器、辅助功能和内置 Swift 桌面驱动状态。

`doctor` 会检查这些项，缺任何一项都会给出系统设置入口：

- 辅助功能权限（读取窗口、点击、聚焦和粘贴需要）；
- 内置 Swift 桌面驱动（随 `cuekeeper-capture --driver` 打包，无需另外安装）。

CueKeeper 不采集键盘内容，只用两个全局热键：**Esc** 停止录制/回放，录制中 **⌃⌥P** 暂停/继续（回放只注册 Esc；其他按键不记录，也不经过 helper），因此**不需要输入监控权限**。授权后重新执行 `npm run quickstart` 即可。

### 第一次录制与回放

1. 工作台点「**开始录制**」，倒计时 3 秒后开始；
2. 正常操作要录制的 App（跨 App、系统弹框都可以）；点「**停止录制**」结束；
3. 时间线里可以改目标、调顺序、删步骤、插等待/断言；
4. 先点「**dry-run**」确认定位器，再点「**实时回放**」；
5. 回放结束弹出只读报告，可导出 JSON 排查。

录制文件默认在 `~/.cuekeeper/recordings/`；工作流副本（编辑后保存）在同一目录，文件名 `flow.edited-<时间>.json`。

### 用发布包（没有 Node/npm）

```sh
cuekeeper workbench
```

终端会打印 `http://127.0.0.1:17899`，手动打开即可。

## 安装

### 从发布包安装（推荐，无需 Node 和 npm）

发布产物是自包含目录包 `cuekeeper-<version>-macos-<arch>.tar.gz`，内含 CLI、工作台静态资源、预编译录制器和 Node 运行时。平台为 macOS，架构与产物名一致。

```sh
# 1. 校验下载产物（.sha256 文件与包同目录）
shasum -a 256 -c cuekeeper-<version>-macos-<arch>.tar.gz.sha256

# 2. 解到用户目录，不要用 sudo
mkdir -p ~/Applications
tar -xzf cuekeeper-<version>-macos-<arch>.tar.gz -C ~/Applications
export PATH="$HOME/Applications/cuekeeper-<version>-macos-<arch>/bin:$PATH"

# 3. 自检：Node 运行时、文件完整性、统一录制/驱动 helper 与权限
cuekeeper doctor
```

`doctor` 全部 `[ok ]` 后即可录制。它只读取状态：不弹授权框、不打开应用、不占用桌面。桌面驱动已经编进 `cuekeeper-capture`，不需要额外安装桌面代理。缺辅助功能权限时，终端会打印系统设置直达入口与逐步说明，手动授权后重新运行 `cuekeeper doctor`；`record` 启动前也会做同样的自检，缺权限时以退出码 `2` 结束并给出同一份说明。

首次打开未签名产物时 macOS 会拦截。发布包没有 Developer ID 签名，也没有公证：右击产物 → 打开，或在「系统设置 → 隐私与安全性」中选择「仍要打开」；也可以在终端移除隔离属性后重试：

```sh
xattr -dr com.apple.quarantine ~/Applications/cuekeeper-<version>-macos-<arch>
```

升级：下载新版本，解到同一路径覆盖安装。保持路径不变，macOS 才会沿用录制器的权限授权。卸载：删除该目录即可；行为库留在 `~/.cuekeeper`，需要时手动删除。没有自动更新服务。

产物结构、打包命令、校验和、版本命名与签名边界见 [打包与分发](docs/packaging.md)。

### macOS App（CueKeeper.app）

在源码目录构建原生 App 外壳。它不改变现有工作台和引擎，只是把 Node 运行时、`dist`、`workbench` 和录制器装进一个可双击的 App：

```sh
npm run app:package
open release/CueKeeper.app
```

产物是 `release/CueKeeper.app` 和 `release/CueKeeper-<version>-macos-<arch>.zip`。首次启动只请求辅助功能，授权对象是 **CueKeeper**；录制器作为子进程继承授权。构建需要 Rust 工具链，选项和签名边界见 [打包与分发](docs/packaging.md#macos-app-外壳)。

### 从源码运行（开发者）

需要 macOS、Node.js 22+（自带 npm 10+）。GitHub Actions 在 `macos-latest` 上执行相同的安装、构建、测试和录制器编译，工作流见 `.github/workflows/ci.yml`。

```sh
git clone git@github.com:CaicaiNo/CueKeeper.git
cd CueKeeper
npm ci
npm run build
npm test
```

录制（首次使用先运行 `node dist/cli.js doctor` 检查环境；只需要 macOS 辅助功能权限，步骤见 [TextEdit 验收](docs/textedit.md)）：

```sh
npm run build:recorder
node dist/cli.js record
```

不带 `--app`、`--window`、`--out` 时是「一键开始」：先倒计时 3 秒（`--countdown` 可调，`0` 表示不等待），提示切到要录制的 App 窗口；倒计时结束读取当前前台窗口，用窗口属主应用的 bundle ID 和精确窗口标题作为流程目标。录制结束（点击 HUD 的停止按钮提前结束，或 `--seconds` 超时）后，流程写到 `~/.cuekeeper/recordings/recording-<UTC 时间戳>.flow.json`，终端打印绝对路径和查看命令：

```sh
cuekeeper workbench ~/.cuekeeper/recordings
```

工作台会打开该目录里最新的 `recording-*.flow.json`。显式参数仍然可用，作为脚本或固定目标的进阶用法：

```sh
mkdir -p out/demo
node dist/cli.js record --app com.apple.TextEdit --window "无标题" --out out/demo/recorded.flow.json --seconds 30
# 只给 --app 时录该 App 的前台窗口；指定安装副本时加 --app-path "/Applications/TextEdit.app"
```

录制与实时回放共用屏幕边缘的状态光晕：录制为红色，回放为蓝色，从屏幕四边向内渐隐，静态不闪烁。回放浮层带有可点击的结束按钮，也可以按 **Esc** 结束。批量运行只显示一个浮层，从批次开始持续到结束，计时覆盖整批；点击浮层的结束按钮或按 Esc 停止整批。批次里的单条回放仍带 `--no-indicator`，避免每换一条就闪一次。

`--seconds` 默认 25（范围 1–90）。倒计时结束时没有前台窗口报 `WINDOW_NOT_FOUND`，无法确认窗口所属应用的 bundle ID 报 `APP_NOT_FOUND`。当前仍是单窗口录制：切到其他 App 后，那些窗口的输入会被跳过；跨 App 全局录制见 HAOC-108。

回放与报告。下面的离线命令使用仓库自带样本，不需要桌面权限，可直接验证安装：

```sh
mkdir -p out/demo
cp examples/textedit.flow.json out/demo/flow.json
node dist/cli.js run examples/textedit.flow.json --dry-run \
  --snapshot examples/textedit.snapshot.json --report out/demo/report.json --json
node dist/cli.js report pack out/demo/report.json \
  --flow examples/textedit.flow.json --out out/demo/report.zip --json
unzip -t out/demo/report.zip
```

录制流程的实时回放先干跑确认定位器，再加 `--headed` 执行物理点击：

```sh
node dist/cli.js run out/demo/recorded.flow.json --dry-run --json
node dist/cli.js run out/demo/recorded.flow.json --headed --report out/demo/recorded-report.json --json
```

固定应用路径的流程还需要 `npm run build:recorder` 生成的原生身份查询程序 `dist/cuekeeper-identity`。它只读取进程、进程启动标识和窗口归属，不安装事件监听，也不申请辅助功能权限。

工作台读取 `flow.json`、`recorded.flow.json`、`report.json` 等同目录文件（终端会打印本机地址，手动打开，`Ctrl+C` 关闭）：

```sh
node dist/cli.js workbench out/demo
```

可选：`npm link` 后可直接用 `cuekeeper` 代替 `node dist/cli.js`，不需要其他全局依赖。发布包用 `npm run package` 生成，详细参数见 [打包与分发](docs/packaging.md)。

## 构建与离线验证

需要 Node.js 22+（自带 npm 10+）。以下命令使用仓库自带的 TextEdit 树样本检查定位器和报告。

```sh
npm ci
npm run build
npm test
node dist/cli.js flow validate examples/textedit.flow.json --json

mkdir -p out
node dist/cli.js run examples/textedit.flow.json --dry-run \
  --snapshot examples/textedit.snapshot.json --report out/textedit-dry.json --json
node dist/cli.js report pack out/textedit-dry.json \
  --flow examples/textedit.flow.json --out out/textedit-dry.zip --json
unzip -t out/textedit-dry.zip
```

解压 ZIP 后打开 `index.html` 可查看运行摘要、动作时间线和每一步的详情。查看器完全离线，失败步骤会自动展开，断流态可预览，选中的步骤会在下次打开时恢复。截图、日志和 AX 快照可按步骤放进 `assets/` 一并打包，格式见 [离线报告包](docs/report.md)。归档中的 `flow.json` 包含录制的文本。M1 将报告保存在本地。输出目录需事先存在，每次写入使用新文件名。

## 本地工作台

在终端运行以下命令，然后手动打开打印的本机地址。用 `Ctrl+C` 关闭工作台。

```sh
npm run build
node dist/cli.js workbench /path/to/run-directory
```

也可以省略目录，进入工作台后用「导入运行目录」选择，或直接把 `.flow.json` 文件/运行目录从 Finder 拖入窗口。目录必须有 `flow.json` 或 `recorded.flow.json`；只有 `record` 默认生成的 `recording-*.flow.json` 时，工作台打开其中最新的一份。App 版工作台会记住上次打开的流程文件或运行目录，刷新页面或重启 App 后自动恢复；从未打开过会话时，默认打开 `~/.cuekeeper/recordings` 里最新的一份录制。源码版 `workbench` 不带目录时仍从空工作台开始。可同时放入以下文件。

| 文件 | 工作台用途 |
| --- | --- |
| `report.json` | 校验与 flow 配对，显示回放或离线运行时间 |
| `actions.json` | 提供录制时间、应用、窗口和缩略图索引 |
| `lifecycle.json` | 提供下载、安装、卸载事件，用于提出待确认的 `wait` 候选；`record --global` 会在有事件时自动写 |
| `snapshot.json` | 提供同一目标窗口的 2.6 兼容快照，支持重新拾取和离线运行 |

`actions.json` 使用 `{"version":1,"flowId":"…","durationMs":1800,"actions":[{"id":"step-1","atMs":240,"durationMs":35,"thumbnail":"images/step-1.png"}]}`。动作 ID 使用流程的展开 ID。可选的 `app` 和 `window` 默认取自 flow。旧录制缺少时间或图片时，工作台会显示现有的数据。v1 测试项仍绑定一个目标窗口，其他应用或窗口的动作可筛选和复盘。

v2 录制把每一步的时间写进 flow 自己的可选字段 `atMs`（相对第一步的毫秒数），因此目录里只有 flow 时，时间线的时间列与「距上一步」也按录制时间显示；没有 `atMs` 的旧 flow 照常打开，时间列与摘要显示「未记录时间」。回放报告里的 `atMs` 是执行时间，不是录制时间，两者不会混用。

录制暂停不产生步骤，也不占步骤时间：`atMs` 是**活跃时间**，暂停期间的时长被扣除，所以暂停前后两步的间隔、时间线与摘要的时长都是净时长。flow 顶层另写两个可选字段还原墙钟：`startedAt`（第一个保留步骤的墙钟时间）与 `pausedMs`（整段录制暂停了多久，未暂停时省略）。摘要显示净时长，`pausedMs > 0` 时附「含暂停 X」。旧 flow 没有这两个字段照常打开。

v2 会话可从 `lifecycle.json` 的下载、安装、卸载事件提出候选等待，在「前置条件」区逐个确认后写入 `flow.with-waits.json`，并保留原 `flow.json`。事件没有位置或时间证据时不提候选，空闲段不会被当作等待条件。`record --global` 默认在录制期间只读观察 `~/Downloads` 与 `~/Applications`、`/Applications`，把下载完成、安装、卸载写成 `lifecycle.json`（`--no-lifecycle` 关闭；目录可用 `CUEKEEPER_LIFECYCLE_DOWNLOAD_DIRS`、`CUEKEEPER_LIFECYCLE_APP_DIRS` 指定），每条事件带 `afterStepId`，因此无需手写。下载完成会提出等待文件本身（`file_stable`）的候选，不依赖下载界面元素。等待执行、安装/下载证据与错误码见 [条件等待](docs/waiting.md)。

行为库分两组。**内置行为**随产品发布，不写入 `~/.cuekeeper`：Finder 基础动作（重命名、拷贝、粘贴、剪切、删除、新建文件夹、全选、打开选中项、关闭窗口、前往文件夹）与通用快捷键（复制、粘贴、撤销、保存、全选），不可编辑或删除，在 v2 会话里「插入」后展开成时间线上的真实步骤；带参数的步骤只写参数名，值在运行测试项时填写。**我的行为**由时间线勾选动作后「合并为行为」产生，可把输入提取为 `string` 或 `secret` 参数，保存在 `~/.cuekeeper/behaviors`，可用 `--library <directory>` 切换。引用在草稿中保留行为标识，复制会为草稿生成独立定义。也可直接加入动作、添加断言或修改定位器，然后在草稿中调整顺序。

导入运行目录后，工作台按流程目标与每个动作的应用、窗口自动推断前置条件：首次出现的应用生成「应用已启动」（`app_running`），首次出现的窗口生成「窗口已就绪」（`window_ready`），状态均为待确认（`inferred`）。已有的条件不会重复推断，已删除的条件也不会再次出现。左侧「前置条件」区可确认、更换应用或窗口（更换后回到待确认）、删除和撤销。`record` 保存的流程同样带有这两条推断建议。

保存只写入已确认的条件；待确认、已失效和已删除的条件不会进入测试项。若手工构造的测试项仍带有未确认条件，回放会为每条条件记一条跳过结果，且不执行修复动作。

保存会在运行目录生成可由 CLI 读取的文件。普通测试项输出 `test-*.flow.json`。含 secret 的项输出版本化的 `test-*.test.json`，CLI `flow validate` 和 `run` 都接受。为 secret 参数填写 `CUEKEEPER_SECRET_*` 环境变量名，在实时回放前通过当前终端环境提供值。文件中只保存绑定和变量名。带 `--snapshot` 的离线解析无须注入文本。

```sh
node dist/cli.js flow validate /path/to/test.flow.json --json
node dist/cli.js run /path/to/test.flow.json --dry-run --snapshot /path/to/snapshot.json --json
```

工作台在本机监听。离线模式只读快照。实时回放需要 macOS、`--allow-live-replay` 启动选项和界面中的目标窗口确认。含坐标点击的测试项由 CLI 使用 `--headed` 回放。

### MCP（外部 AI 客户端）

打包的 App 会启用本机 MCP。Claude Desktop、Cursor 等客户端把命令指向 `CueKeeper.app/Contents/Resources/cuekeeper/bin/cuekeeper`，参数 `mcp`。AI 可以只读列出 App/窗口、读取窗口元素、从零创建和校验 workflow，但 MCP 不提供点击、输入或实时回放。配置、工具与安全边界见 [MCP 接入](docs/mcp.md)。

### 批量运行

工作台默认打开「批量运行」；要改步骤时切到「编辑流程」，也可以用 `#edit` 直接打开编辑视图。

顶部模式切到「批量运行」后，工作台把当前运行目录里保存的测试项排成队列：`test-*.flow.json`、`test-*.test.json` 与 v2 修订 `flow.edited-*.json`，按保存时间从新到旧。左栏是队列，可以逐条勾选；中间是每个工作流最近一轮的结果，右栏是选中那一轮的逐步结果，底部是批次日志。右键工作流可以改显示别名（只写队列旁注，不改 flow 本身）、复制为一份带新 flow id 的工作流文件，或确认后删除工作流文件；表格行末只保留复制和删除图标。

列表每行的「编辑」会打开该工作流的步骤编辑器（队列与已有结果保留），加完「插入提权」等步骤保存后回到列表即可按新版本运行。提权是工作流里的一个步骤，不是批次开关；密码存在登录钥匙串，不进流程文件。保存沿用工作台语义会生成新的测试项，队列里新旧两条都会出现，勾选新的一条运行。
队列严格串行：一条跑完才启动下一条，因为回放需要独占前台窗口。轮次、轮次间隔、失败后继续或停止、以及「跑到某个时刻」都在表头上方设置。每轮重新建立窗口绑定并复查前置条件，但应用状态在轮次之间延续；需要独立初始状态时把清场步骤写在 flow 开头。含 `manual_checkpoint` 的项需要人工确认，不能进入无人值守批次，队列里会置灰拒绝。

每一轮的 CLI 报告写在运行目录的 `batch-<时间>-<随机>/round-NN-MM/report.json`；同目录的 `batch.json` 是批次汇总，**每跑完一行就原子重写一次**，所以崩溃、休眠或手动停止都不会丢掉已完成的行。汇总包含逐行的失败类别、步骤 ID、错误码、断言期望/实际、逐轮报告路径、复现命令与环境版本，结构见 [批量运行报告](docs/batch-report.md)（`schemas/workbench-batch.schema.json`）。批次与单次运行互斥；「停止」向当前子进程发 `SIGINT`，已开始的一轮记为中断，未开始的行不再启动。批量固定以 `--json` 启动 CLI，而交互式 root 需要 `--interactive`，两者互斥：含 `privilege: "root"` + `privilegeMode: "prompt"` 的流程会在开始前以 `ROOT_PROMPT_ITEM` 拒绝，请改用 `keychain` 或预配置 `sudoers`。密码只能由操作者输入，Cuekeeper 不接收、不转存、不代输。

### Shell 步骤

`kind: "shell"` 的步骤在用户态串行执行命令，可与 UI 动作混排。默认形态 `argv` 把数组逐项交给 `spawn`，不经过 shell；`shell: true` 时必须用 `command`，固定通过 `/bin/sh -c` 启动非登录 shell。契约见 [Shell 步骤设计](docs/shell-steps.md)，命令与参数不写入报告。

```sh
node dist/cli.js run /path/to/shell.flow.json --allow-shell --json
node dist/cli.js run /path/to/shell.flow.json --dry-run --json
node dist/cli.js run /path/to/test.json --allow-shell --allow-sudo --capture-shell-output --report out/run.json
node dist/cli.js run /path/to/root.flow.json --allow-shell --allow-sudo --interactive --report out/run.json
node dist/cli.js sudo set                 # 一次性保存管理员密码到登录钥匙串
node dist/cli.js run /path/to/root.flow.json --allow-shell --allow-sudo --non-interactive
```

- 实时执行必须显式给 `--allow-shell`；`privilege: "sudo"` 的固定任务与 `privilege: "root"` 的 root 步骤另需 `--allow-sudo`，固定任务首版仍按禁用处理，真实提权留给 HAOC-76 真机验收。
- `privilege: "root"` + `privilegeMode: "prompt"`（默认）每次运行弹原生密码框，必须再加 `--interactive`；与 `--json` 互斥（`--dry-run` 预览除外）。`privilegeMode: "sudoers"` 走 `sudo -n` 无人值守白名单，未授权时明确阻塞。密码不落盘、不进报告，风险说明见 [Root 步骤与管理员授权](docs/shell-security.md)。
- `--non-interactive` 或 `privilegeMode: "keychain"` 从登录钥匙串读取 `cuekeeper sudo set` 保存的管理员密码，不弹框；缺凭据报 `SUDO_CREDENTIAL_MISSING` 并阻塞，不会回退弹框。`cuekeeper sudo status` 只查元数据，`cuekeeper sudo clear` 删除该项。
- `--dry-run` 只输出静态计划（步骤 ID、模式、权限），不解析秘密、不启动 shell 或 sudo；纯 Shell 流程无需 `--snapshot`。
- 输出文本默认不采集；`--capture-shell-output` 单次开启。存在秘密引用或提权步骤时只保留元数据。
- 含 Shell 定义的 flow 不能 `report pack`，仍可 `--report` 写 JSON 并在工作台查看。
- 工作台默认开启 Shell 与提权（启动时加 `--no-allow-shell` / `--no-allow-sudo` 可关闭），运行前展示展开计划并用一次性令牌确认；「停止」取消当前运行与剩余步骤。草稿区的「插入提权」预置 Root + 登录钥匙串：填一次管理员密码保存到本机钥匙串，后续运行（含批量）不再弹框。密码不进入 flow、报告或日志；等价于完整管理员密码，只用于可信单机。Shell 与提权步骤目前属于 v1 flow，v2 会话没有 shell 步骤。


### 从快照拾取元素

不录制也能把动作绑定到目标控件。`pick` 只读取窗口快照，不点击、不抢焦点，也不改变前台窗口。

同一应用装有多份副本时，`record` 与 `pick` 的 `--app-path` 指定其中一个。录制只在握手确认窗口 owner 的 PID、进程启动标识和规范 `bundleURL` 后写入该路径；回放按路径锁定实例，之后只用窗口 ID 发送输入，不再按 bundle ID 或全局前台猜测。路径失效返回 `APP_PATH_INVALID`，路径不符或同标识多实例返回 `APP_AMBIGUOUS`，固定路径流程中的裸坐标返回 `UNSAFE_POINT`。若流程先安装、后使用该 App，pin 路径在启动时还不存在也不会提前失败：该 App 的预检延后到首次真正使用（`launch_app`、`activate_app`、`focus_window`、窗口输入/断言），安装完成后在该路径重新核对 bundle ID 才继续；首次使用时仍不存在就在该步返回 `APP_PATH_INVALID`，不会改绑同 bundle 的其他副本。

```sh
node dist/cli.js pick --app com.apple.TextEdit --window Cuekeeper-M1.txt --json
node dist/cli.js pick --app com.apple.TextEdit --window Cuekeeper-M1.txt --select e1 --json
```

不带 `--select` 时按可交互元素优先列出候选，每项含 `ref`、`role`、`name`、`path`、`bounds` 和 `point`。`ref` 可用完整值（`@scuekeeper:e1`）或结尾序号（`e1`）。带 `--select` 时输出 `locator`，可直接作为 `click.target`、`type.target` 或 `scroll.target` 写入 flow，并通过 `flow validate`；`point` 和 `frame` 只用于核对位置。加 `--snapshot <snapshot.json>` 可对保存的快照离线拾取，便于先在没有图形界面时检查候选。工作台动作详情的「重新拾取」使用同一套候选与定位器逻辑。

### 模板（变量化工作流）

模板是「工作流 + 变量」的副本：把流程里会变的字符串标成变量，保存到 `~/.cuekeeper/templates/<id>.template.json`。应用时填写变量值，生成一条新的可回放工作流；模板文件和原始录制都不会改变。

1. 打开 v2 工作流，点时间线右上「创建模板」；
2. 每行左侧出现 `{}` 图标，点它勾选要变成变量的值并命名（图标上的数字是已标记数）；可标记的值包括输入文本、点击/拖拽/检查目标名称、窗口标题、下载文件名和断言期望值；
3. 点「保存模板」，填名称与说明；
4. 顶栏「模板」打开本地列表：应用、导出 JSON、删除、从文件导入；也可以从当前工作流直接创建。

<p align="center">
  <img src="docs/assets/templates.png" alt="模板标记：时间线每行左侧的 {} 图标用来选择变量" width="100%">
</p>

模板文件只是数据，不含表达式：

```json
{
  "version": 1,
  "id": "tpl-report",
  "name": "打开报表",
  "parameters": [
    { "name": "url", "label": "报表地址", "defaultValue": "https://example.test" }
  ],
  "flow": { "version": 2, "steps": ["…"] }
}
```

flow 里写作 `{{url}}`。变量名以字母开头，只含字母、数字与下划线；同一个变量名可以复用在多处，但值必须一致（否则应用时会互相覆盖，保存时直接拒绝）。安全输入框（secure text field）不会出现在变量候选里，密码与授权仍走人工 checkpoint。导入会校验模板版本、flow schema 与占位符：未声明的 `{{…}}`、脚本形状的字段都会被拒绝，替换只发生在上述字符串上，不执行任何代码。应用生成的工作流写在 `~/.cuekeeper/applied/<模板id>-<时间>/flow.json`，之后照常保存、dry-run 和实时回放。

## 在 macOS 录制和回放

现场步骤和权限清单见 [TextEdit 验收](docs/textedit.md)。录制器单独构建。普通 `npm run build` 只编译 TypeScript 并核对发布的 JSON Schema。实时 `--dry-run` 读取桌面可访问性树。带 `--snapshot` 的离线运行只读样本文件。

| 命令 | 用途 |
| --- | --- |
| `doctor [--json]` | 只读自检：Node 运行时、文件完整性、统一录制/驱动 helper 与辅助功能权限；末行为下一步 |
| `--version` | 打印版本，发布包还带构建提交 |
| `flow validate <flow.json\|test.json>` | 检查 v1 结构、ID、行为引用和参数绑定；v2 则校验每步 scope、windowKey 绑定、appPaths/inputs/intent 引用，含缺口时拒绝 |
| `record [--app <bundle-id>] [--window <精确标题>] [--out <flow.json>] [--app-path <路径>] [--countdown 3]` | 默认倒计时后录制当前前台窗口，流程写入 `~/.cuekeeper/recordings`；显式参数优先。显示计时 HUD，支持 `--no-indicator`、`--sound`。单窗口录制只采集指针动作；需要文本参数时用 `record --global` |
| `record --global [--max-seconds 600] [--out <flow.json>] [--exclude <bundle-ids>] [--physical-only] [--no-lifecycle] [--no-input-values]` | 跨 App 全局录制，生成 v2 flow；不采集键盘内容，Esc 停止，⌃⌥P 暂停/继续；点击真正可编辑的控件时生成一个 `paste` 占位步骤和输入参数，录制后在工作台填写文字；开始前自动把中文输入法切到 ABC/U.S.、结束后恢复原输入源（工作台走同一条路径）；`--physical-only` 忽略其他自动化进程发送的合成键鼠事件，工作台录制默认开启；录制期间只读观察下载与安装，把生命周期事件写入 flow 同目录的 `lifecycle.json`（`--no-lifecycle` 关闭） |
| `pick --app <bundle-id> --window <精确标题> [--app-path <路径>] [--select <ref>] [--snapshot <snapshot.json>]` | 只读快照，按可交互元素优先列出候选，或输出可写入 flow 的定位器 |
| `run <flow.json> --dry-run` | 用当前窗口解析定位器；纯 Shell 流程无需快照 |
| `run <flow-v2.json> --dry-run [--report <report-v2.json>]` | 输出 v2 结构计划：按步骤 scope 标记 `resolved`，坐标点击标 `blocked`/`UNSAFE_POINT` 并让整体为 `blocked`（退出码非 0）；不启动、聚焦或输入 |
| `run <flow-v2.json> --foreground [--inputs <values.json> \| --no-stored-inputs] [--headed] [--report <report-v2.json>]` | 跨 App 实时回放：按 scope 启动/激活、绑定窗口、每步确认前台后投递并核对投递状态；没有 `--inputs` 时自动读取 flow 旁的 `<flow>.values.json`（`--no-stored-inputs` 关闭），显式 `--inputs` 永远优先 |
参数值旁挂存储：全局录制把 `type` 步骤读到的非安全文字写进 flow 同目录的 `<flow>.values.json`（权限 `0600`，`*.values.json` 已在 `.gitignore` 里）。它不进 flow、修订、报告、日志与上传包；回放时自动预填，工作台可逐项修改或「清除已存值」，勾选「把这次填写的值存为默认」才写回。文件损坏只警告并按没有值处理，缺参数仍必填；`--no-input-values` / `--no-stored-inputs` 分别关闭录制写入与回放读取。参数改名后值不会自动跟着改，需要重填一次。详见[输入参数值](docs/input-values.md)。

| `run <flow.json> --allow-shell [--allow-sudo] [--interactive|--non-interactive] [--capture-shell-output]` | 执行 Shell 步骤；固定任务首版禁用，root 步骤走密码框、sudoers 或登录钥匙串 |
| `sudo set\|status\|clear [--json]` | 保存 / 查询 / 删除登录钥匙串里的管理员凭据，供 `--non-interactive` 的 root 步骤使用 |
| `run <flow.json> --headed --report <report.json>` | 允许物理点击，回放并记录逐步结果 |
| `run <flow.json> [--input-source-switch [--input-source <id>] [--strict-ime]]` | 默认完全不管理输入法：不读、不切、不恢复，`type` 只做 Unicode 注入。加 `--input-source-switch` 才在英文文本前切到 ABC/U.S. 并在结束恢复原输入源；详见[输入法守卫](docs/ime.md) |
| `ime status\|list\|set\|restore\|unlock` | 查看当前输入源、手动切换、按 `ime.json` 恢复崩溃的运行 |
| `run <test.json> --data <rows.json> [--report <batch.json>]` | 每行覆盖行为调用参数后串行执行；报告写汇总与逐行 v1 报告 |
| `report pack <report.json> --flow <flow.json> --out <report.zip>` | 验证报告与流程配对，生成可离线打开的 ZIP；`--assets <dir>` 带入截图、日志和 AX 快照；配置上传后自动入队 |
| `report upload [--queue <dir>] [--retry-paused]` | 处理本地上传队列；暂停项修复原因后用 `--retry-paused` 手动继续 |
| `serve --config <server.json> --data <dir>` | 启动自建上传服务；列表、下载、查看器接口见[上传服务](docs/server.md) |

界面里把两种流程分别叫**「单窗口录制」**（v1：一条流程锁定一个 App 的一个窗口，目前只能由 CLI 的 `record` 产生）和**「全局录制」**（v2：每一步自带作用域，可跨窗口执行，工作台的录制按钮和 `record --global` 都走这条）；文件里的 `version` 字段仍写作 `1` / `2`，改的是叫法，不是格式。

v2 flow 顶层没有 `target`，每一步用 `scope` 声明窗口、应用或系统界面；`windowKey` 在 flow 内绑定一个 App，标题变化后仍跟随同一窗口。契约、报告和哈希定义见 `schemas/flow-v2.schema.json` 与 `schemas/report-v2.schema.json`。数据表批量（`--data`）和报告打包仍只支持 v1；工作台可以按 scope 分组复盘 v2 时间线，批量队列也能直接回放 v2 修订。

v2 实时回放需要显式 `--foreground`，因为它会跨 App 抢前台并注入输入。运行时一次只持有一个前台租约（`~/.cuekeeper/run.lock`，可用 `CUEKEEPER_STATE_DIR` 改目录），取消、失败和正常结束都会释放。每步先按 `windowKey` 绑定进程实例与原生窗口号，再确认前台；窗口被移动或改名不影响绑定，同名新窗口不会接管旧 `windowKey`，进程重启、路径错误副本和人工切走分别以 `APP_AMBIGUOUS`、`APP_PATH_INVALID`、`FOCUS_INTERRUPTED` 停在原步骤。

密码与系统授权界面不中止整条录制：连续 secure 区间折叠成一个 `manual_checkpoint`，区间内的按键、文本、截图和剪贴板一律丢弃，系统授权界面（Security Agent）不作为可回放的作用域。**触发授权的那一次命名按钮点击（例如「安装」）会作为普通 `click` 步骤保留在 checkpoint 之前**，所以回放能先走到授权提示；密码本身仍只从钥匙串读，不进入 flow。工作台在启动时把安全输入检查点交给登录钥匙串里的管理员密码自动完成：既看系统 secure 输入标志，也直接识别 Installer/授权窗口里的安全输入框（Installer 的授权 sheet 不一定打开全局标志）；Touch ID 授权页先点击「使用密码」露出密码框；再用 AX `set-value` 写入密码并提交；Return 没有关闭授权 sheet 时，再显式点击其中的「同意/好」按钮，随后要求该对话框关闭。密码错误会明确报「授权对话框仍未关闭，保存的管理员密码可能不对」，不会继续后面的步骤。密码必须是当前 macOS 用户的实际管理员密码；任意自定义文本不能通过系统授权。没有保存密码时，回放开始前直接报 `AUTO_CREDENTIAL_REQUIRED`，不再暂停等操作者。CLI 保持手动路径，显式传 `--auto-checkpoints` 才使用钥匙串。系统弹框（`system_dialog`）仍需人工处理。密码只短暂经过进程内存，不进入 flow、报告、日志或 argv；取消、超时或无法证实恢复都会停在检查点，后续步骤不执行。含检查点的 flow 需要交互式终端，`--json` 在手动模式下会在任何桌面操作前以 `MANUAL_CHECKPOINT_REQUIRED` 拒绝。

macOS 全局录制也会把 `CoreServicesUIAgent` 的可见弹框（包括由该系统进程显示的 Gatekeeper 安全提示）保存为人工检查点，原因是 `system_dialog`。例如从 Finder 双击 `.pkg` 后，录制会把弹框检查点放在该双击之后。回放先等待检测到弹框，操作者处理后在运行终端输入 `continue`，CueKeeper 确认弹框关闭、secure 状态清除且恢复条件成立后才继续。只记录弹框的出现与消失，弹框的文案和操作留在桌面界面。使用此功能需要重新构建录制 helper。

默认在主屏显示边框和 HUD。HUD 只在真正开始采集的那一刻出现，第一帧就显示「录制中 00:00」，窗口服务器同时确认面板，终端在标准错误输出 `INDICATOR_READY`。录制时可切到飞书等其他应用，返回目标窗口后继续，已捕获的动作会保留。HUD 上有暂停/继续和停止按钮，按钮下方分别标着快捷键 `⌃⌥P`（暂停/继续）和 `esc`（停止）；键盘同样可用这两个全局热键，也可从工作台停止。HUD 只注册这两个组合，不监听其他按键，不采集键盘内容。HUD 按钮下方的暂停提示自动跟随 `client/native/recorder.swift` 里 `SessionHotkey.pause` 的键码和修饰键（由 `recording-label.swift` 的 `SessionHotkeyShortcut` 渲染，`IndicatorControlsLayout.pauseChord` 不再手改）。想改默认的暂停键：改 `SessionHotkey.pause`，再同步离线测试用的 `client/test/recording-hotkey-chord.swift` 里的同一常量（`no-keyboard.test.mjs` 会断言两者一致），重新 `npm run build:recorder`。回放模式只注册 Esc，不注册 ⌃⌥P。暂停切换会立即发出 `boundary`；暂停时若有未松开的按下/拖拽，暂停当场记一条 `CAPTURE_GAP`（`pause_gesture`，恢复时不会重复，恢复后迟到的松开按未匹配松开丢弃）；暂停期间有点击/滚动/悬停，恢复时记一条 `CAPTURE_GAP`（`pause_input`）——若暂停时已有被切断的手势且暂停期间另有输入，两条缺口各自记一次（`pause_gesture` 记手势，`pause_input` 记其余输入）。恢复时重新读取系统对话框可见性（同一次读取既决定是否补事件也用于发出）：只有恢复时可见性与上次读取不同才补 `system_dialog`，暂停期间打开又关闭（净不变）不补检查点；随后刷新焦点。可用 `--no-indicator` 关闭边框和 HUD。

批量执行用 `--data <rows.json>` 一次跑多行数据，格式见[参数化批量执行设计](docs/batch-run.md)。每行只覆盖列名指向的调用参数，其余沿用测试项；`--report <batch.json>` 写汇总，并在同级 `<batch.json>.rows/row-NNNNNN/` 保存逐行 v1 报告与绑定后的 flow，可直接用 `report pack` 单独打包：

```sh
node dist/cli.js run out/demo/login.test.json --data out/demo/accounts.json \
  --report out/demo/batch.json --headed --json
node dist/cli.js report pack out/demo/batch.json.rows/row-000001/report.json \
  --flow out/demo/batch.json.rows/row-000001/flow.json --out out/demo/row-1.zip --json
```

所有命令支持 `--json`，标准输出提供单个 JSON 对象。错误有 `error.code` 和 `error.message`。生成的运行报告放在 `data` 中，失败报告的 `ok` 为 `false`。录制状态提示写标准错误。正常结束且有有效动作时，CLI 返回 `ok: true`，跳过的事件记录在 `data.warnings`。录制失败或中断时，已有步骤保存至 `--out`，CLI 返回 `data.partial: true` 及原因。没有有效动作时返回错误。退出码为 `0` 完成、`1` 失败、阻塞或部分录制、`2` 输入文件或依赖错误、`130` 中断。`doctor` 用 `0` 表示全部检查通过、`1` 表示有检查失败；`record` 的启动自检使用 `2`，错误码为 `RECORDER_MISSING`、`RECORDER_UNUSABLE` 或 `PERMISSIONS_REQUIRED`。

[架构与里程碑](docs/architecture.md)说明 schema、适配接口、录制限制与后续工作。每个输入操作的录制、回放、离线测试、真机状态与错误码见[输入操作支持矩阵](docs/support-matrix.md)。报告上传的配置、队列与 CLI 用法见[报告上传客户端](docs/upload-client.md)。中文输入法对录制与物理按键的影响、默认不管理输入法的取舍与 `--input-source-switch` 的切换/恢复规则见[输入法守卫](docs/ime.md)。

## 仓库里不跟踪的目录

`.opencode/`、`.claude/` 这类 agent 配置与技能目录由各自的 harness 或 Multica runtime 注入，不入库、不参与构建；`.opencode/` 已在 `.gitignore` 里。共享的 agent 指令在 `AGENTS.md`（由 Multica runtime 自动维护，不要手改），改它会被下次同步覆盖。之前入库的 `.opencode/skills` 只是这两份技能的一份副本，与构建无关，且会随上游漂移，已移出仓库。

## 文档

- [架构与里程碑](docs/architecture.md) — schema、适配接口、录制限制
- [MCP 接入](docs/mcp.md) — 外部 AI 客户端、工具边界与从零创建工作流
- [输入操作支持矩阵](docs/support-matrix.md) — 每种操作的录制/回放/错误码
- [离线报告包](docs/report.md) — 报告 ZIP 的目录结构与查看器
- [输入法守卫](docs/ime.md) — 录制与回放的输入源规则
- [v2 系统状态检查](docs/state-checks.md) — 文件存在与进程运行（含参数匹配）
- [参数化批量执行](docs/batch-run.md) — `--data` 与批量报告
- [打包与分发](docs/packaging.md) — 发布产物、校验和、签名边界
- [报告上传客户端](docs/upload-client.md) — 上传队列与配置
- [上传服务](docs/server.md) — 自建服务的接口

## License

见 [LICENSE](LICENSE)。
