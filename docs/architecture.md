# Cuekeeper 架构

## M1 数据流

```mermaid
flowchart LR
  Native["macOS 指针/滚轮事件监听"] --> Record["录制编译"]
  Desktop["cuekeeper-capture --driver (Swift)"] --> Record
  Record --> Flow["flow v1"]
  Manual["手写流程"] --> Flow
  Flow --> Run["定位、前置条件、回放"]
  Run <--> Desktop
  Run --> Report["report v1"]
  Report --> Zip["离线报告 ZIP"]
```

- `native/recorder.swift` 用 CGEventTap 在显式时限内监听鼠标按键、拖拽、滚轮和指针移动，**不采集键盘内容**；只用 Carbon 全局热键注册两个组合：Esc 停止录制/回放、⌃⌥P 暂停/继续录制（`SessionHotkeys`），其他按键不进入 helper，也不进入 flow。它不需要输入监控权限。可访问性树全部由 `cuekeeper-capture --driver` 读取。乱序或无法证明归属的指针事件形成缺口，而不是猜一个目标。
- 全局 v2 录制只采集指针、滚动和窗口焦点。点击可编辑控件时，录制器生成一个 `paste` 占位步骤和输入参数（`text_1`…）；操作者随后在工作台填写文本，回放通过剪贴板一次粘贴。密码框仍进入 `secure_input` 人工检查点，不保留任何内容。HUD 的暂停/继续和停止按钮与 Esc/⌃⌥P 两个全局热键走同一条 `togglePauseFromControl()` / `stop()` 路径（暂停时把 HUD 重绘为「暂停」并用 `play.fill`）；事件 tap 预热且确认启用、窗口服务器确认主屏 HUD 后，录制才开始，停止时面板随之关闭。
- `src/auto-target.ts` 实现一键录制：倒计时结束后从驱动 `list-windows` 取 `is_focused` 的前台窗口，用窗口属主 PID 在 `list-apps` 里匹配 `bundle_id`，得到与显式参数同形的 `{app, window}` 目标。没有前台窗口报 `WINDOW_NOT_FOUND`，无法确认窗口所属应用的 bundle ID 报 `APP_NOT_FOUND`；倒计时结束时仍停在 Terminal/iTerm 就录制它，不做特殊猜测。`--app`/`--window`/`--out` 显式给出时完全跳过探测与倒计时，仍按精确标题录制。未给 `--out` 时写入 `~/.cuekeeper/recordings/recording-<UTC 时间戳>.flow.json`，重名加 `-2` 后缀，不覆盖已有录制；工作台可直接打开该目录里最新的 `recording-*.flow.json`。全局录制开始时读取当前已在运行的 App；录制过程中才启动的 App，会在它第一条步骤前补一条 `launch_app`，让流程能从没有打开该 App 的桌面回放。
- `src/record.ts` 是 v1 单窗口录制的兼容路径：按精确窗口标题解析目标窗口（同 `pick`），再从该窗口 ID 读取首帧快照；标题不存在时直接返回 `WINDOW_NOT_FOUND`，不会因为应用的前台窗口是另一扇窗口而报 `WINDOW_MISMATCH`。点击取包含事件坐标且层级最深的可操作节点，同层优先选面积更小的节点。新的 helper 不发送键盘事件，因此 v1 也不再产生新的 `type`/`key` 步骤；旧的已存流程仍可校验和回放。受保护控件、无法及时观测的输入和不支持的操作会被跳过。权限丢失时停止采集。已捕获步骤按 v1 schema 写入，跳过与中断的原因由 CLI 返回。
- 双击、三击和右键由原生指针状态机识别：`clickState` 2/3 的后续按下不新增步骤，而是把上一步升级为 `count` 2/3；右键记 `button: "right"`；`scrollWheel` 记录行单位的 `deltaX`/`deltaY` 与相位，同一目标 350 ms 内的滚轮事件合并为一步（`durationMs` 为整段时长）。回放把双击/三击映射到驱动的 `double-click`/`triple-click`，右键映射到 `right-click`；元素滚动用 `scroll --direction/--amount`，坐标滚动用 `mouse-wheel --dx/--dy`。`double-click`、`triple-click` 与坐标类输入是物理输入，必须 `--headed`，否则以 `HEADED_REQUIRED` 失败而不是降级成单击。
- 拖拽由同一个指针状态机采集：按下后移动超过 3 个逻辑点即进入拖拽，按 8 px 或 16 ms 抽稀路径点（最多 64 个），松开时记录起点、终点、路径与 `durationMs`。拾取瞬间会读取一次可访问性树，起止点都在该树上绑定，避免文件被移走后终点指到别处。起点或终点落在元素中心 4 pt 内时记元素定位器，否则记坐标（文本选择、窗口移动必须用坐标）。回放驱动 `drag --from/--to`（坐标用 `--from-xy`/`--to-xy`）并保留时长；必须 `--headed`。右键拖拽、按住修饰键的拖拽在录制时显式跳过并给出警告，不会静默改成普通左键拖拽。
- 悬停由 `HoverTracker` 在 `mouseMoved` 流上识别：指针在 3 pt 内停留 ≥300 ms 才产生一个 `kind: "hover"`，`durationMs` 记实际停留，事件只在目标窗口、目标应用前台且不在 HUD 上采集；停止移动后由会话定时器补发。v2 录制会先看指针下的元素是否可寻址：有名字或 `identifier` 记元素型（`scope` 为窗口、`target` 加实际停留点）；匿名容器、空名文本或窗口空白处记坐标型（`scope:{kind:'screen'}`、必填 `point`、可带只给人看的 `hint`）。回放必须 `--headed`：元素型先证明窗口、前台与元素，再沿窗口内的短路径 `mouse-move --xy` 并停留 `max(durationMs, 400)`，元素无 bounds 报 `HOVER_UNRESOLVED`；坐标型只读 `list-displays`，要求落点与驱动的预移动点在同一块显示器内，再按该显示器构造路径并停留，从不解析窗口、不抢前台，报告固定 `delivery: "delivered_unverified"`。运行前 CLI stderr 与工作台回放确认框都会先列出「屏幕坐标悬停 N 条」。窗口移动后，元素型悬停优先用录制时相对目标控件原点的 `offset` 跟随控件；旧 flow 没有 `offset` 且绝对点落在窗口外时，若目标仍能唯一解析就移到该控件中心并标注，目标已不在窗口则记 `HOVER_SKIPPED` 并继续后面的步骤。元素型在窗口/元素暂时无法证明（`WINDOW_NOT_FOUND`、`WINDOW_CHANGED`、`AMBIGUOUS_TARGET`、`NOT_FOUND`）且本步有 `point` 时仍可降级为坐标回放；解析阶段包含首个 `mouse-move` 之前的最后一次窗口重读，这里的解析失败仍可降级。报告标注 `HOVER_SCREEN_FALLBACK` 与原始错误码，投递状态固定 `delivered_unverified`；secure、失去前台和驱动故障都不降级。
- 新的全局录制用 `paste` 占位步骤表达文本：点击可编辑控件时只写参数名，内容由工作台或 `--inputs` 提供。回放先 `focus <ref>`，再用 `clipboard-set --stdin` 写入本次提供的文本，最后 `press meta+v --window-id`；文本不进 flow、报告或 argv。旧的 `--clipboard` 与 `type` 流程保留兼容，但新录制不再读取键盘或 clipboard 内容。
- IME 不再参与新录制：helper 不接收键盘事件。旧 flow 中的 `type` 仍由驱动插入已保存的文本：ASCII 字符（含大写与 Shift 符号）转成真实键码逐个按下，其余字符走 Unicode 事件；浏览器 WebContent 只接受前者，而原生文本视图两者都可以。不重放 marked text、候选框或逐键物理输入。
- `src/desktop.ts` 通过内建 `cuekeeper-capture --driver` 的常驻 JSON 协议访问桌面。定位和执行分开，每次执行重新抓树并取得当次 ref。执行不自动重试。
- `src/run.ts` 将流程展开为动作，校验窗口和前置条件，执行业务动作。全局前置条件失败会阻塞整个流程，局部失败只阻塞所属动作。回放中的动作或断言失败会停止后续动作。报告保留投递状态，保存是否生效需要对应断言或外部文件核对。
- `src/pick.ts` 从只读窗口快照生成可交互元素优先的候选，并复用 `src/locator.ts` 的定位器生成规则。CLI `pick` 与工作台「重新拾取」共用该模块；它只读取快照，不点击、不聚焦。
- `src/workbench-record.ts` 负责网页工作台的全局录制：`POST /api/record/start` 用 `record --global --out` 起一个子进程，`GET /api/record/status` 汇报阶段（准备启动 / 倒计时 / 准备中 / 录制中）、计时和错误，`POST /api/record/stop` 发 SIGINT 等它写出 flow（超时 10 秒后 SIGKILL），再把该文件交给 `loadSession` 导入时间线。计时零点是录制器 `ready` 回报的 `readyAt`（`native/recorder.swift` 在开始采集那一刻取时间），不是子进程启动时刻；倒计时也只能以 CLI 报的真实结束时刻为准（CLI 的预检与输入源切换在它自己的倒计时之前），所以收到 CLI 的倒计时报告前显示「准备启动…」，倒计时结束到真正采集之间的空档计时区留空（不显示「准备中」、不显示「录制中 00:00」），两者都不计入录制时长；原生 HUD 也同样只在 `ready` 那一刻才出现（`native/recorder.swift` 的 `prepare` 不显示指示器，`begin` 才 `show()` 并当场校验可见性）。这些事实由 CLI 经继承的 3 号文件描述符（`--progress-fd`）转交，stdout 仍然只有一条结果 JSON；页面按阶段调整轮询间隔（准备中 200 ms、倒计时结束前后按剩余时间），避免 350 ms 的准备窗口落在两次整秒轮询之间。一个工作台同时只允许一个录制；子进程自行退出或崩溃时状态立即变为失败，不会假装仍在录制。停止超时被强杀时 CLI 还没有写出文件，结果会明确报告没有可导入的 flow。
- `src/report.ts` 校对流程摘要与动作顺序，再打包 `index.html`、`report.json`、`flow.json`、`manifest.json` 和可选的 `assets/`。清单记录每个归档内容文件的长度、SHA-256 以及资产与步骤的对应关系。`src/viewer.ts` 生成预渲染的静态查看器，时间线、失败展开、断言、日志和断流预览都在本地完成，不依赖网络。
- `src/mcp-tools.ts` 是外部 AI 的受限工具层：只读列出 App/窗口、读取窗口 AX 候选、读写 `~/.cuekeeper` 下的 flow、创建/校验/dry-run；不提供点击、输入、shell 或回放。`src/mcp-bridge.ts` 是外部客户端启动的 stdio 桥，只把工具调用转发给 App 的 `/mcp` 端点；端点用每次启动生成的 token 保护，桌面读取仍在 `CueKeeper.app` 进程内完成，TCC 归属不变。详见 [MCP 接入](mcp.md)。
- `src/doctor.ts` 提供只读环境自检与录制前预检：Node 版本、`dist/` 与 `workbench/` 文件、统一 helper 的驱动版本、录制器可执行性和辅助功能状态。权限状态由录制器的 `--permissions` 预检返回，不触发系统弹框；`record` 在启动 helper 前调用同一套检查。输入监控不再是录制依赖。`src/version.ts` 从 `build-info.json`（发布包）或 `package.json`（源码）读取版本。
- 分发产物由 `scripts/package.mjs` 组装：内置 Node 运行时、`dist/`、`workbench/`、预编译录制器和运行时依赖闭包，并生成两级校验和。细节见 [打包与分发](packaging.md)。

接口以 v1 契约为准。录制和回放绑定一个标题精确匹配的应用窗口；macOS 回放可在 setup 中按需启动应用或打开窗口。新录制支持左键（单击/双击/三击）、右键、滚轮、拖拽、悬停、窗口焦点，以及真正可编辑控件的 `paste` 占位步骤；不采集键盘内容，快捷键只有 Esc（停止）和 ⌃⌥P（暂停/继续）。旧 flow 的 `type` / `key` / 剪贴板契约仍可回放。滚轮以 CGEvent 行增量记录，正 `deltaY` 记为向上；这一符号约定与驱动 `mouse-wheel --dy` 一致，但真机顺滑度与惯性仍列入实机验证。拖拽只回放左键直线路径与总时长，不承诺复刻路径曲率、spring-loaded 文件夹、拖拽自动滚动或跨应用拖放。悬停只回放指针移动与停留，不保证 tooltip / 菜单瞬时出现。剪贴板只固化纯文本且默认关闭，IME 只保留提交结果、不重放组合过程。多窗口及系统对话框将在相应支持进入里程碑后验收。坐标以当前屏幕的逻辑点表示，回放会检查落点和窗口焦点，依然需要真实显示布局与无遮挡的测试窗口。保护字段判断依赖操作系统与控件提供的安全状态，测试流程请使用专用测试数据。

## v1 契约

`schemas/` 提供 flow、behavior、setup 和 report 四份 Draft-07 JSON Schema。相应示例放在 `examples/`。构建校验 Schema 与 `src/contracts.ts` 的生成结果一致。

- Flow 必须声明应用标识和精确窗口标题。动作包括 `click`、`type`、`key`、`wait`、`assert`、`scroll`、`drag`、`hover` 与 `paste`。`click` 可选 `count`（1–3）和 `button`（`left`/`right`）；窗口移动是独立的 `move_window` 步骤，只记录窗口 `scope` 和相对 `delta`，回放用驱动从窗口当前 origin 加 `delta` 移动，不记录绝对起止坐标；屏幕边缘夹住时报告实际位移。移动没有元素目标，所以记录标题不存在时直接使用刚被激活的同 App 前台窗口（或唯一可见窗口）；没有唯一激活窗口时仍以 `WINDOW_NOT_FOUND` 停止，不猜窗口。`scroll` 用 `target` 加 `deltaX`/`deltaY`（记录的原生行增量，各轴 ±1000）或作者填写的 `direction`/`amount`（1–1000），可选 `durationMs`，两种滚动写法互斥；`hover` 用 `target`（元素或坐标）加 `durationMs`（停留毫秒，0–60000）并要求 `--headed`；`paste` 用可编辑元素 `target` 加 1–4000 字符纯文本 `text`，回放写入剪贴板后发 Cmd+V。元素定位器用 `role`、可选 `name`、从窗口根开始的角色 `path` 和显式零基 `index` 组成。录制时命中的若是有名称的容器，仍会读一次窗口树，把坐标下的具体子控件作为目标；读不到具体子控件时保留容器并给出 `CLICK_CONTAINER_TARGET`，提示用拾取修正。录制时即使名称当前唯一也会保存 `path` 作为提示；回放先认唯一 `identifier`，再认唯一 `role/name`，`path` 只用于区分同名候选，页面重排导致路径失配时仍可用唯一名称回退。显式 `index` 仍按位置严格匹配，避免输入类步骤猜错控件；多个命中且无法唯一确定时返回歧义错误。`name: ""` 表示无名称。`point` 可用于点击、滚动和悬停，需要 `--headed`；固定应用路径的流程拒绝坐标输入，避免点到另一份副本。
- `behavior` 是命名动作组。流程内可以把动作组放入 `behaviors`，用 `kind: "behavior"` 引用并提供 `args`。v1 支持在 `type.text` 中绑定字符串参数。独立 behavior 文件的 `version` 属于文件封装，嵌入流程时保留其余字段。编排者可在 JSON 中复制动作组或展开其动作。
- `setup` 可放在 flow 或 action 上。只有 `confirmed` 会参与回放，其他三态 `inferred`、`invalid` 和 `deleted` 在报告中记为跳过。独立 setup 文件嵌入时同样移除文件的 `version`。撤销属于工作台编辑功能。
- `src/setup.ts` 从流程目标与每个动作的应用/窗口推断建议：首次出现的应用生成 `app_running`，首次出现的窗口生成 `window_ready`，状态为 `inferred`，检查目标是窗口根元素的 `exists`。检查使用窗口根时，回放会按该元素名称绑定窗口，因此另一个应用的条件读取自己的窗口。已存在同应用/同窗口的条件（含失效与删除）不会重复推断。录制、导入工作台和保存测试项都复用这一模块：录制结果直接带推断条件，保存时只保留 `confirmed`。
- 给 setup 加上 `"ensure": { "kind": "app_running", "app": "com.apple.TextEdit", "timeout_ms": 15000 }` 可在检查未通过时启动应用。应用已经运行时复用该实例。
- `"ensure": { "kind": "window_ready", "app": "com.apple.TextEdit", "window": "Cuekeeper-M1.txt" }` 要求显式填写应用和精确窗口标题。setup 在该窗口上检查和复查，必要时先激活应用请求打开窗口，再按窗口 ID 聚焦。后续回放动作使用 `flow.target`。带 `--snapshot` 的离线 dry-run 加载主窗口的单窗口样本，遇到其他 setup 窗口时返回 `WINDOW_MISMATCH`。
- `timeout_ms` 可省略，默认为 15000，整数范围为 1000–120000。修复和复查共用时限。每轮修复只发出一次启动和一次聚焦请求，随后读取新快照并再次检查。回放始终核对已绑定的窗口 ID。dry-run 只解析定位器。实时修复可能将应用切到前台或触发系统授权提示。
- 检查支持 `exists`、`visible`、`text`、`value`。前两者要求布尔值，后两者与字符串精确比较。找不到目标只对 `exists: false` 构成匹配，模糊命中、快照缺失和不可读取的属性会明确失败。`wait` 定期重复读取，`assert` 读取一次。dry-run 只验证定位和作用域，结果记为 `resolved`。
- `assert` 额外支持窗口与区域截图断言：`check.target.kind: "window"` 配 `exists`、`title`（`equals` / `contains` / `matches`）或 `screenshot`（`region`、`baseline`、`maxDiffRatio`）。元素 `text` / `value` 同样支持三种比较与 `normalize`。这些扩展只挂在 `assert`；`wait` 与 `setup` 保持上面的四种属性与精确比较。`src/assertion.ts` 负责规划期校验、500 ms 正则预算和判定，`src/png.ts` 解码 PNG 并按固定区域逐像素比较，`src/desktop.ts` 增加只读的 `list-windows` 与 `screenshot`。窗口清单中的零匹配、歧义与读取失败分别映射为 `WINDOW_NOT_FOUND`、`AMBIGUOUS_TARGET` 和驱动错误码。
- 截图基线存为流程所在目录的 `baselines/<sha256>.png`，文件本身只包含裁剪区域；`baseline.frameWidth` / `frameHeight` 记录原窗口尺寸。失败证据写入 `<report>.assets/<展开步骤 ID>/assertion-baseline.png` 与 `assertion-actual.png`，`report pack` 会合并该目录并校验摘要与步骤引用。断言结果写在 report 条目的可选 `assertion` 字段（`expected`、`actual`、`screenshots`），旧报告省略该字段仍可打包与查看。工作台的「设为基线」读取整窗 PNG 路径与区域坐标，确认后裁剪落盘；当前实现不含画布圈选预览。
- Report 的 `mode` 区分 dry-run 与 replay。`entries` 记录动作、前置条件、相对时间、耗时和投递状态。报告以规范化 JSON 的 SHA-256 绑定原始 flow 内容。v1 的破坏性改动需要新版本和显式迁移。

## v2 窗口绑定与回放

v2 flow 的 `window` scope 用 `windowKey + windowTitle` 绑定：第一次绑定按记录标题在该 App 的绑定进程（同 pid、同进程代次）里找窗口，之后整次运行都跟着窗口号走，同名新窗口不能接管已有 key。录制还会把物理窗口身份写进 `scope` 的可选字段 `windowNumber`、`pid`、`bounds`、`observedTitle`（旧 flow 没有这些字段仍按标题绑定）：回放首次绑定优先按 `windowNumber + pid` 命中同一进程的同一扇窗口，即使标题已变也继续沿用并在报告说明标题变化；窗口号已被别的进程复用、或录制进程已重启时拒绝绑定，不按标题误绑到复用的窗口号。同名多窗口的选择按候选跨轮记忆：已证明目标的候选直接锁定，不再重读或改绑；尚未返回的候选读取继续等待、不当作「不持有」，读取预算沿用 `ScopeResolver` 的历史慢树预算。

- **常规绑定**：标题精确匹配一扇窗口即绑定；多扇同名窗口由该步自己的目标唯一证明（`pickSameTitled`），否则 `AMBIGUOUS_TARGET`。
- **窗口回退**：记录标题在该进程里一扇窗口都不匹配时，只对 `click` / `scroll` / `type` / `paste` / `drag` 且带可寻址元素目标的步骤尝试一次回退。三层候选按顺序取第一层成立的：① App 只剩一扇窗口（`only_window`）；② 非最小化且 `isFocused` 的窗口恰好一扇（`focused`）；③ 非最小化窗口恰好一扇（`sole_normal`）。三层都必须先证明该步目标；无候选、多候选或步骤没有可证明的元素目标（坐标点击、`key` 等）都不回退，也不聚焦。`move_window` 是例外：它没有元素目标，标题不存在时使用刚激活的前台窗口或唯一可见窗口，由移动动作本身决定绑定。回退路径的准备是只读的：即使 Finder 只剩一扇窗口，也不会先按侧栏项或做其他会改变界面的准备。
- **唯一性证明**：三层候选都必须先由该步自己的规则在候选窗口的一棵树里证明目标——元素目标唯一命中，`drag` 两端都唯一；右键点击证明它实际会按下的目标（只接受属于录制容器、或属于本步目标的选中行/上一次点击），不只看记录 locator；进入就绪屏障后，每次读取都必须仍是绑定前证明的那个目标，不能稳定到另一行；命中 secure → `UNSAFE_TARGET`；0 命中 → `WINDOW_NOT_FOUND`（`fallback_target_absent`）；多命中 → `AMBIGUOUS_TARGET`（`fallback_target_ambiguous`）；坐标目标 → `fallback_point_target`；无元素目标（`key` 等）→ `fallback_unprovable_step`。证明读取的这棵树直接用于该步派发，不再整树重读，其实际读取耗时也计入就绪预算；证明之后照常 `confirmForeground`，候选本来就是前台时不会发 `focus-window`。`fallback_target_absent` 是决策而不是慢窗口：在就绪屏障内也立即停止，不再重读成 `TARGET_NOT_READY`；已回退绑定再消失时保留 `WINDOW_CHANGED`。
- **安全区间触发点击**：打开 secure 区间的第一次点击如果是 proved 窗口里的命名按钮（安装/授权），录制为普通 click 步骤放在 checkpoint 之前；密码字符和授权框内的确认点击仍不进入 flow。
- **自动授权检测**：安全输入检查点不只等全局 `IsSecureEventInputEnabled`；Installer 的授权 sheet 可能只暴露安全 AX 输入框而不打开全局标志。自动路径先识别 Touch ID 页的「使用密码」按钮并点击，露出 secure 字段后提交密码；Return 未关闭授权 sheet 时显式点击「同意/好」，并验证对话框已关闭；密码错误时停在检查点并说明原因。
- **稳定身份**：安装器、系统面板的主按钮会换标签（`继续` → `安装`），但 AX `identifier` 不变。元素目标优先记录并匹配 `identifier`，标签只作回退和展示；工作台编辑不再丢弃拾取到的 `identifier`。这样页面记住上次选项、跳过中间页时，回放仍命中同一个主按钮。
- **页面切换**：许可页等界面的按钮在页面重建时会短暂从可访问树里消失。目标连续两次读不到时，回放把该 `windowKey` 的缓存窗口放掉、重新读取同 App 的窗口清单并在新窗口中重新证明；缺目标最多等 10 秒，仍在同一窗口出现则继续，目标一直不出现才停止。
- **坐标点击不可读兜底**：`click` 的 `point` 目标在 5 秒窗口选择内无法从任何 App 窗口读到树时，只要该点落在 App 的某个可见窗口 bounds 内，就按记录点做一次物理点击，报告标记 `delivered_unverified` 并写出窗口 ID；不再等 90 秒后直接失败。
- **坐标点击**：记录标题不存在时，`click` 的 `point` 目标会按焦点优先扫描同 App 的可见窗口，选择该点落在可点击控件（按钮、复选框、行等）上的窗口；只有一个命中或命中窗口中有唯一焦点时继续。多个命中且无焦点报 `AMBIGUOUS_TARGET`，全部不命中报 `WINDOW_NOT_FOUND`；文本区、容器和空白不会被当作控件，派发前还会再证明一次。许可页等窗口刚出现时 AX 快照可能连续几秒返回 `ACTION_NOT_SUPPORTED`：这类不可读窗口每轮再宽限 30 秒，最多等到 90 秒，仍不可读才停止。
- **一次性**：回退只改运行时绑定，不写 flow、不改 hash。同一 `windowKey` 一次运行只回退一次；回退绑定上的窗口再消失时直接 `WINDOW_CHANGED`，不再按标题或单窗口重绑。
- **报告**：每个在回退窗口里执行的条目带 `windowFallback: { reason, recordedTitle, actualTitle, actualWindowId }`，状态仍是通过；说明文字只在该 key 的第一条 `message` 出现。`WINDOW_NOT_FOUND` 保留既有 `No window titled ... (its windows: ...)` 前缀，后面追加没有回退的原因。
- **dry-run / 工作台**：dry-run 不打开窗口、不触发回退，只按 `windowFallbackSteps(flow)` 汇总一行提示，工作台直接消费服务端算出的同一个计数；菜单项走菜单表面路径，不计入窗口回退；工作台结果里带回退的条目显示灰色「已自动定位」标记与「记录窗口 → 实际窗口」tooltip，状态不变。

## 里程碑

| 里程碑 | 可验收输出 |
| --- | --- |
| M1 · macOS 最小闭环 | CLI、v1 Schema 和离线 ZIP。TextEdit 录下三步并连续通过十轮保存核对 |
| M2 · 录制与工作台 | 应用筛选、时间线、元素拾取、行为复用与前置条件编辑。用一条录制会话完成整理、撤销和回放 |
| M3 · Windows 兼容与报告上传 | Windows 原生采集桥、同一 v1 流程格式、报告查看及可选幂等上传。本机保留上传失败的 ZIP |

`design/` 保存六份既有原型，供 M2 复用。桌面协议由内建的 `cuekeeper-capture --driver` 实现。

Windows 支持尚未开始；当前产品路径是内建 Swift 驱动。
