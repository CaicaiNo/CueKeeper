# TextEdit 现场验收（无键盘录制）

## 自动化入口

人工清单仍是最终判定标准；下面两个入口只是把可机械化的部分固定下来，不替代现场判断。

### 离线产品链路（CI 可跑，不碰桌面）

```sh
npm run test:product
```

覆盖首次启动（空库、引导页、`doctor --json`）、导入 `examples/textedit.flow.json` 后在工作台改输入值并插入断言、另存工作流副本（原录制文件不变）、`flow validate`、快照 dry-run、假桌面回放、`report pack` + `unzip -t`、报告 viewer、batch、MCP `initialize`/`tools/list` 和打包后 CLI 冒烟。全部使用隔离的临时 HOME/状态目录与假桌面驱动，不开窗口、不申请权限。

### 真机 10 轮脚本（owner 在批准时间窗内运行）

```sh
# 源码入口
npm run e2e:textedit -- --rounds 10

# 发布产物入口（优先；选择包内 cuekeeper，而不是源码 dist）
npm run e2e:textedit -- --app release/CueKeeper.app --rounds 10

# 无人工录制：脚本自己起录制、合成一次坐标点击、Esc 停止，再跑 10 轮
npm run e2e:textedit -- --app release/CueKeeper.app --record --rounds 10

# 只打印将执行的命令，不触发桌面；CI 用它检查脚本
npm run e2e:textedit -- --dry-run-plan
```

`--app` 可以指向 `CueKeeper.app` 或解包目录；脚本使用其中的 `bin/cuekeeper`。不带 `--app` 时优先自动探测 `release/CueKeeper.app`，其次是 `release/cuekeeper-*/bin/cuekeeper`，最后才用源码 `client/dist/cli.js`。`--bin` 可显式指定启动器。真机预检先跑 `doctor --json`，要求辅助功能、录制器和内置驱动为 `pass`；缺项时打印原因、`doctor` 的下一步和系统设置入口并退出非零，**脚本不申请权限、不打开系统设置**。随后 `pick --app com.apple.TextEdit --window Cuekeeper-M1.txt --json` 必须成功且包含可编辑正文（`textfield` 或 macOS 27 的 `textarea`）；0 个或多个同名窗口都中止。推荐在专用 macOS 测试账号或独立 Mac 上运行，可用 `--test-account <user>` 强制校验当前账号。

准备工作由操作者完成：只打开一个标题为 `Cuekeeper-M1.txt` 的专用空白纯文本文件。默认测试文件是 `out/e2e/work/Cuekeeper-M1.txt`（不存在时脚本会创建），也可以用 `--file` 指定；窗口标题必须与文件名一致。TCC、Gatekeeper、sudo 都由操作者决定。

脚本每轮：清空并保存测试文件 → 核对磁盘为空 → `run <golden> --headed --foreground --inputs <values> --report ... --json` → 断言报告里 `click` 后紧跟 `paste` 且都通过 → 文件内容与输入文本逐字节一致 → `report pack` 后 `unzip -t`。所有证据写到 `out/e2e/<时间戳>/`：`golden.flow.json`、`values.json`、`summary.json`、`e2e.log`，以及每轮独立的 `round-NN/{report.json,report.zip,round.log}`。每轮从独立复位的测试文件开始（同一专用路径，避免同时出现多个同名窗口）；失败时尽力留 `failure.png` 并立即停止，不再输入。每轮有超时，Esc/Ctrl+C 中止。成功结束后关闭测试文档并把焦点交还前台应用；失败时保留现场。

golden flow 是 v2 `click`（正文）→ `paste`（输入 `text_1`），只生成一次并先过 `flow validate` 和 `--dry-run`，不把录制步骤塞进 10 轮循环。

**录制也不需要人**：`--record` 会自己启动 `record --global`，用桌面驱动在正文中心合成一次**坐标点击**（坐标点击会以真实 CGEvent 进入录制器；元素点击走 AX 语义，录制器看不到），再发 Esc 停止，然后断言录制结果里有 `click` 和 `paste`。录制失败会直接中止，不会拿不完整的 flow 继续跑。当前 macOS 27 上 TextEdit 正文是 `AXTextArea` 且没有 `AXEditable`，录制器因此只录到 click、不生成 paste；这个产品问题单独跟踪，修好后 `--record` 才能整条通过。真人物理点击只在想单独验证“录制真实输入”时做一次，不再作为回归门槛。Finder → TextEdit 跨应用属于第二阶段，本次不实现。

已知产品限制：当前 `report pack` 只支持 v1，收到 v2 报告会明确拒绝。脚本会记录这一原因，并用同一份 `report.json`、`flow.json` 和本轮日志生成 `report.zip`（`summary.json` 标 `packMode: "evidence-zip"`），`unzip -t` 仍然校验归档。人工清单里的判定标准不变。

## 主屏录制验收 · 5 分钟

在批准的时间窗内执行，原生构建和现场运行分开。一轮只构建一次。现场涉及 TextEdit、测试专用文件、辅助功能和可选的屏幕录制。**不需要输入监控**：CueKeeper 不采集键盘内容，只把 Esc 作为停止键；现场也不要求操作者输入文字。权限由操作者在 macOS 手动处理。遇到额外弹窗或窗口错配时结束验收。

使用下方命令。首轮可设 `--max-seconds 90`，留出切换应用和核对 HUD 的时间。每轮指定新的 `--out`。

| 时间 | 操作 | 预期 | 失败判据 |
| --- | --- | --- | --- |
| 0–1 分钟 | 单次构建录制器并核对时间戳，准备专用空白纯文本文件。启动后等待终端 `INDICATOR_READY` 或 HUD 出现「录制中」 | 窗口服务器确认主屏面板，主屏能看到边框和高亮 HUD。授权提示最多 1 个（辅助功能） | 构建失败、窗口错配、出现输入监控提示或终端报告 `INDICATOR_NOT_VISIBLE` 时立即停止 |
| 1–3 分钟 | 点击 TextEdit 正文一次；不要输入文字。点击 HUD 暂停两秒再继续，最后点击 HUD 停止按钮 | 录制中不读取任何按键；暂停时计时冻结，继续后恢复；停止后指示器消失 | 键盘字符进入 flow、HUD 按钮无效、切换导致退出、计时或指示器异常 |
| 3–4 分钟 | 打开生成的 flow，确认可编辑点击后有一个 `paste` 占位步骤和输入参数；在工作台填写测试文本 | 步骤为 `click → paste`，`flow.inputs` 含 `text_1`；flow 和 sidecar 中都没有按键内容 | 出现 `type` / `key` 步骤、没有输入参数，或文本被自动写入 |
| 4–5 分钟 | 运行回放，核对磁盘文件，关闭测试文档 | 回放聚焦正文、写入剪贴板并发送 Cmd+V；文件内容与填写的文本逐字节一致；采集进程已退出 | flow 缺失、动作顺序错误、文本不符，或采集进程仍存在 |

该清单用于录制验收。下方回放核对是单独的完整验收。

## 准备与录制

1. 执行 `npm run build:recorder`，生成 `dist/cuekeeper-capture`。先用 `node dist/cli.js doctor` 做只读自检（Node、文件、内建桌面驱动、录制器、辅助功能）；发布包用 `cuekeeper doctor`。确认输出没有输入监控检查。
2. 只使用专用空白纯文本文档 `Cuekeeper-M1.txt`，保存到新建测试目录。确认窗口标题与文件名一致且唯一，并把专用文档选为当前 TextEdit 窗口。
3. 在终端执行以下录制命令。看到 `INDICATOR_READY` 或 HUD 出现「录制中 00:00」后，点击正文一次，再点击 HUD 停止。启动失败时保留 CLI 诊断。

```sh
mkdir -p out
node dist/cli.js record --global --max-seconds 90 --out out/recorded.flow.json --json
node dist/cli.js flow validate out/recorded.flow.json --json
node dist/cli.js run out/recorded.flow.json --dry-run --json
```

4. 用工作台打开 `out/recorded.flow.json`，在输入参数 `text_1` 中填写测试文本；或直接给回放命令传 `--inputs`。flow 里应只有 `click` 和 `paste`，没有 `type` / `key`，也没有自动生成的 `.values.json`。

```sh
cat > out/inputs.json <<'JSON'
{"text_1": "Cuekeeper M1"}
JSON
node dist/cli.js run out/recorded.flow.json --headed --foreground \
  --inputs out/inputs.json --report out/run-01.json --json
```

回放先 `focus` 正文，再 `clipboard-set` 写入 `text_1`，最后发送 Cmd+V。文本不进 flow、argv、报告或日志；剪贴板在回放结束后保留本次写入的值，方便操作者核对。

元素拾取可单独复核。`pick` 只读取一次可访问性树，不点击、不抢焦点；先确认目标窗口标题唯一：

```sh
node dist/cli.js pick --app com.apple.TextEdit --window Cuekeeper-M1.txt --json
node dist/cli.js pick --app com.apple.TextEdit --window Cuekeeper-M1.txt --select e1 --json
```

候选应包含正文 `textfield`。`--select` 输出带 `role`、`name`、`path`、`point` 和 `frame`，其中的 `locator` 写入 flow 后仍要通过 `flow validate` 和离线 dry-run。没有图形界面时可加 `--snapshot <snapshot.json>` 对保存的快照复核同一逻辑。

`--no-indicator` 可关闭边框与 HUD。时间到点、点击 HUD 停止按钮或发送 Ctrl+C 时，录制会保存已有动作。运行中失去辅助功能会写入已有动作，并在 CLI 标记部分录制。没有可用动作时，CLI 会报告具体原因。

单击在鼠标松开时入录。相邻两次按下间隔小于 120 ms 且距离小于 3 个逻辑点时，重复按下会被合并。系统识别为双击或三击时，后续按下不会新增步骤，而是把上一步升级为 `count: 2` 或 `count: 3`；超过三次的连续点击按三击记录并报告 `MULTI_CLICK_TRUNCATED`。右键记为 `button: "right"`。滚轮记录 `deltaX`/`deltaY`（CGEvent 行增量，各轴 ±1000）；同一目标 350 ms 内的滚轮事件合并为一步，`durationMs` 记录整段时长。按住鼠标移动超过 3 个逻辑点时记为 `kind: "drag"`：起点、终点、`path`（8 px 或 16 ms 抽稀，最多 64 点）和 `durationMs` 都入录；按住修饰键的拖拽或落在目标窗口外的拖拽会跳过并分别报告 `DRAG_MODIFIERS_SKIPPED` / `DRAG_OUTSIDE_WINDOW`。无按键移动在 3 pt 内停留 ≥300 ms 记 `kind: "hover"`。

排查点击时，可为上述录制命令加 `--trace-clicks`，并单独保留标准错误中的 `CLICK_TRACE` 行。日志含原生鼠标按下、拖动和松开，附坐标、`eventNumber`、`clickState`、AppKit 命中窗口和 Quartz 窗口字段。查看 `suppressed` 和 `reason` 可判断是否因 `duplicate_down` 被过滤；拖拽对应 `drag_started` / `dragging` / `drag_accepted`。松开事件的 `downId` 对应原生按下的 `id`，也用于对照 flow 收录结果。`before_ready`、`overlay` 和 `OUTSIDE_WINDOW` 分别表示就绪前、指示器范围内和 CLI 快照检查拒绝。激活分类根据回调时观察到的应用和窗口推断。日志包含会话期间的鼠标位置，适合只在专用测试时开启。

## 回放与核对

每轮从同一个测试文件的空白已保存状态开始。通过 TextEdit 清空正文并保存，核对磁盘文件为空；保持目标窗口唯一并等待回放完成。回放会物理点击，期间暂停鼠标键盘操作。为每次运行使用新报告名。

```sh
node dist/cli.js run out/recorded.flow.json --headed --foreground \
  --inputs out/inputs.json --report out/run-01.json --json
node dist/cli.js report pack out/run-01.json --flow out/recorded.flow.json \
  --out out/run-01.zip --json
unzip -t out/run-01.zip
```

每轮同时核对 JSON 中两步的顺序和状态，并逐字节比较磁盘文件与预期文本。记录每轮结果和报告文件。完成后关闭测试文档，将窗口控制权交还操作者。若失败，保存对应结果并停止后续输入。真实验收通过需达到十轮均通过。

旧 v1 flow 若包含 `type` / `key`，仍可用原来的 `--headed` 回放命令验证兼容性；新录制不再产生这些步骤，也不再读取剪贴板或输入法。
