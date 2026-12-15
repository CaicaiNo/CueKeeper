# s11 菜单动作录制/回放设计（范围与设计）

> 状态：待独立审查。本文件只出范围与设计，不改产品代码。
> 分支：`CaicaiNo/ck-s11-menu-design`，基于 `origin/main` `1a0805e`（含 #44/#45/#46/#47）。

## 1. 目标与问题

s11 原 11 步路径里有一「用菜单 File → Open Folder 打开对话框」的步骤。当前缺口有三：

1. **录制侧不记录菜单动作**。全局录制器的点击路径在命中 `AXMenuItem` 时把它当成普通点击：`menuItemIdentity()` 已经能识别菜单项（`recorder.swift:649`），并给出 `role=AXMenuItem`、`name`，但 `GlobalRecording.onClick` 只接受 `event.decision === 'record' | 'navigate'`，而 `clickProvesOwnWindow`（`record-v2.ts:1286`）明确把 `menuitem/menubaritem/menu/menubar` 排除在窗口恢复之外——菜单项点击既不能进入普通 `click` 步骤（树里没有这个目标），也不能导航。结果：菜单点击要么被当成 `CAPTURE_SCOPE_UNVERIFIED` gap，要么（同窗口时）变成需要人工修的坐标/无效步骤，录制流水里没有可回放的菜单动作。
2. **回放侧不支持菜单栏动作**。`run-v2.ts:2455` 的 `open_system_surface` / `surface_press` 直接抛 `SURFACE_UNSUPPORTED`；驱动的 `snapshotSurface('menubar')` 已经存在（`Accessibility.swift:313`），但 `menu_item` 路径（`{ kind: 'menu_item', path: [...] }`）从未被录制或回放走通。s11 中「打开对话框」那一步缺失，后续对话框内点击自然找不到窗口（`WINDOW_NOT_FOUND`）。
3. **已安装 capture 助手把 NSOpenPanel 的 AXSheet 折叠进宿主窗**，sheet 内的指针点击被判成 `CAPTURE_SCOPE_UNVERIFIED` gap，且第 1 步之前的 gap 被当作启动噪声丢弃（`record-v2.ts:1166` 的 `startupDropped`）。

目标：让「菜单栏点击 / 菜单项选择」成为 flow 中可录制、可回放、可编辑的一类步骤，使 s11 的「File → Open Folder」打开 NSOpenPanel/AXSheet 并能在 sheet 内继续录制/回放；同时让 sheet 内点击不再被误判为 scope gap，dry-run 对已确认的 point click 不再报 `UNSAFE_POINT`。

## 2. 设计决策（范围）

### 2.1 Flow v2 契约：新增 `menu_select` 步骤，不新增顶层版本

**决策**：在 `flow-v2` 的 `step` 联合里新增一种步骤 `kind: 'menu_select'`，**不**把 `version` 升到 3。理由：

- flow v2 已经是「全局录制契约」，步骤种类一直是可加性的（`gap`、`shell`、`hover`、`manual_checkpoint` 都是在 v2 内追加的）。`parseFlowV2` 用闭环 `flowV2Check` 做 `additionalProperties: false`，旧 flow 文件不含新 kind，结构校验不受影响；新代码读旧 flow 必须继续工作。
- 升到 v3 会让 `isFlowV2` / `parseFlowDocument` / `cli.ts` / `workbench` / `templates` / `wait-candidates` 等所有 `version === 2` 判定分叉，且旧工作台读新 flow 会直接拒绝。加 kind 是同一个 v2 契约的增量演进。

**schema 新增（`shared/src/contracts-v2.ts`）**：

```ts
const menuPath = T.Array(label, { minItems: 1, maxItems: 4 }); // ["File", "Open Folder"]
const menuSelectStep = object({
  ...stepBase,
  kind: T.Literal('menu_select'),
  // 菜单栏属于 app；实际按键发生在 app 的 menu bar 上，不需要 window 绑定。
  // 但保持 `app` 必填，让“哪个 App 的菜单栏”永远有唯一答案。
  scope: object({ kind: T.Literal('app'), app: bundleId }),
  menuPath,
  // 可选：录制时命中的 AXMenuItem 的 role/name/identifier 拼写，用于回放时
  // 在同名菜单项间做唯一性/可见性判定；缺省按 menuPath 末项名匹配。
  name: T.Optional(T.String({ maxLength: 256 })),
  identifier: T.Optional(T.String({ maxLength: 512 })),
  itemRole: T.Optional(T.Literal('menuitem')), // 仅保留 AXMenuItem 语义，当前固定
});
```

说明：

- `menuPath` 是**从菜单栏顶层到菜单项的选择路径**（顶层菜单名 + 子菜单项名），最多 4 层（顶层 + 3 层子菜单），与既有 `menuItem` 的 `path: label[] (maxItems 8)` 语义一致但更严格；`menuPath` 末项即被选择的菜单项名。
- 菜单项名称在本地化/动态状态下可能变化（例如带快捷键后缀或动态勾选），因此 `name`/`identifier` 只作为定位提示，回放优先按 `menuPath` 逐级匹配，再按 `name` 精确匹配末项。
- 不把菜单项做成 `surface_press { selector: { kind: 'menu_item' } }` 的原因是：`surface_press` 的 scope 是 `surface`（含 `app_menu_bar`/`app_context_menu`），语义是「系统 surface 上的选择」；而本设计录制的菜单栏动作需要一个明确的 `app` 作用域，且要携带菜单栏路径，故新建 `menu_select` 步骤，与 `surface_press` 的 `menu_item` 选择器在文档上注明前者是录制入口、后者保留给系统 surface 手动编排。**避免两套并存导致歧义**：`surface_press` 的 `menu_item` 选择器在本设计中保留 schema 但标记为 deprecated（实现阶段决定是否在校验里拒绝 `app_menu_bar` + `menu_item` 组合，或接受它作为 `menu_select` 的等价写法）；推荐实现时直接把 `surface_press` + `app_menu_bar` + `menu_item` 规范化为 `menu_select`，`parseFlowV2` 接受两者、生成器只产出 `menu_select`。
- `entryKind`（report-v2 的 `entry.kind`）追加 `T.Literal('menu_select')`，`reportV2Check` 接受。
- 新错误码 `MENU_NOT_FOUND`、`MENU_ITEM_NOT_FOUND`、`MENU_ITEM_AMBIGUOUS`（复用现有 `Fault` 体系，`shared/src/contracts.ts` 的 `errorCode` 列表与 `client/src/viewer.ts`/`workbench-batch.ts` 的错误分类补充），不新增 gap code。
- `planFlowV2` / `describePlannedStep` 补充 `menu_select` 的 scope 描述（`app`）。

**旧 flow 兼容**：

- 旧 flow 中不含 `menu_select`，解析、哈希、dry-run、回放完全不变；`hashFlowV2` 对旧文档的 canonical JSON 不变。
- 新 flow 里出现 `menu_select` 时，**旧版本客户端**（不识别该 kind）会在 `flowV2Check` 报 schema mismatch——这是闭环契约的预期：文档注明「含 `menu_select` 的 flow 需要与录制器同版本或更新的 CueKeeper」，不尝试在旧客户端做未知步骤降级。
- 录制器只在新录制（录制时捕获到菜单栏点击）写 `menu_select`；手工编辑/旧录制回放不受影响。
- `examples/*.flow.json` 与 `schemas/flow-v2.schema.json` 由 `scripts/schemas.mjs --write` 重新生成，`npm run build` 的 schema drift 检查覆盖。

### 2.2 菜单动作的录制（native + TS）

**原生侧（`client/native/recorder.swift`、`recording-pointer.swift`）**：

- `recorder.swift` 已有 `menuItemIdentity(hit)`：命中链上找到 `AXMenuItem` 时返回 `PointerIdentity(role: "AXMenuItem", name: pointerName(...))`；`pointerEvidence()` 在命中菜单项时走 `menuAction` 分支，并用 `menuScopeWindow(pid:title:)` 取 app 主窗/焦点窗作为 `windowNumber`。
- **扩展**：`menuItemIdentity` 除了返回 `PointerIdentity(role:name:)`，再向上收集**菜单路径** `menuPath: [String]`：从该 `AXMenuItem` 沿 `AXParent` 上行，遇到 `AXMenuItem` / `AXMenu` / `AXMenuBarItem` 逐级取 `AXTitle`（或 `AXDescription`），直到 `AXMenuBar`。产出形如 `["File", "Open Folder"]` 的路径（顶层 `AXMenuBarItem` 标题 → 各级子菜单项标题）。最多采集 4 层，超过则截断并标记 `menuPathTruncated: true`（TS 侧将其降级为 gap 或只保留前 4 层，见下）。
- 每个菜单项点击事件在 `owner` 上增加字段：`owner.menuPath: string[]`、`owner.menuRole: "AXMenuItem"`（保留既有 `role`/`name`），以及 `menuPathTruncated`。协议 `CaptureOwner`（`client/src/capture-protocol.ts`）同步加字段，`parseCaptureEvent` 校验为字符串数组（≤ 8 项、每项 ≤ 256）。
- 菜单栏顶层 `AXMenuBarItem` 的点击：菜单栏点击本身只打开菜单，不是要回放的终态动作；**不单独录制**为步骤（录制时它表现为一个打开菜单的 `AXMenuBarItem` 命中）。当后续 `AXMenuItem` 被选中时，产出一条 `menu_select`，其 `menuPath` 的第一项就是刚刚被打开的那个 `AXMenuBarItem` 的标题——无需额外事件，因为 `menuItemIdentity` 沿父链能读到 `AXMenuBarItem`。
- 若一次点击命中的是 `AXMenuBarItem` 而没有后续菜单项（用户只打开又关闭了菜单），不产步骤，也不产 gap（它是导航性动作，没有终态效果）。这是现有 `menuAction` 语义的缩小：`menuAction` 只在命中 `AXMenuItem` 时置真。
- `decision`：菜单项点击在原生侧继续返回 `record`（`recording-pointer.swift:245` 的 `menuAction && targetMatches && axOwnerMatches == true`）。TS 侧不再把它当普通 `click` 处理。

**TS 侧（`client/src/record-v2.ts`）**：

- `onClick` 在 `bindingFor(event)` 之前/之后识别 `owner.role === 'AXMenuItem'`（或 `owner.menuPath` 存在）：
  - 不进入普通 `recordClick`，不为此拉开 `binding`；直接生成 `menu_select` 步骤：
    ```json
    { "id": "s3", "atMs": 1200, "kind": "menu_select", "scope": { "kind": "app", "app": "com.apple.finder" }, "menuPath": ["File", "Open Folder"], "name": "Open Folder" }
    ```
  - `scope.app` 取 `owner.app`；若 `owner.app` 缺失或属于排除列表，沿用现有「无 app 的点击」策略（第一条前丢弃、其后 warning，不产 gap）。
  - `menuPath` 必须存在且每项非空；`menuPathTruncated` 为真或路径长度 < 2（只有菜单栏项、没有子项）时不产步骤，走既有 `CLICK_OUTSIDE_WINDOW` 警告或上下文里的 gap 规则。
  - **焦点代数**：菜单点击不改变 `focusGeneration` / `current` / `ownedGeneration`。因为菜单项点击发生在菜单栏（另一个 Quartz window），焦点仍在原 app 的主窗；现有 `noteFocus` 只在 app/window 变化时推进代数。TS 侧在 `menu_select` 记录后**不**调用 `claim`/`ensureScope`，后续步骤的 window scope 保持打开菜单前的那扇窗口。这与 #46/#47 的窗口绑定不冲突：`menu_select` 步骤不带 `windowKey`，不占用 `bindings` 表。
  - **gap 关系**：`menu_select` 不产生 `CAPTURE_SCOPE_UNVERIFIED`。若原生侧明确给了 `decision: gap`（例如 `axOwnerMatches == false`），则按普通 gap 处理，不产 `menu_select`。若菜单项点击发生在某个 window 的 pending gap click 等待期间，先 flush pending（与现有 `if (this.pendingGapClick)` 逻辑一致），再记录 `menu_select`。
  - 首步前（`!this.steps.length`）的 `menu_select` **不再适用 startupDropped**：菜单项选择有明确 `menuPath` 与 app，是可回放的；只有「无 app / 无 menuPath」的点击才作为启动噪声丢弃。这修正了原问题里「第 1 步前的 gap 被当启动噪声丢弃」中属于菜单的那一类（见 2.3）。
- 录制输出：`menu_select` 参与 `atMs` 时间线、`flow.inputs` 无关、`intents` 无影响；`workbench-record.ts` 的步骤计数/摘要增加该 kind。

### 2.3 sheet（NSOpenPanel / AXSheet）内点击的 gap 判定

**现状根因**：

- 原生侧 `focusedWindowInfo()`（`recorder.swift:325`）对 `AXSheet` 调用 `isTransientSurface`，然后用 `owningWindow` 取宿主 `AXWindow`，把焦点表面折叠成宿主窗的 `windowNumber`（`FocusEvidence.isTransientSurface`：`role == "AXSheet"` 视为 transient）。这是**有意**的：sheet 不是可回放的独立窗口，而是宿主窗的一部分（`docs/window-resolution.md` 第 6 节：文件面板在任何 App 中都是宿主 App 的 sheet；XPC 服务的独立窗口不可作为绑定目标）。
- 折叠后，sheet 内控件的 AX 父链是 `AXWindow → AXSheet → ...`，其 `AXWindow` 祖先仍是宿主窗（`owningWindow` 从 `AXSheet` 上溯到宿主 `AXWindow`），所以「折叠」在 AX 树层面是正确的：**sheet 内容就在宿主窗的树里**。
- 但 `pointerEvidence()` 的判定使用 `stackWindow = target.window`（Quartz 命中窗口，点击的点落在 sheet 上时是 sheet 自己的 CGWindow，不是宿主窗的），并且 `isFocused = stackWindow == focusWindowNumber`。`focusWindowNumber` 被折叠成宿主窗号，`stackWindow` 是 sheet 的 CGWindow 号 → `isFocused == false`。`targetMatches` 用 `eventWindow` / `liveWindow` 的 owner pid 与 `destination` 比对；`owner.app` 相同，但 `axOwnerMatches` 的命中元素 pid 等于 sheet 所属进程（同一宿主 app），而 `stackPid` 仍是 sheet window 的 owner pid（同一进程）——所以 `targetMatches` 为真，但 `isFocused` 为假；`fields(forClick:)` 落到 `gap` + `CAPTURE_SCOPE_UNVERIFIED`（`recording-pointer.swift:263`）。这就是 sheet 内点击成 gap 的直接原因。
- 另一个分支：`GlobalPointerEvidence.activationRoles`（`recording-pointer.swift:191`）里列了 `AXSheet`，但那是「点击只激活后台窗」的 `navigate` 条件（`!isFocused && axOwnerMatches == true && forClick && pressable == false && activationRoles.contains(role)`），sheet 并不是后台窗。

**方案（保持折叠：sheet 仍是宿主窗的一部分；补上「命中表面归属」证明；焦点代数不变）**：

选型：**A. 原生「命中表面归属」判定**，而不是 B. 把 sheet 的 CGWindow 号并入 focusWindowNumber 或把 sheet 当独立窗口。

- 在原生侧 `pointerEvidence()` 计算 `isFocused` 时，除了 `stackWindow == focusWindowNumber`，增加一条等价证明：**命中表面是焦点表面的子表面**。具体：
  - `focusedWindowInfo()` 额外返回 `FocusedWindow.sheetNumbers: Set<Int>`：若 `reported` 是 `AXSheet`（或 `AXDialog` 且挂在宿主窗下），用与 `windowNumber(for:)` 相同的「AX 位置/尺寸匹配 CGWindow layer 0（或 sheet 层）」方式，解析 sheet 自己的 CGWindow 号（它就在窗口列表里，和宿主窗同等可读；采样里 sheet 是 `visible: true, focused: true` 的 CGWindow）。若解析不到任何 sheet 窗口号，集合为空，行为完全不变（保守）。
  - `noteFocus` 记录 `focusSheetNumbers`，随 `focusWindowNumber` 一起更新/清理（app/window 切换时清空）。
  - `pointerEvidence()`：`let onFocusedSurface = stackWindow != nil && (stackWindow == focusWindowNumber || focusSheetNumbers.contains(stackWindow!)) && stackPid == focusPid`；`isFocused = onFocusedSurface`。
- 为什么不在 TS 侧改 `CAPTURE_SCOPE_UNVERIFIED`：TS 端的 gap 判定重新检查 `event.owner` 的 app/pid/windowNumber 和 `bindings`；sheet 点击的 `owner.windowNumber` 已经是宿主窗号（`menuScopeWindow` 之外的普通路径由 `focusWindowNumber`/折叠产生），TS 侧如果仅凭 `owner.windowNumber === binding.windowNumber` 放行，会把「sheet 是独立窗口」与「sheet 在宿主窗树内」混在一起，且无法验证 `stackWindow` 归属。原生侧直接给出 `isFocused` 证明更准确，TS 现有 `clickProvesOwnWindow`/`recordClick` 对 `decision: record` 的普通路径无需特殊分支。
- **焦点代数**：`focusGeneration` 只在 `noteFocus` 的 `changed` 为真（pid/app/windowNumber 变化）时推进；sheet 出现不改变宿主窗号（折叠），所以代数不推进，sheet 内点击携带的 `focusGeneration` 与宿主窗一致。这满足「保持焦点代数正确」。sheet 关闭后回到宿主窗，同一代数；如果用户切到其他 App 再回来，代数照常推进。
- **不折叠选项（备选）**：把 `AXSheet` 当作独立 `FocusedWindow`、给它自己的 `windowNumber` 与 `windowKey`。代价是 flow 中会出现一个「NSOpenPanel 标题」的窗口键，而 sheet 在不同 App/不同面板标题不稳定（文件面板无稳定标题、且 XPC 代理窗口的 ref 不可靠，`docs/window-resolution.md` 第 6 节已明确「应绑宿主 App 的 sheet，而不是 XPC 服务进程」），回放侧还要多做一次「sheet 窗口 → 宿主窗口」的特殊解析，并且 #46 的 recorded window number / same-title 锁定会把 sheet 号当作窗口身份（sheet 关闭号即失效）。**不采用**。sheet 仍是宿主窗的一部分，录制与回放都通过宿主窗的 AX 树访问 sheet 内元素（`AXSheet` 节点在宿主窗树的子节点里）。
- **回放侧配合**：
  - 驱动 `AXSession.findWindow`/`snapshot` 在宿主窗树上包含 `AXSheet` 子节点（`node()` 全量遍历，`normalizedRole("AXSheet") == "sheet"`）。对 sheet 内元素定位（2.4）使用宿主窗 tree 的 `sheet` 子树。
  - `scope.ts` 的 foreground 检查（**必然配套改动**）：同 app 的 sheet 持有 key focus 时，驱动 `list-windows` 会把 sheet 自己列为 `is_focused: true`（`Driver.swift:203` 的 `axFocused`；`windowRecords` 的 layer 0–3 已收录 sheet）。`observedForeground` 因此是 sheet 的 `w-<sheet号>` 而不是绑定的宿主窗，`confirmForeground` 进入 `sameApp` 等待分支，12s 后报 `FOCUS_INTERRUPTED`（`scope.ts:940-954`）。s11 回放在「Open Folder」之后要在打开的 sheet 里继续操作（在 sheet 内点、输入、按键），所以 `confirmForeground`（以及 hover 的 `requireForeground`）必须接受「绑定宿主窗 + 同 pid 的 sheet 持有前景」。证据来自驱动：`list-windows` 为每个窗口附带 `role`（`window` / `sheet` / `dialog`），见 2.4 B。
- **首步前 gap**：`record-v2.ts:1166` 的 startupDropped 只针对「无名、无窗口、不可回放」的启动噪声。sheet 内点击修复后不再成 gap；菜单项点击走 `menu_select` 不成 gap；其余首步前 gap 继续丢弃。**不改** startupDropped 的去噪语义，只在注释里明确 `menu_select` 走的是 app 作用域而非 window binding。

### 2.4 回放侧：菜单选择与 sheet 内元素定位

**A. `menu_select` 回放（`client/src/run-v2.ts` 新 `menuSelectStep`）**：

流程：

1. 确保 `scope.app` 运行（复用现有 app 身份/运行校验；不启动 App，`launch_app` 负责）。
2. 把该 App 激活到前台：复用 `dispatch` 里 `activate_app` 的实现（`requireRunningApp` + 激活，菜单栏需要 App 为 frontmost；已在前台则无副作用）。
3. 读取菜单栏：`desktop.snapshotSurface('menubar', { app: scope.app })`（驱动 `Accessibility.swift:313` 已实现：`AXMenuBar` 根，`node()` 遍历其子树）。对 `menuPath` 逐级匹配：
   - 顶层：`menubaritem` 角色、名称等于 `menuPath[0]`，唯一；
   - 第 2 层起：在已选中的节点的 `menu` 子节点下递归找 `menuitem`，名称等于 `menuPath[i]`；子菜单递归最多 4 层；
   - 末项名称与 `name`（若提供）或 `menuPath.at(-1)` 比对；同名多个时优先 `bounds` 存在且面积 > 0 的可见项（`menuStep` 已有同样的可见性规则），仍不唯一 → `MENU_ITEM_AMBIGUOUS`。
   - **真机确认点**：未展开子菜单的 `AXMenuItem` 是否出现在 `AXMenuBar` 树里、是否带 bounds（`docs/window-resolution.md` 第 5 节记录 Finder 右键菜单里未展开子菜单项没有 bounds）。若读不到未展开项，则采用「逐级展开」：先 `snapshotSurface('menubar')` 找顶层项 → 物理点击顶层菜单打开 → 等 200–300ms → 再读 menubar 树（此时菜单已展开，子菜单项可见）→ 继续下一级，直到末项出现再按。实现时先做「直读」，直读找不到时改走逐级展开；两者都在同一次 `snapshotSurface('menubar')` 的 ref 生命周期内（驱动每次 surface 调用会重置 ref 表，因此每级展开后重读并以最新 ref 按末项）。
4. 按下：`desktop.click(menuItem.ref)`（驱动的 `click` 先 `AXPress`，失败才物理点 bounds 中心；物理点前提是菜单已展开——未展开时先按第 3 步展开到末项可见，再点）。`AXPress` 成功 → `delivery: 'delivered_verified'`；仅物理按下 → `'delivered_unverified'`。
5. 失败处理：`menubar` surface 读不到（`ELEMENT_NOT_FOUND` / `WINDOW_APP_NOT_FOUND`）或顶层项不存在 → `MENU_NOT_FOUND`；菜单路径中某一级找不到 → `MENU_ITEM_NOT_FOUND`；同级多个不可区分 → `MENU_ITEM_AMBIGUOUS`。**不盲点坐标**：只有驱动已读出带 bounds 的菜单项才允许物理回退。
6. 验证：`menu_select` 不硬编码「必须出现对话框」；后续步骤（sheet 内元素/点击）的 readiness 与 `confirmForeground`（见 B）自然等待并接受 sheet。`menu_select` 结束后不改变 `expectedForeground` 为 sheet，仍以宿主窗或激活 app 为准。
7. 语义校验（`shared/src/flow-v2.ts`）：
   - `scope.kind` 必须是 `app`（schema 已限制）；`menuPath` 非空、每项非空、去重后不允许相邻重复；
   - `state.apps.add(scope.app)`（供 `appPaths`/`flowApps` 校验；`flowApps` 里 `menu_select` 走 `scope.kind === 'app'` 分支即可）；
   - `manual_checkpoint`：`system_dialog` checkpoint 的 trigger 增加 `menu_select`；此时 trigger 的 `scope` 是 app，放宽「trigger 必须与 checkpoint 同 windowScope」的检查：当 `trigger.kind === 'menu_select'` 时要求 `trigger.scope.app === step.scope.app`（不比较 windowKey）；`click`/`key` trigger 的旧规则不变。
8. `report-v2`：`entry.kind` 允许 `menu_select`；`entry.scope` 是 app scope；`entry.code` 记录上述错误码；`entry.message` 记录选中的路径与交付方式。`workbench` 时间线（`client/workbench/app.js` 的 `KIND_TONES`/步骤标签/编辑表单）为 `menu_select` 增加展示（菜单路径），编辑允许改 `menuPath`/`scope.app`，不可改成 window 目标。

**B. sheet 内元素定位**：

- sheet 在宿主窗口的 AX 树里是一个 `sheet` 节点（`Accessibility.swift:90` 的 `normalizedRole("Sheet") == "sheet"`）。因此任何 sheet 内元素（例如 `Open Folder` 对话框中的 `button "打开"`、`textfield`、`outline`/`row`）都可以用**宿主窗 scope + 元素 locator** 正常定位：`resolve()` 在宿主窗 snapshot 的整棵树里找 `sheet` 子树下的控件。
- locator 路径：录制器 `axPath()` 从被点元素向上走到 `AXWindow` 停止，路径包含 `sheet` 段（`window → sheet → ... → button`）。所以录制产出的 `path` 天然带 `sheet`；回放按 `role+name` 先行，`path` 作 tie-breaker（`locator.ts` 的既有策略），不受影响。
- 同名冲突：宿主窗自身可能有同名控件（例如工具栏「打开」与 sheet 内「打开」）。若 `path` 带 `sheet` 段，`locator.ts` 的 `path` 策略已把它区分出来；为让 `role+name` 唯一时的 `exact` 策略不误判为歧义，在 `resolve` 的候选筛选里加一条：目标 locator 的 `path` 包含 `sheet` 时，只考虑位于该 `sheet` 子树内的候选（不影响无 `sheet` 的既有 locator）。**不改** `locator.ts` 对外契约与策略枚举。
- 对话框打开后的等待：`menu_select` 之后的第一步在宿主窗 readiness 阶段读取 snapshot；sheet 可能动画未落定，驱动 `node()` 读到 `sheet` 子树不完整时，现有 `INCOMPLETE_TREE` / `TARGET_NOT_READY` 重试路径覆盖（readiness 两次读取 + 稳定证明）。**与 #46 的配合**：绑定窗在 `menu_select` 前后没有变化（同一宿主 windowKey），所以 #46 的 recorded window number/pid 锁定继续指向宿主窗，不需要为 sheet 重新绑定。**与 #47 的配合**：path 仍是 window-rooted（`window → sheet → ...`），`RecordedPath.rooted` 只在 `AXWindow` 停止，sheet 在 `AXWindow` 之下，路径完整；#47 的旧截断路径解析（无 `sheet` 段）不受影响。
- **`confirmForeground` 的 sheet 放行**（2.3 的必然配套）：
  - 驱动侧：`axWindowInfo`（`Accessibility.swift:164`）遍历 `AXWindows` 时为每个窗口附带 `role`：取 `kAXRoleAttribute` / `kAXSubroleAttribute` 归一（`AXWindow`→`window`，`AXSheet`/subrole `AXSheet`→`sheet`，`AXDialog`→`dialog`）；`windowRecords`/`windowInventory`（`Driver.swift`）把 `role`（及可选 `ownerWindowNumber`：sheet 窗口的 owning AXWindow 号，由 `AXWindow` 属性或父链得到）写进 `WindowInfo`（`client/src/desktop.ts` 增加可选 `role?: 'window' | 'sheet' | 'dialog'`；旧驱动缺该字段时按原逻辑）。**注意**：`axWindowInfo` 只遍历 app 的 `kAXWindowsAttribute`；若 NSOpenPanel 的 AXSheet 不出现在宿主 app 的 `AXWindows`（文件面板 XPC 场景），`role` 证据会缺失——届时以「同 pid + 标题为空或等于宿主窗 + 属于该 app 的 layer 0–3 窗口」作为退化的 sheet 证据，并记录该退化路径；真机采样确认后定稿。
  - `scope.ts` 的 `confirmForeground`：在 `sameApp` 分支里，若 `focused.pid === binding.pid` 且 `focused.role === 'sheet' || focused.role === 'dialog'`（有 `ownerWindowNumber` 时还要求 `ownerWindowNumber === binding.windowNumber`），则视为绑定宿主窗的前景（`this.expectForeground(focused.id)` 并继续，不等待、不抛 `FOCUS_INTERRUPTED`）。同 app 的**普通**另一扇窗仍按原 12s 等待/中断（不抢回）。Installer 的既有特例保留。
  - `requireForeground`（hover）：允许 `focused.id === binding.windowId`，或 `focused.pid === binding.pid && (focused.role === 'sheet' || focused.role === 'dialog')`（与 2.3 折叠语义一致，hover 只读不聚焦）。
  - `focusWindow`/`this.focus(binding)` 在 sheet 持有焦点时把宿主窗 raise 不应关闭 sheet；恢复前台后重新读 `observedForeground`，sheet 仍持焦时上述放行覆盖。
- 回放中对 sheet 内点 / 按键 / 输入：都是普通 window scope 步骤（宿主窗），`clickPoint` 的 `hitTestPoint` 会返回 `inside`（AX 命中链向上经过 `AXSheet` 到宿主 `AXWindow`，`hitTest` 比较父链 `CFEqual(node, window)` 已覆盖 sheet）——**驱动 `Accessibility.swift:414` 的 `hitTest` 已经遍历父链到绑定窗，sheet 内命中会 `inside: true`**，无需改。

### 2.5 dry-run 对已确认 point click 不再报 `UNSAFE_POINT`

**现状**：`dryRunFlowV2`（`shared/src/flow-v2.ts:473`）对所有 `click.target.kind === 'point'` 报 `blocked/UNSAFE_POINT`；`pointTargetSteps()`（`:408`）用于统计；workbench 时间线对 point 目标显示「需确认」chip（`client/workbench/app.js:76`）。目前 flow 契约里**没有**「已确认 point」字段——这是本设计要加的。

**判据设计**：

- **新增可选字段**（不改变既有 `point` target 含义）：
  ```ts
  const pointTarget = object({
    kind: T.Literal('point'),
    point: clickPoint,
    // 操作者在工作台确认过这个坐标目标：确认记录写在这里，而不是全局开关。
    confirmed: T.Optional(object({
      by: T.Union([T.Literal('operator')]),
      at: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' }),
      // 确认识别的哈希：确认时宿主窗的录制身份（#46）与元素树的标识，
      // 任何窗口身份/坐标/scope 变更都会让确认失效（见下）。
      flowStepScope: T.String({ pattern: '^[a-f0-9]{64}$' }),
    })),
  });
  ```
  采用字段 `confirmed` 而非裸布尔：带确认者与时间，便于审计与 workbench 显示；`by` 目前只允许 `operator`，为将来 `auto` 留位但不开放。
- **确认有效（dry-run 通过）的判据**，全部满足才不再报 `UNSAFE_POINT`：
  1. `confirmed` 存在且结构合法；
  2. 确认哈希 `flowStepScope` 等于当前步骤的「身份摘要」：对 `{ scope (含 windowNumber/pid/windowTitle), point, button, count }` 做 canonical JSON 的 sha256（或复用 `hashFlowV2` 的 canonicalJson）。任何一项变化（窗口身份被编辑、坐标变化、按钮/次数变化）都使确认失效，回到 `blocked/UNSAFE_POINT`；
  3. 该步骤之前的 flow 没有被编辑过导致它指向不同窗口上下文（由 2 覆盖：scope 变了哈希就变）；
  4. 仍然执行 `pointTargetSteps` 的统计时把「未确认」与「已确认」分开：`pointClicks`（总数）保持兼容，新增 `confirmedPointClicks`；MCP `cuekeeper_dry_run_flow` 输出可带 `confirmed: true`。
- **dry-run 输出**：已确认 point click 的 entry 返回 `status: 'resolved'`，`message` 说明「坐标目标已由操作者确认（by/at）；实时回放按窗口内坐标点击，窗口移动后可能失准」；不增加新 code（避免 report-v2 枚举扩展面；若审查要求可追溯，可加 `confirmedPoint: true` 到 entry 或 message 内）。`dryRunFlowV2` 的整份报告 `status` 在无其它 blocked 时为 `passed`。
- **实时回放配合**：`run-v2.ts` 的 point click 路径（`:2253`）目前只校验 `contains(snapshot.tree.bounds, point)`，以及 fallback 时的 `hitTest`；已确认 point 与未确认 point 的实时回放行为**相同**（本设计不改实时回放的严格性），确认只影响 dry-run 门禁与 workbench 的「需确认」提示。
- **workbench 交互**：对 point target 的「需确认」chip 在已确认步骤变成「已确认」chip（`pointConfirmChip` 依据 `target.confirmed` 有效且哈希匹配给出 `已确认`/`需确认`）；新增「确认坐标目标」操作（`workbench-edit.ts` 的 `StepPatch` 加 `confirmPoint: true` 或独立 op `{ kind: 'confirm_point', id }`），由 `workbench-edit` 计算哈希写入 `target.confirmed`；编辑 point/scope 的已有 op 会清掉 `confirmed`（或让哈希校验自动失效，两者都做：编辑时清空，解析时校验）。**安全约束**：确认仅对 `kind: 'click'` 的 point；`secure: true` 的坐标点击不走 `confirmed` 门禁（其已有 `securePointClick` 专用校验）；hover 不使用。
- **影响面**：`shared/src/contracts-v2.ts`（pointTarget 加 `confirmed`）、`shared/src/flow-v2.ts`（`pointTargetSteps` 加保留/过滤、`dryRunFlowV2` 判据、`describePlannedStep`）、`schemas/flow-v2.schema.json` 重新生成、`client/workbench/app.js`、`client/workbench/model.js`、`client/src/workbench-edit.ts`、`client/src/workbench.ts`（确认操作 API）、测试。

## 3. 与 #46 / #47 的配合

| 主题 | 本设计行为 | 配合点 |
| --- | --- | --- |
| #46 window identity/lock | `menu_select` 是 app scope，不占用 windowKey、不写 recorded window number；sheet 折叠在宿主窗内，宿主窗的 `windowNumber/pid/bounds/observedTitle` 在录制时照旧写入相邻的 sheet 内元素步骤的 `scope` | 回放时 sheet 内步骤仍按宿主窗 recorded window number 锁定（同一宿主窗），sheet 关闭/重开不改变绑定；`confirmForeground` 新增的 sheet 放行基于同 pid + 角色 `sheet`，不绕过同一标题双窗的锁定选择 |
| #47 path 解析 | 录制器 `axPath()` 已穿过 `AXSheet` 且 root 于 `AXWindow`；sheet 内元素 path 形如 `window/sheet/...` | #47 的 window-rooted 与旧截断路径修复不变；sheet 子树的 path 解析用同一 `resolve`；`findWindow`/`snapshot` 的 scoped path 过滤对 `sheet` 段天然可用 |
| 菜单栏菜单 | `menu_select` 的菜单路径通过 `snapshotSurface('menubar')` 读取，不依赖窗口树 path | 与 #47 无关；菜单项不写 `path` |
| 同 app sheet 前景 | `confirmForeground` 把同 pid 的 sheet 视为宿主窗前景，不改变 `binding.windowId/windowNumber` | #46 的锁定仍指宿主窗；sheet 不是同标题候选，不参与 same-title 选择与 `windowIdentity` 报告 |

## 4. 风险与影响面

- **AXPress 对菜单项**：不同 App（尤其 Electron / 自绘菜单栏 App）的 `AXMenuItem` 是否都支持 `AXPress` 需真机验证（TextEdit、Finder、Xcode、VS Code）；不支持时物理展开—点击回退要可靠，且 `snapshotSurface('menubar')` 必须能读到未展开子菜单；如果读不到，菜单栏动作会以 `MENU_NOT_FOUND` 失败，不会盲点。
- **动态菜单项名称**：本地化（File/文件）、最近打开列表、动态勾选；录制写的是录制时名称，回放到另一系统语言会找不到——按契约这是失败（`MENU_ITEM_NOT_FOUND`），不做模糊猜测；workbench 允许手工改 `menuPath`。
- **sheet 内点击的判定**：`focusSheetNumbers` 依赖 sheet 的 CGWindow 能被 `windowNumber(for:)` 用位置/尺寸匹配到（偏移 ≤ 4/8 像素）；若匹配不到，仅保留折叠行为（点击仍 gap），不会误放行。NSOpenPanel 的 sheet CGWindow 是否与 AXSheet 的 position/size 一致需真机采样确认（见验证计划）。
- **`confirmForeground` 放行范围**：只对同 pid（且有证据时同宿主窗号）的 `sheet`/`dialog`；同 app 的另一普通窗口仍不抢回。`list-windows` 新增 `role`/`ownerWindowNumber` 字段需驱动与 Node 侧 `WindowInfo` 类型同步，旧驱动缺字段时按原有规则（不变）；文件面板 XPC 场景下 sheet 是否出现在宿主 `AXWindows` 需真机采样确认，确认前退化证据只做正例（同 pid + 空标题/宿主标题），不做泛化。
- **`menu_select` 的 `scope` 是 app**：`flowApps` 需把它计入 app 集合（`appPaths` 校验、`LAUNCH/ACTIVATE` 无关）；`workbench` 的 scope 编辑器对 `surface`/`app` 只读的策略沿用。
- **dry-run 确认可被误用**：操作者确认后窗口移动导致点偏——确认记录带 scope 哈希与时间，编辑即失效；`report` 里 `message` 明示「坐标随窗口移动可能失准」；不把确认放进录制器自动产物。
- **首步前 `menu_select`**：不再被 startupDropped 丢弃，首步的 menu_select 走 app 作用域，不依赖 window binding。
- **旧客户端读新 flow**：含 `menu_select` 的 flow 在旧客户端报 schema mismatch；发布说明需写明。

## 5. 预计改动文件与测试

### 产品代码（实现阶段，本次不改）

| 文件 | 改动 |
| --- | --- |
| `shared/src/contracts-v2.ts` | 新增 `menuSelectStep`、`entryKind` 加 `menu_select`、`pointTarget.confirmed`、`CaptureOwner` 类型不在 shared（在 client）；`menuItem` 规范 |
| `shared/src/flow-v2.ts` | `flowApps`/`validateSteps` 支持 `menu_select`；`pointTargetSteps` 拆分确认/未确认；`dryRunFlowV2` 判据；`describePlannedStep`/`scopeLabel` |
| `shared/src/contracts.ts` | 新错误码（`MENU_NOT_FOUND`/`MENU_ITEM_NOT_FOUND`/`MENU_ITEM_AMBIGUOUS`）加入 `errorCode` 列表 |
| `client/src/capture-protocol.ts` | `CaptureOwner.menuPath`/`menuPathTruncated`/`menuRole` 字段与解析 |
| `client/src/record-v2.ts` | `onClick` 识别 `AXMenuItem` → `menu_select`；不 claim binding / 不推 gap / 不启动 reading；`startupDropped` 注释与保护 |
| `client/src/run-v2.ts` | `menuSelectStep`（`dispatch` 的 `menu_select` 分支）；sheet 内 `sheet` subtree locator 解析；`menu_step`（menu_select）对 pendingWindowSwitch 的处理；report 字段 |
| `client/src/scope.ts` | `confirmForeground` sheet/dialog 放行；`requireForeground` sheet 放行；`WindowInfo.role` |
| `client/src/desktop.ts` / `desktop-swift.ts` / `driver-client.ts` | `WindowInfo.role` / `ownerWindowNumber` 透传（list-windows）；`snapshotSurface('menubar')` 调用已存在，补类型校验 |
| `client/native/driver/Driver.swift` | `windowRecords`/`windowInventory` 输出 `role`（与可选 `owner_window_number`） |
| `client/src/workbench-edit.ts` / `workbench.ts` / `workbench/app.js` / `model.js` | `menu_select` 展示、`confirm_point` 操作与哈希校验、point chip 状态 |
| `client/src/viewer.ts` / `workbench-batch.ts` | 错误码中文说明与分类（`MENU_*` 归 locator 类） |
| `client/native/recorder.swift` | `menuItemIdentity` 收集 `menuPath`；`pointerEvidence` 增加 `focusSheetNumbers` 归属判定；`focusedWindowInfo` 解析 sheet CGWindow 号 |
| `client/native/recording-pointer.swift` | `GlobalPointerEvidence` 增加 sheet 表面判定；`fields(forClick:)` 条件 |
| `client/native/focus-evidence.swift` | sheet 表面判定需要的纯函数（可单测，如 `onFocusedSurface(stackWindow:focusWindow:sheetNumbers:...)`） |
| `client/native/driver/Accessibility.swift` | `axWindowInfo` 附带窗口 `role`（window/sheet/dialog）；`menu`/`menubar` surface 的菜单项可见性/唯一性说明注释 |
| `schemas/flow-v2.schema.json`、`schemas/report-v2.schema.json` | `npm run schemas:write` 重新生成 |
| `docs/window-resolution.md`、`docs/support-matrix.md` | sheet 放行与菜单动作的当前行为更新 |

### 测试计划

- `client/test/flow-v2.test.mjs`：`menu_select` schema/语义校验（scope 必须 app、空 path 拒绝、intent/checkpoint 关系）；旧 flow 文件仍通过且哈希不变；含 `menu_select` 的 flow 在 `flowV2Check` 与 `dryRunFlowV2` 的 entry；`pointTarget.confirmed` 的合法/非法结构；确认哈希匹配 → `resolved/passed`，scope 或坐标变化 → `blocked/UNSAFE_POINT`。
- `client/test/record-v2.test.mjs`：`AXMenuItem` 事件（带 `menuPath`）→ `menu_select`，不产生 gap、不推进 `focusGeneration`、不抢 `binding`；首步前 `menu_select` 不丢；`menuPathTruncated`/无 app 的菜单项不产步骤；sheet 点击事件 `decision: record`（原生已判 `isFocused`）→ 普通元素点击；sheet 点击 `decision: gap` 仍为 gap（负例）。
- `client/test/run-v2.test.mjs`：`menuSelectStep` 的 menubar snapshot 走查（mock `snapshotSurface('menubar')`）、逐级匹配、唯一性、`AXPress` 失败 → 打开菜单重读重试、找不到 → `MENU_NOT_FOUND`/`MENU_ITEM_NOT_FOUND`、`delivered_verified/unverified`；sheet 内元素在宿主窗 snapshot 的 `sheet` 子树内解析；`confirmForeground` 同 pid sheet 放行 vs 同 app 另一普通窗仍 `FOCUS_INTERRUPTED`。
- `client/test/desktop-swift.test.mjs`：`list-windows` 的 `role` 透传；`hitTestPoint` sheet 内 `inside: true`。
- `client/test/recording-pointer-tests.swift` / `recording-focus-tests.swift`：`onFocusedSurface` 纯函数；`menuPath` 收集的纯函数（用构造的 role 链，不依赖真机）；sheet 折叠不变。
- `client/test/workbench-edit.test.mjs` / `workbench-point-confirm.test.mjs`：确认操作写入哈希、编辑后失效、chip 文案切换；`workbench-batch.test.mjs` 分类。
- `client/test/mcp-tools.test.mjs`：`cuekeeper_validate_flow`/`cuekeeper_dry_run_flow` 的 `menu_select` 与 confirmed point 输出字段。
- 真机（桌面空闲后，不阻塞本设计）：TextEdit/Finder 录制菜单 File → Open Folder → 确认 flow 产出 `menu_select` 与 `window/sheet/...` 点击；回放打开 NSOpenPanel 并在 sheet 内点「取消/打开」；核对 sheet CGWindow 与 AXSheet 位置/尺寸一致（`focusSheetNumbers` 可解析）。

## 6. 验证计划（真机，桌面空闲后）

1. 在 TextEdit 与 Finder 上录一段「File → Open Folder → 在对话框内取消」：检查录制 JSON 中出现 `menu_select`、`menuPath: ["File","Open Folder"]`，以及 `scope` 为宿主窗、`path` 含 `sheet` 的点击；无 `CAPTURE_SCOPE_UNVERIFIED` gap。
2. 回放该 flow：确认 `menu_select` 打开 NSOpenPanel；sheet 内点击 `inside`、`confirmForeground` 放行；报告 delivery。
3. 用 `--dry-run` 检查 point click：未确认 → `blocked/UNSAFE_POINT`；工作台确认后 → `passed`；改动 scope 后再 `--dry-run` → 重新 `blocked`。
4. 旧 flow（不含 menu_select）回归：解析/哈希/回放不变。
