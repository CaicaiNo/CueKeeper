# 窗口遍历与“找不到”兜底

元素身份、时序、安全界面和 Web 内容的边界见 [定位边界与排障对照](locator-boundaries.md)。

本文按一次回放从 App 到输入的顺序，列出现有的窗口解析层、每个“找不到”场景的当前行为和兜底方案。原则是：

1. **身份先于标题**：窗口必须属于这次运行绑定的 App 实例；
2. **标题只是提示**：标题消失时可以换窗口，但必须有本步骤自己的证据；
3. **没有证据就停**：不按相似标题、不按列表顺序、不跨 App 猜；
4. **能读就证明，读不到才用物理坐标**：物理兜底必须在记录点落在该 App 的可见窗口内。

## 1. 解析链路

```text
App 运行/实例
  ↓
窗口清单（CGWindowList + NSWorkspace + AX 标题/焦点）
  ↓
按记录标题匹配
  ↓
同标题多窗口 → 本步骤目标/焦点证明
  ↓
标题 0 命中 → only_window / focused / sole_normal / target-proven
  ↓
绑定窗口 → 前台确认 → readiness 两次读取
  ↓
元素目标 / 坐标点击 / 键盘
```

### 1.1 App 身份

`AppIdentitySession` 先用原生 probe 取本次运行绑定的 PID / 启动标记，再用驱动的窗口清单核对：

- probe 里的每个窗口号都必须出现在驱动清单里；
- 驱动返回的 `processInstance` 必须等于绑定实例的 PID；
- 任一不一致 → `APP_AMBIGUOUS` / `APP_NOT_FOUND`，不换实例。

路径固定（`bundle_path`）的流程永远用全局窗口清单核对，**不**退化成“按 bundle id 再找一个实例”。

### 1.2 驱动窗口清单

`cuekeeper-capture --driver` 的 `list-windows`：

1. `CGWindowListCopyWindowInfo(.optionAll)` 取窗口号、PID、bounds、是否 onscreen；
2. 保留 layer **0–3**（普通窗口、sheet、浮动面板/对话框），过滤菜单栏/状态项；
3. `NSWorkspace.frontmostApplication` 给出前台 App；
4. 对每个可见 App 用 AX 补齐标题、`AXMinimized`、`AXFocused`；
5. 只有**系统前台 App** 的 AX `focused` 才算 `isFocused`，后台 App 的 key window 不会冒充前台；
6. 1 秒缓存，避免每次 readiness 都重新走 AX；
7. 每条窗口记录带 `role`（`AXSubrole` 优先：`AXSheet`→`sheet`、`AXDialog`→`dialog`，回退 `AXRole`：`AXSheet`→`sheet`、`AXWindow`→`window`；其它不写）与 `owner_window_number`（仅 `sheet`：宿主 `AXWindow` 的 CGWindow 号，取不到不写）。Node 侧只接受 `window|sheet|dialog`，未知值当作未报（s11）。

## 2. 找不到的场景与兜底

| 场景 | 当前行为 | 兜底 |
| --- | --- | --- |
| App 没运行 | `requireRunning` 失败 | `activate_app` 不负责启动；`launch_app` / `ensure` 负责。`focusAfter` 的 activate 只接受已运行实例 |
| App 有 0 个窗口 | `WINDOW_NOT_FOUND` | `focusAfter` 可激活 App；Finder 侧栏可准备窗口；`launch_app` 的 `ensure(window)` 会轮询窗口出现 |
| 标题被 App 改写（Finder/编辑器/Chrome） | 标题 0 命中 | ① App 只有一扇窗口 → `only_window`；② 只有一扇前台/非最小化窗口 → `focused`/`sole_normal`；③ 多窗口时逐窗证明本步骤目标 → `target-proven` |
| 同标题多窗口 | `AMBIGUOUS_TARGET` | 本步骤目标在哪个窗口唯一 → `target`；目标在多个窗口都有且其中只有一个前台 → `focused`；否则停 |
| 窗口被关闭后重建 | `WINDOW_CHANGED` | 同一 `windowKey` 允许**一次**重新绑定：标题仍唯一，或 App 只剩一扇窗口；第二次不再换 |
| 窗口最小化 | 标题命中仍可绑定；`visible` 过滤会排除它 | `focus-window` 先清 `AXMinimized` 再 `AXRaise`；标题消失且只剩最小化窗口时，选择唯一/前台最小化窗口 |
| 窗口在另一个 Space / 全屏 | CGWindowList 可见，AX 可读 | `focus-window` 的 `NSRunningApplication.activate` + `AXRaise` 切 Space；readiness 再读窗口 |
| 窗口被其他 App 遮挡 | `is_focused=false` | `focusWindow` 激活；`confirmForeground` 读前台，前台被别的窗口抢走则 `FOCUS_INTERRUPTED`，不抢回 |
| 绑定宿主窗**自己的** sheet 持有焦点（`role: 'sheet'`、同 pid / 不冲突的 processInstance、`isFocused: true`、`ownerWindowNumber === 绑定窗号`） | 放行（s11） | `confirmForeground` 在早分支前接受它并把它记为预期前台；sheet 关闭后前台回到宿主窗；hover 的 `requireForeground` 不放行，报 `HOVER_NOT_FOREGROUND`。缺 `owner_window_number`、XPC 面板进程（不同 pid）、`role: 'dialog'`、后台 sheet、旧驱动无 `role` 都不放行（fail-closed） |
| 其它同 App 的 sheet/进度窗口持有焦点 | `FOCUS_INTERRUPTED` | 同 PID/bundle 的窗口最多等 12s，等 sheet 关闭并回到绑定窗口；绝不抢回焦点 |
| sheet / dialog 窗口出现在同标题候选、唯一窗口、`activated` 回退里 | 不进入候选 | `resolveWindow` 先过滤掉 `role: 'sheet' \| 'dialog'` 的窗口，它们绝不参与任何一层绑定或窗口身份候选（s11） |
| 其他 App 抢走焦点 | `FOCUS_INTERRUPTED` | 400ms grace 后停止；报告写入抢焦点窗口的 title/app/bundleId/pid/expectedWindowId/waitedMs |
| 后台 App 标题为空（无屏幕录制授权） | 全局清单标题为空 | 驱动对所有可见 App 用 AX 补标题；Node 侧再用 `listWindows(app)` 给已证明的窗口补标题/焦点 |
| AX 读不到（`ACTION_NOT_SUPPORTED`） | readiness 重试；元素目标最多等 90s | 坐标点击 5s 后，若记录点落在 App 可见窗口 bounds 内，就做一次物理点击并标 `delivered_unverified`；元素目标仍停，不盲点 |
| Sheet / 对话框 / 浮动面板 | 只收 layer 0 | 驱动收 layer 0–3；sheet 在父窗口树里，目标证明直接找 |
| 窗口 Tab 组 | 读当前选中 Tab 的树 | 后续：按 Tab 标题选 AXTab；当前不猜 |
| 安全输入框 / 授权 sheet | 折叠成 `manual_checkpoint` | Swift 自动授权：找 secure 字段、Touch ID 的「使用密码」、AX set-value、点「同意/好」、验证关闭 |
| 菜单 / popover | 右键菜单（无菜单栏路径的 `AXMenuItem`）与 `menu_select`（带菜单栏路径）各走各的；菜单栏可读但 `open_system_surface` 尚未开放 | `menu_select` 读 `snapshot-surface --surface menubar`，逐级按顶层项 → 重读新 ref → 下一级，未展开的项（无 bounds）不按；`MENU_NOT_FOUND` / `MENU_ITEM_NOT_FOUND` / `MENU_ITEM_AMBIGUOUS` 阻塞。Spotlight 等 surface 步骤仍等 HAOC-116 |
| 元素目标树读不到 | `TARGET_NOT_READY` / `INCOMPLETE_TREE` | 重读、窗口重扫；不把元素目标降级成盲坐标。后续：录制时给元素目标存一个 `point` 提示，才能像点一样物理兜底 |
| 记录点不在窗口内 / 窗口移动 | `UNSAFE_POINT` | 不点；坐标型悬停可降级为屏幕点。元素目标用最新 bounds 中心 |
| App 重启 / 新实例 | `WINDOW_CHANGED` / `APP_AMBIGUOUS` | 当前停；后续：同一 App 新实例只允许在标题/目标唯一证明后重绑一次 |
| 窗口 bounds 缺失 | 读不到树 / 坐标不证明 | 用驱动清单的 CGWindow bounds；仍缺失则停 |
| 窗口最大化/缩放动画 | 两次读取不一致 | readiness 等稳定；超时报“仍在变化”，不点击 |

## 3. 明确不做的“兜底”

这些看起来能提高成功率，但会把输入送到错误窗口，保持拒绝：

- **同标题多窗口、没有目标证据**：不按列表第一扇、不按最近使用猜；
- **key / wait 没有元素目标**：不把标题消失的键盘步骤绑到“碰巧在前台”的窗口；
- **元素目标读不到树**：不按最后一次 bounds 或窗口中心盲点；
- **坐标点不在已证明窗口内**：不做屏幕坐标硬点；
- **路径固定流程**：不按 bundle id 退回到另一个 App 实例。

## 4. 本轮补齐

- [x] 驱动全局清单为所有可见 App 补 AX 标题；
- [x] 焦点只取系统前台 App 的 AX key window，后台 App 不冒充；
- [x] 驱动窗口清单纳入 layer 0–3（sheet/面板/对话框）；
- [x] `focus-window` 先清 `AXMinimized` 再 raise；
- [x] Node 侧对已证明的窗口用 `listWindows(app)` 补标题/焦点；
- [x] 坐标点击不可读时，5s 后在可见窗口内物理点击；
- [x] 目标连续两次消失时，放掉 windowKey 缓存并重扫窗口；
- [x] 录制时保留打开 secure 区间的命名按钮点击；
- [x] 同标题多窗口写入候选清单和选择证据（target/focused/activated）；
- [x] 焦点抢占报告写入前台窗口的 title/app/bundleId/pid 和等待时间；
- [x] 同 App sheet 允许等待关闭，其他 App 仍短 grace 失败；
- [x] 工作台拾取器在标题缺失时读焦点窗口。

## 5. 后续

- [ ] Tab 组按标题选 Tab；
- [x] 右键菜单面 `snapshot-surface`（Finder 已真机验证，其他 App 待采样）；
- [x] 菜单栏 `menu_select`（s11：逐级展开、末项按 ref 按下；旧 `surface_press{app_menu_bar, menu_item}` 按同一逻辑回放）；Dock / Spotlight 的 `surface_press` 仍未开放；
- [x] sheet 内元素按宿主窗 scope + 含 `sheet` 段路径定位；sheet 前景放行 `confirmForeground`（s11）；
- [ ] 元素目标录制时附带 `point` 提示，树读不到时可物理兜底；
- [ ] App 新实例的一次重绑；
- [x] 截图断言（ScreenCaptureKit；驱动 `screenshot` 已实现，需屏幕录制授权）；

## 6. 真机采样：文件面板与 Web 内容（2026-12-08）

在一台 macOS 26 / arm64 机器上，用内置驱动对 TextEdit 的打开面板、Safari 与 Chrome 的本地页面做了只读采样。

### 文件面板

- **同一块面板有两份窗口记录**：宿主 App 的 sheet（TextEdit 窗口列表里的 `打开`，`visible: true`、`focused: true`）和 `com.apple.appkit.xpc.openAndSavePanelService` 的独立窗口（`visible: false`、标题为空）。两份的 AX 树都完整可读。
- **按 ref 操作必须落在宿主 sheet 上**：在 XPC 窗口的树上按 `取消` 返回 `delivered_verified`，但面板没有关闭；改用宿主 sheet 上的同名 ref，面板关闭、TextEdit 回到前台。XPC 窗口的元素是代理，送达状态不能当结果。
- **XPC 服务的 bundle id 不唯一**：同一台机器上每个用到面板的 App 都有一个实例（采样时同时存在 TextEdit、Typora、企业微信三个），只按 bundle id 绑窗会歧义。录制与回放应绑宿主 App 的 sheet，而不是这个服务进程。
- **面板文件名行是 `textfield`**：`name` 为空、`value` 是文件名；按名称定位行不通，需要 value 桥或坐标。`取消` / `打开` 是具名按钮，`打开` 在未选中文件前是 disabled。
- 关闭面板后，XPC 服务的窗口记录仍以 `visible: false` 留在全局清单里；窗口存在性断言不能把它们当成还开着。

### Web 内容

- **Safari 的 web 内容晚一拍**：第一次 `snapshot` 只读到浏览器 chrome（工具栏、智能搜索栏），约 0.8 s 后的第二次读取才出现 `webarea` 与页面内的 heading / textfield / button / link / checkbox。取值前的就绪重读与录制侧的焦点迟滞处理是必要的。
- **Safari 的两个系统横幅**：打开本地页时会出现「设为默认浏览器」横幅；Chrome 首次打开非中文页会弹「翻译此页？」独立窗口。两者都会抢焦点并出现在窗口清单里，流程录制时应先关掉或忽略。
- **Chrome 窗口标题带后缀**：`list-windows` 的标题是 `CK Web Sample - Google Chrome`，页面标题是 `CK Web Sample`；按录制标题精确匹配时要注意这个差异。
- **页面内元素按 ref 可点**：Safari 与 Chrome 的页内 `textfield` / `button` / `link` / `checkbox` 都有稳定的 role+name，`semantic-click` 返回 `delivered_verified`，点击 `Go` 后页面文本确实更新为 `CLICKED …`。
- **ASCII 文本输入需要真实键码**：只发 `virtualKey 0` + Unicode 字符串时，Safari 与 Chrome 的 WebContent 都不接收（TextEdit 等原生文本视图可以）。驱动现在把 ASCII 字符（含大写与 Shift 符号）转成键码逐个按下，中文等非 ASCII 仍走 Unicode 事件；采样中 `hello` 已在两个浏览器里成功输入，非 ASCII 文本输入仍未验证。
- **web 文本控件的 AX value 不暴露**：输入后 `textfield.value` 仍为空，不能用值回读证明输入成功；验证应依赖页面的可见结果（例如按钮点击后的文本）。
