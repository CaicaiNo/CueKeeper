# s11 菜单动作录制/回放设计（范围与设计，修订 v3 + §8 实现记录）

> 状态：已按第一轮审查 PR #48（commit `3a34a41`）阻塞项 B1–B9 与非阻塞建议 §二 1–8 修订（修订 v2，commit `784954c`）；第二轮复查通过（`REVIEW-ROUND2.md`）后的条件项 R1–R4 与注意点 R5/R6 由实现分支 `CaicaiNo/ck-s11-menu` 落地（实现记录与偏差见 §8）。PR #55 审查（`pr55-review-20261216/REVIEW.md`）的阻塞项 B1–B6 与第二轮复审（`REVIEW-ROUND2.md`）的阻塞项 1–4 修复时，本文档 §1–§7 中 R1–R4 对应的正文已就地改写（R1 §2.3 根因/改动点、R2 §2.4 A 快捷路径、R3 §2.4 B.1 `hit.name`、R4 §6 A4 删除「point + 已确认」兜底），**不再与 `c286f8a` 逐字一致**；§2.4 B.3 钥匙 2、§6 用例 2/3/8/10/13 与 §8 各相关行已按第二轮复审同步；逐项对照见 §8。
> 分支：设计文档原分支 `CaicaiNo/ck-s11-menu-design`（PR #48，已合并）；实现分支 `CaicaiNo/ck-s11-menu`，基于 `origin/main` `d5a4f37`（含 #44/#45/#46/#47 与 PR #48）。
> 修订对照见文末 §7；文中「本设计」与「本次不改」均指设计文档本身，产品代码改动见 §8。
> 注：第一轮审查提到的「`shared/src/contracts.ts` 的 `errorCode` 列表」与代码不符：三个 `MENU_*` 错误码只登记在 `client/src/run-v2.ts` 的 `blockingCodes` 集合中，shared 契约没有错误码枚举。


## 1. 目标与问题

s11 原 11 步路径里有一「用菜单 File → Open Folder 打开对话框」的步骤。当前缺口有三（另加一项 item 21 的补充：sheet 内匿名 `AXCell` 的命名/定位）：

1. **录制侧不记录菜单动作**。全局录制器的点击路径在命中 `AXMenuItem` 时把它当成普通点击：`menuItemIdentity()` 已经能识别菜单项（`recorder.swift:649`），并给出 `role=AXMenuItem`、`name`，但 `GlobalRecording.onClick` 只接受 `event.decision === 'record' | 'navigate'`，而 `clickProvesOwnWindow`（`record-v2.ts:1286`）明确把 `menuitem/menubaritem/menu/menubar` 排除在窗口恢复之外——菜单项点击既不能进入普通 `click` 步骤（树里没有这个目标），也不能导航。结果：菜单点击要么被当成 `CAPTURE_SCOPE_UNVERIFIED` gap，要么（同窗口时）变成需要人工修的坐标/无效步骤，录制流水里没有可回放的菜单动作。
2. **回放侧不支持菜单栏动作**。`run-v2.ts:2455` 的 `open_system_surface` / `surface_press` 直接抛 `SURFACE_UNSUPPORTED`；驱动的 `snapshotSurface('menubar')` 已经存在（`Accessibility.swift:313`），但 `menu_item` 路径（`{ kind: 'menu_item', path: [...] }`）从未被录制或回放走通。s11 中「打开对话框」那一步缺失，后续对话框内点击自然找不到窗口（`WINDOW_NOT_FOUND`）。
3. **已安装 capture 助手把 NSOpenPanel 的 AXSheet 折叠进宿主窗**，sheet 内的指针点击被判成 `CAPTURE_SCOPE_UNVERIFIED` gap（`recorder.swift:533-534` 的 `isFocused` 比较 sheet 自己的 CGWindow 号与折叠后的宿主窗号），且第 1 步之前的 gap 被当作启动噪声丢弃（`record-v2.ts:1166` 的 `startupDropped`），四轮录制全空后抛 `EMPTY_RECORDING`（`record-v2.ts:4223`）。
4. **sheet 内匿名 `AXCell` 不能命名为元素**（item 21 P1）：multi6 s4 目标为 `point [368,476]`（`CLICK_UNPROVEN`），shim6 同一点又成了 `statictext "下载"`；`pointerIdentitySelection`（`recorder.swift:687-758`）只接受自带名字且带 `AXPress` 的 `AXCell`/行，NSOpenPanel 的「下载」行单元格没有 title/description，`fileItemIdentity` 也拿不到文件名，于是落到 point。本设计**覆盖**这一项（§2.4 B.1），否则按原 11 步路径重录仍会产出坐标点击。

目标：让「菜单栏点击 / 菜单项选择」成为 flow 中可录制、可回放、可编辑的一类步骤，使 s11 的「File → Open Folder」打开 NSOpenPanel/AXSheet 并能在 sheet 内继续录制/回放；让 sheet 内点击、以及 sheet 关闭后回到宿主主窗的点击都不再被误判为 scope gap；sheet 内匿名 AXCell 录成元素目标；dry-run 对已确认的 point click 不再报 `UNSAFE_POINT`。

## 2. 设计决策（范围）

### 2.1 Flow v2 契约：新增 `menu_select` 步骤，不新增顶层版本

**决策**：在 `flow-v2` 的 `step` 联合里新增一种步骤 `kind: 'menu_select'`，**不**把 `version` 升到 3。理由：

- flow v2 已经是「全局录制契约」，步骤种类一直是可加性的（`gap`、`shell`、`hover`、`manual_checkpoint` 都是在 v2 内追加的）。`parseFlowV2` 用闭环 `flowV2Check` 做 `additionalProperties: false`，旧 flow 文件不含新 kind，结构校验不受影响；新代码读旧 flow 必须继续工作。
- 升到 v3 会让 `isFlowV2` / `parseFlowDocument` / `cli.ts` / `workbench` / `templates` / `wait-candidates` 等所有 `version === 2` 判定分叉，且旧工作台读新 flow 会直接拒绝。加 kind 是同一个 v2 契约的增量演进。

**schema 新增（`shared/src/contracts-v2.ts`）**：

```ts
// 从菜单栏顶层到被选菜单项的路径：menuPath[0] 是顶层 AXMenuBarItem 的标题，
// 末项是被选择的 AXMenuItem 的标题。至少 2 层（必须有一个菜单项），最多 4 层
// （顶层 + 3 层子菜单）；超过 4 层的事件不产步骤，见 2.2。
const menuPath = T.Array(label, { minItems: 2, maxItems: 4 });
const menuSelectStep = object({
  ...stepBase,
  kind: T.Literal('menu_select'),
  // 菜单栏属于 app；按键发生在 app 的菜单栏上，不需要 window 绑定。
  // 保持 app 必填，让“哪个 App 的菜单栏”永远有唯一答案。
  scope: object({ kind: T.Literal('app'), app: bundleId }),
  menuPath,
});
```

说明（对应 B8）：

- **只保留 `menuPath` 一个定位字段**，不再保留 `name` / `identifier` / `itemRole`：
  - `name` 与 `menuPath` 末项是同一个 AX 标题；原稿“先比 `menuPath` 再比 `name`”是同一个比对，没有差异语义。删除 `name`，末项就是比对的唯一答案。
  - `identifier` 原稿没有录制来源（`menuItemIdentity`，`recorder.swift:649-663`，只读 `AXTitle`/`AXDescription`），且 `AXIdentifier` 是 AppKit `_NS:…` 内部编号，跨版本/布局不稳定（`run-v2.ts:195` 的既有规则：名字/路径才是稳定地址）。**删除该字段**，不留永远为空的选项。
  - `itemRole` 固定为 `'menuitem'`，不携带信息；菜单项角色由回放的匹配规则固定（`menuitem`），**删除该字段**。
- **匹配语义**：`menu_select` 的语义是「在该 App 菜单栏上按路径选择唯一的菜单项」，**不承诺与录制时的触发方式一致**。用户用快捷键（`AXMenuItemCmdChar`）或鼠标打开菜单，只要末项是同一个 `AXMenuItem`，都录成 `menu_select`；快捷键本身仍走既有 `key` 步骤（`key o meta` 之类）。回放按路径逐级匹配 `menuPath[i]` 与节点名称精确相等（不模糊、不做本地化猜测）；找不到即 `MENU_ITEM_NOT_FOUND`，名称随系统语言/动态列表变化时由工作台手工改 `menuPath`。
- **`menuPath` 长度规则与 schema 一致**：schema `minItems: 2`；录制侧长度 < 2（只有顶层 `AXMenuBarItem`、没有子项）或截断的事件**不产步骤**（2.2），两者口径一致。原稿的 `minItems: 1` 与“长度 < 2 不产步骤”矛盾，已改。
- **不把菜单项做成 `surface_press { selector: { kind: 'menu_item' } }`**：`surface_press` 的 scope 是 `surface`（含 `app_menu_bar`/`app_context_menu`），架构上仍是 `SURFACE_UNSUPPORTED`。本设计：
  - schema **保留** `surface_press` 与 `menu_item` 选择器不变（旧 flow 兼容）；
  - **`parseFlowV2` / `validateFlowV2` / `hashFlowV2` 不改写任何文档**：`surface_press{app_menu_bar, menu_item}` 的解析结果、canonical JSON 与哈希与旧版完全相同；
  - 仅在**消费端**（`run-v2` 的 `dispatch`、`planFlowV2`/`describePlannedStep`）把 `surface_press{app_menu_bar, menu_item}` 视为 `menu_select { scope: { kind: 'app', app: scope.app }, menuPath: selector.path }` 的等价写法（纯函数 `menuSelectFromStep(step)`：遇到旧写法返回等价的 `menu_select` 视图，不改写 step 对象，也不写回 flow）；`menuPath.path` 长度 1 的旧手写文档在消费端报 `MENU_ITEM_NOT_FOUND`（或 `MENU_NOT_FOUND`），不改 schema；`app_context_menu` 的 `menu_item` 仍由既有 `menuStep` 处理。生成器只产出 `menu_select`。
- **`manual_checkpoint` 的 trigger 规则**（`shared/src/flow-v2.ts:248-266`）：
  - `triggerStepId` 必须指向**紧邻前一步**（现有 250 行规则不变，同样适用于 `menu_select`）。
  - `reason === 'system_dialog'` 的允许 trigger 从 `click | key` 扩为 `click | key | menu_select`；`secure_input` checkpoint **不**接受 `menu_select` trigger（菜单不是密钥输入）。
  - 同 windowScope 检查改为：`trigger.kind === 'menu_select'` 时只要求 `trigger.scope.app === step.scope.app`（`menu_select` 是 app scope，没有 windowKey；`menuPath` 选择的菜单项通常打开的就是 `step.scope` 所绑定的宿主窗上的 sheet/dialog）；`click`/`key` trigger 的旧规则不变；`resume.scope` 仍须与 checkpoint 的 windowScope 相同。
  - `validateSteps` 的 `gap`/`shell` 不能做 trigger 规则不变。
- **`entryKind`**（report-v2 的 `entry.kind`，`contracts-v2.ts:500`）追加 `T.Literal('menu_select')`，`reportV2Check` 接受；`report-v2.ts` 的 `record()` 已按 `step.kind` 复制 `scope`。
- **新错误码** `MENU_NOT_FOUND`、`MENU_ITEM_NOT_FOUND`、`MENU_ITEM_AMBIGUOUS`：加入 `shared/src/contracts.ts` 的 `errorCode` 列表；**加入 `client/src/run-v2.ts:111` 的 `blockingCodes`**（否则会被 `run-v2.ts:4688` 记为 `failed` 而非 `blocked`）；`client/src/viewer.ts` 的 `kindLabels` / `errorSection`、`client/workbench-batch.ts` 的 `locator` 类错误映射、`server/web/app.js` 的 `FLOW_KIND_LABELS` 同步补齐（见 §5）。
- **`planFlowV2` / `describePlannedStep`**：`menu_select` 的 `scope` 是 app scope，`describeScope` 走 `scope.kind === 'app'` 分支；`describePlannedStep` 追加路径文本 `menu_select · <app> · File › Open Folder`（`PlannedStepV2` 增加可选 `menuPath?: string[]`，仅用于展示，不写回 flow）。
- **不新增 gap code**：菜单项点击不进 gap（2.2）。

**旧 flow 兼容**：

- 旧 flow 中不含 `menu_select`，解析、哈希、dry-run、回放完全不变；`hashFlowV2` 对旧文档的 canonical JSON 不变（`client/test/flow-v2.test.mjs` 对 `examples/*.flow.json` 与 `client/test/fixtures` 的 v2 flow 维持既有 `hashFlowV2` 快照断言）。
- 新 flow 里出现 `menu_select` 时，**旧版本客户端**（不识别该 kind）会在 `flowV2Check` 报 schema mismatch——这是闭环契约的预期：文档注明「含 `menu_select` 的 flow 需要与录制器同版本或更新的 CueKeeper」，不尝试在旧客户端做未知步骤降级。
- 录制器只在捕获到菜单项点击时写 `menu_select`；手工编辑/旧录制回放不受影响。
- `schemas/flow-v2.schema.json` 与 `schemas/report-v2.schema.json` 通过在仓库根执行 `npm run schemas:write`（`node scripts/schemas.mjs --write`）重新生成，必须与 `contracts-v2.ts` 改动在同一提交；`npm run build` 的 schema drift 检查与 CI 覆盖。

### 2.2 菜单动作的录制（native + TS）

**原生侧（`client/native/recorder.swift`、`recording-pointer.swift`）**：

- `recorder.swift:649-663` 的 `menuItemIdentity(hit)` 已能在命中链上（≤ 4 层）找到 `AXMenuItem` 并返回 `PointerIdentity(role: "AXMenuItem", name:)`；`pointerEvidence()` 在 `menuAction` 分支用 `menuScopeWindow(pid:title:)`（`recorder.swift:670-680`）取 app 焦点窗作为 `owner.windowNumber`/`windowTitle`。
- **扩展**：新增纯函数（放 `focus-evidence.swift` 或新的 `menu-path.swift`，可离线单测）`MenuPath.collect(from: AXMenuItem, parent: (AXUIElement) -> AXUIElement?, title: (AXUIElement) -> String?, role: (AXUIElement) -> String?) -> (path: [String], truncated: Bool)`：从 `AXMenuItem` 沿 `AXParent` 上行，遇到 `AXMenuItem` / `AXMenu` / `AXMenuBarItem` 取 `AXTitle`（空则 `AXDescription`，再空则视为该路径不可用），直到 `AXMenuBar`；产出 `["File", "Open Folder"]`。**最多采 4 层**（顶层 + 3 层子菜单）；若在到达 `AXMenuBar` 前已采满 4 层且仍有更深的 `AXMenuItem` 祖先，则 `truncated = true`。任一中间层标题为空或超过 `label` 上限（256）也视为不可用。
- 每个菜单项点击事件在 `owner` 上增加字段：`owner.menuPath: string[]`、`owner.menuPathTruncated?: boolean`（保留既有 `role`/`name`）。协议 `CaptureOwner`（`client/src/capture-protocol.ts:69-96`）同步加这两个字段，`parseCaptureEvent` 校验为字符串数组（每项 ≤ 256，≤ 4 项）与布尔。
- 顶层 `AXMenuBarItem` 点击：`menuItemIdentity` 只在命中 `AXMenuItem` 时返回身份（`AXMenuBarItem` 不是 `AXMenuItem`，见 `recorder.swift:651-653`），因此落到普通路径：`owner.role = "AXMenuBarItem"`，`menuAction = false`，`decision` 由 `fields(forClick:)` 按普通表面判定（通常是 `gap` `CAPTURE_SCOPE_UNVERIFIED`：菜单栏 CGWindow 层不是焦点窗）。**不单独录制**为步骤；后续选择子菜单项时产出 `menu_select`，其 `menuPath[0]` 就是被打开的 `AXMenuBarItem` 标题，不需要额外事件。
- **安全输入**：`pointerEvidence()` 在 `secureEvidence` 非空时 `fields(forClick:)` 先判 `SECURE_INPUT` gap（`recording-pointer.swift:241-244`），菜单分支在其后，不会把安全输入期间的菜单点击录成 `menu_select`。
- **暂停期**：`receivePointer` 在 `phase == .paused` 时直接 `return` 并 `notePausedInput`（`recorder.swift:1529-1538`），暂停期间的菜单点击与普通点击一样**不产生事件**（2.3、§6 回归用例）。

**TS 侧（`client/src/record-v2.ts` 的 `consume` / `onClick`）**：

- 在 `consume` 的 `startupOpen` 启动噪声判定（`record-v2.ts:891-899`）**之前**识别菜单事件，避免它们落入“无窗口绑定的点击”分支：
  - `event.kind === 'click' && event.owner?.role === 'AXMenuItem'`：**不**在 `startupOpen` 判定里丢、**不**计入 `startupDropped`（首步前 `menu_select` 是可回放步骤，不是启动噪声）。
  - `event.kind === 'click' && event.owner?.role === 'AXMenuBarItem'`：**直接忽略**（不产步骤、不产 gap、**不计入 `startupDropped`**、不产出 `CAPTURE_STARTUP` warning）——原稿“不产步骤也不产 gap”会被 `startupOpen` 的 500 ms 分支当“无 binding 的点击”丢掉并计数（§二 5）。该事件也不触发 `onClick` 的任何绑定逻辑。
- `onClick` 在 `bindingFor` 之前处理 `AXMenuItem`（新增私有方法 `recordMenuSelect(event)`）：
  - 条件：`event.decision === 'record'`、`!event.secure`、`!event.focus?.secure`、`!owner.securityAgent`、`owner.app` 合法（`bundleIdPattern`；不在 `exclude` 列表）、`Array.isArray(owner.menuPath)`、`menuPath.length >= 2 && menuPath.length <= 4`、每项非空且 ≤ 256、`!owner.menuPathTruncated`。全部满足才产出：
    ```json
    { "id": "s3", "atMs": 1200, "kind": "menu_select", "scope": { "kind": "app", "app": "com.microsoft.VSCode" }, "menuPath": ["File", "Open Folder"] }
    ```
  - **截断/过浅/无 app 一律不产步骤**（B8）：`owner.menuPathTruncated === true` → 不产 `menu_select`，`warn('MENU_PATH_TOO_DEEP', ...)`，不产 gap；`menuPath.length < 2`（只有菜单栏项、没有子项）→ 不产步骤，与“只点开 `AXMenuBarItem` 不录”同一处理（**不**走 gap，不产 `CLICK_OUTSIDE_WINDOW`——该警告只在 `!binding` 的窗口点击分支，`record-v2.ts:1175`，不适用于菜单）；无 `owner.app` 或 `exclude` 内 app → 与既有“无 app 的点击”一致：首步前丢弃（计入 `startupDropped`，因为它确实无 app 不可回放），首步后 `CLICK_OUTSIDE_WINDOW` 警告，不产 gap。`event.decision !== 'record'`（原生给了 `gap`/`navigate`，如 `axOwnerMatches == false`）→ 不产 `menu_select`，按普通 gap 处理（`decision: 'gap'` 走既有 `pendingGapClick`/`pushGap` 路径）。
  - `owner.windowNumber`/`windowTitle` 对 `menu_select` 不写入步骤（`scope` 是 `{kind:'app',app}`），也不调用 `bindingFor`（`menu_select` 不占用 `bindings` 表、不占 `windowKey`）。
  - **pending gap 与顺序**：`add()` 的 `flushBefore` 已在非 focus/hover 事件前 `flushPendingGap()`；`recordMenuSelect` 若见 `this.pendingGapClick` 仍存在（首步前等场景）先 `flushPendingGap()`，再 push `menu_select`，保证时间线顺序；`recordMenuSelect` 内不置 `lastClick`、不触发 `lastClick` 双击合并（`record-v2.ts:1685`/`1739`），它前面的 `click` 不能被菜单步骤当成同位置双击。
  - **焦点代数**：菜单点击不改变 `focusGeneration` / `current` / `ownedGeneration`。菜单本身是另一个 Quartz window，焦点仍在原 app 的主窗；`noteFocus` 只在 app/window 变化时推进代数。TS 侧在 `menu_select` 记录后**不**调用 `claim`/`ensureScope`，后续步骤的 window scope 保持打开菜单前的那扇窗口。`this.current` 若仍为 `undefined`（首步就是 `menu_select`），后续第一个窗口步骤在 `claim`→`ensureScope` 时按既有规则产生 `focus_window`（若 `current` 为空则 `ensureScope` 直接设 `current`，`record-v2.ts:3513-3516`，不产 `focus_window`）；该逻辑对 `current` 为空/非空均成立，**无需** special-case。
  - **首步前 `menu_select` 之后的 gap**（§二 8）：`startupDropped` 仍只看 `steps.length`；`menu_select` 作为首步后 `steps.length >= 1`，其后 `settleHeldPress`/`pushGap` 的 `!this.steps.length` 分支不再触发，`menu_select` 不会被丢；若首步前先有 gap 且 `pendingGapClick` 在、再出现 `menu_select`，先 flush 该 gap（`steps.length` 变为 1，进入 gap 而非 startupDropped——这是现有规则，不针对菜单特殊化），随后 `menu_select` 仍入列。为此加测试用例（§5、§二 8）。
  - **`atMs`**：`menu_select` 参与 `atMs` 时间线（与其他步骤同一 `atMs` 计算，`record-v2.ts:3947` 附近只按 `kind === 'click'` 查 click 时间，不受影响）；`intents` 无影响，`flow.inputs` 无影响。
- 录制收尾：`finish()` 的 `EMPTY_RECORDING` 判定（`record-v2.ts:4223`）在 `steps.length === 0` 时抛出——本设计不改变该判定本身；s11 首步前全是 sheet 点击的场景由 2.3/B4 消除（sheet 点击不再成 gap、不再是 startupDropped），真机验收检查 `CAPTURE_STARTUP` 为 0（§6）。
- 录制输出：`workbench-record.ts`/`cli.ts` 的步骤计数按 kind 统计，`menu_select` 照常计入 `actions`；`cli.ts:1052` 的 clicks 质量统计只统计 `click`（不改）。

### 2.3 sheet（NSOpenPanel / AXSheet）内点击的 gap 判定与回到主窗

**现状根因**：

- 原生侧 `focusedWindowInfo()`（`recorder.swift:325-337`）对 `AXSheet` 调用 `isTransientSurface`（`focus-evidence.swift:36-43`：`AXSheet`/`AXDialog`/`subrole AXSheet`/`AXDialog` 恒为 transient），然后用 `owningWindow` 取宿主 `AXWindow`，把焦点表面折叠成宿主窗的 `windowNumber`。这是**有意**的：sheet 不是可回放的独立窗口，而是宿主窗的一部分（`docs/window-resolution.md` 第 6 节：文件面板在任何 App 中都是宿主 App 的 sheet；XPC 服务的独立窗口不可作为绑定目标）。
- 折叠在 AX 树层面是正确的：sheet 内控件的父链是 `AXWindow → AXSheet → …`，`AXSheet` 就是宿主 `AXWindow` 的子节点，sheet 内容在宿主窗树里。
- 但 `pointerEvidence()` 的判定（`recorder.swift:533-534`）用 `stackWindow = target.window`（Quartz 命中窗口，点击落在 sheet 上时是 sheet 自己的 CGWindow 号 13746/13761 等）与 `focusWindowNumber` 比较；`focusWindowNumber` 被折叠成宿主窗号 13316 → `isFocused == false`。`axOwnerMatches == true`（命中元素 pid 与 stack pid 相同，都是宿主 app 进程），但命中 role 是 `AXCell`/`AXStaticText`（不在 `activationRoles` 里）→ `fields(forClick:)`（`recording-pointer.swift:251-266`）落到 `gap` + `CAPTURE_SCOPE_UNVERIFIED`。这就是 sheet 内点击成 gap 的直接原因。

**方案（保持折叠：sheet 仍是宿主窗的一部分；补上「命中表面归属」证明；焦点代数不变）**：

选型：**A. 原生「命中表面归属」判定**，而不是 B. 把 sheet 的 CGWindow 号并入 `focusWindowNumber` 或把 sheet 当独立窗口。

- 在原生侧 `pointerEvidence()` 计算 `isFocused` 时，除了 `stackWindow == focusWindowNumber`，增加一条等价证明：**命中表面是焦点表面的子表面**。具体：
  - `focusedWindowInfo()` 额外返回 `sheetNumbers: Set<Int>`：只在 `reported`（`AXFocusedWindow`/`AXMainWindow`）是 `AXSheet`（或 `AXDialog` 且挂在宿主窗下）时，用与 `windowNumber(for:)`（`recorder.swift:340-362`）相同的「AX 位置/尺寸匹配 CGWindow」方式，解析 sheet 自己的 CGWindow 号（layer 0 优先，与宿主窗同等可读；匹配容差 4/8 px）。若 `reported` 是宿主主窗（sheet 不在前台/最小化/另一 App 在前台），`sheetNumbers` **必须为空**——否则 sheet 在后台时点击也会被误 record。解析不到任何 sheet 窗口号时集合为空，行为完全不变（保守）。
  - `focusSheetNumbers: Set<Int>` 与 `focusWindowNumber` 一起由 `noteFocus` 更新/清理（app/window 切换时清空；同一焦点下由 `focusedWindowInfo()` 重新给出集合）。`FocusEvidence.windowNumber` 的“探测失败沿用上一窗口号”规则不扩展到 `focusSheetNumbers`（每次探针的集合覆盖旧集合）。
  - `pointerEvidence()`：`let onFocusedSurface = stackWindow != nil && (stackWindow == focusWindowNumber || focusSheetNumbers.contains(stackWindow!)) && stackPid != nil && stackPid == focusPid`；`isFocused = onFocusedSurface`（纯函数放 `focus-evidence.swift`：`onFocusedSurface(stackWindow:focusWindow:sheetNumbers:stackPid:focusPid:)`，可离线单测）。
- 为什么不在 TS 侧改 `CAPTURE_SCOPE_UNVERIFIED`：TS 端的 gap 判定重新检查 `event.owner` 的 app/pid/windowNumber 和 `bindings`；sheet 点击的 `owner.windowNumber` 已经是折叠后的宿主窗号，TS 侧若仅凭 `owner.windowNumber === binding.windowNumber` 放行，无法验证 `stackWindow` 归属。原生侧直接给出 `isFocused` 证明更准确，TS 现有 `clickProvesOwnWindow`/`recordClick` 对 `decision: record` 的普通路径无需特殊分支。
- **焦点代数与 title**：`focusGeneration` 只在 `noteFocus` 的 `changed` 为真（pid/app/windowNumber 变化）时推进；sheet 出现不改变宿主窗号（折叠），代数不推进，sheet 内点击携带的 `focusGeneration` 与宿主窗一致。**`focusTitle` 也不被 sheet 标题覆盖**：`focusedWindowInfo()` 在折叠时始终取宿主 `axWindow` 的 `AXTitle`（`recorder.swift:334`），不是 `reported`（sheet）的标题；`noteFocus` 在同焦点分支只接受非空 `title`（`recorder.swift:411-416`），因此 sheet 打开/关闭期间 `focusTitle` 保持宿主标题，不会出现以 sheet 名为 title 的窗口。
- **不折叠选项（备选，不采用）**：把 `AXSheet` 当作独立 `FocusedWindow`、给它自己的 `windowNumber` 与 `windowKey`。代价是 flow 中会出现一个「NSOpenPanel 标题」的窗口键，而 sheet 在不同 App/不同面板标题不稳定（文件面板无稳定标题，XPC 代理窗口的 ref 不可靠，`docs/window-resolution.md` 第 6 节已明确「应绑宿主 App 的 sheet，而不是 XPC 服务进程」），回放侧还要多做一次「sheet 窗口 → 宿主窗口」的特殊解析，并且 #46 的 recorded window number / same-title 锁定会把 sheet 号当作窗口身份（sheet 关闭号即失效）。**不采用**。sheet 仍是宿主窗的一部分，录制与回放都通过宿主窗的 AX 树访问 sheet 内元素（`AXSheet` 节点在宿主窗树的子节点里）。

**回到宿主主窗的点击（B3）**：

- 旧问题（multi5 s7、multi6 `focus_window "Open Folder"`）：第二轮审查（R1）已核对，现行折叠代码的 `focusedWindowInfo()` 在折叠分支取的是宿主 `axWindow` 的 `AXTitle`、`noteFocus` 也不会把 sheet 标题写进 `focusTitle`，所以「旧实现把 sheet 当独立焦点或把 sheet 标题当窗口标题」**不是可核对的机制**。multi6 `windowKey 2`（`focus_window "Open Folder"`）的**根因未证实**：multi6 是在已装 capture 助手（折叠路径）下录的，`focus_window` 的产生点是 `ensureScope`/`claim` 在 `current` 为空时对当时 `AXFocusedWindow`（sheet）取号，或 `windowNumber(for:)` 的 `owned.count == 1` 单窗口兜底在窗口切换瞬间取到 sheet 号——二者都未能从现有日志证实。**处理**：
  - §5 产品代码表列出实际改动点：录制侧 `ensureScope`/`claim` 对折叠 sheet 的取号**没有**在本设计里改（折叠时 `focusedWindowInfo()` 返回宿主窗号+宿主标题，`current.key` 不变，`ensureScope` 不产 `focus_window`）；驱动侧单窗口兜底只用于宿主/普通窗口，对 `AXSheet`/`AXDialog` 不兜底，且 sheet 候选不覆盖宿主记录（见 §8「PR #55 阻塞项 B3」行：`axMatchWindowFrame(…, fallback: false)`、`axMergeWindowCandidates`）；回放侧单窗口 App 的宿主记录因此不再被标成 sheet。
  - **§6 用例 3 前置检查**：先在真机复核 `focus_window`（含 `windowKey 2`）的产生点（`ensureScope`/`claim` 调用处的 `reported`/`axWindow`/`owned` 日志），确认是否仍出现以 sheet 名为 title 的 `focus_window`；若出现，按复核到的产生点再定修法（本轮不做无证据的猜测性修改）。
  - §5 产品代码表（录制侧）对应行：`ensureScope`/`claim` 对 sheet 折叠**无需改动**（已折叠，`current` 不切到 sheet）；`Accessibility.swift` 的 `axMatchWindowFrame(…, fallback:)` 对 sheet/dialog 禁止单窗口兜底，`axMergeWindowCandidates` 禁止 sheet 候选覆盖宿主记录——这是本轮为 `windowKey`/`focus_window` 取号相关的唯一驱动改动点。
- 新语义下（折叠路径）**不会**在 sheet 打开/关闭时推进 `focusGeneration` 或切换 `current`，也不产生以 sheet 名为 title 的 `focus_window`：
  - 折叠保证：sheet 打开时 `focusedWindowInfo()` 返回宿主窗号+宿主标题，`noteFocus` 的 `changed` 为假 → 无 focus 事件、代数不变、`focusTitle` 不变。sheet 关闭后 `AXFocusedWindow` 回到宿主 `AXWindow`，返回同一窗号+标题，`changed` 仍为假。`menu_select` 也不推进代数（2.2）。
  - 录制侧 `current.key` / `bindings`：`menu_select` 前后绑定窗不变；sheet 内 element 点击携带 `owner.windowNumber = 宿主窗号`（`menuScopeWindow`/折叠），`bindingFor` 命中既有宿主窗绑定，`recovering` 为假；`ensureScope(binding)` 发现 `current.key` 已是宿主键，不产 `focus_window`。sheet 关闭后第一次点主窗元素同理：`binding` 是同一宿主绑定，`current.key` 相同 → 走正常 `recordClick`，无 `recovering` 判定、无 `CAPTURE_SCOPE_UNVERIFIED` gap、不产出任何 `focus_window`。
  - 若用户在 sheet 打开期间把焦点切到**另一个 App**再切回（真实前台变化会推进 `focusGeneration`），回到宿主窗的第一次点击按既有 recovering 规则（`clickProvesOwnWindow`）处理；这与 sheet 折叠无关，是既有行为，不特例。
  - 存在多窗（同 app 多窗口）时，`current.key` 是录制开始时的宿主窗键，sheet 不切换它；回到主窗点击不会触发 `ensureScope` 的窗口切换逻辑。
- 验收回归用例：sheet 内点击 → 关闭 sheet（打开/取消）→ 立即点主窗元素，录出的 flow `gaps` 长度为 0，且 flow 中**没有**任何 `focus_window` 的 `scope.windowTitle` 等于 sheet 名（如 `"Open Folder"`），也没有 `windowKey 2` 由 sheet 产生（§6）。

**回放侧配合**：

- 驱动 `AXSession.findWindow`/`snapshot` 在宿主窗树上包含 `AXSheet` 子节点（`node()` 全量遍历，`normalizedRole("Sheet") == "sheet"`）。对 sheet 内元素定位（2.4）使用宿主窗 tree 的 `sheet` 子树。
- `scope.ts` 的 foreground 检查（**必然配套改动**，见 2.4 B.3）：同 app 的 sheet 持有 key focus 时，驱动 `list-windows` 会把 sheet 自己列为 `is_focused: true`（`Driver.swift:203` 的 `axFocused`；`windowRecords` 的 layer 0–3 已收录 sheet）。`observedForeground` 因此是 sheet 的 `w-<sheet号>` 而不是绑定的宿主窗，现有 `confirmForeground` 进入 `sameApp` 等待分支，12 s 后报 `FOCUS_INTERRUPTED`（`scope.ts:940-954`）。s11 回放在「Open Folder」之后要在打开的 sheet 里继续操作（在 sheet 内点、输入、按键），所以 `confirmForeground` 必须在**早期分支之前**接受「绑定宿主窗 + 同 pid 的、经 AX 标记为 `sheet` 且 `isFocused: true` 的表面」，并随后 `expectForeground(focused.id)`；钥匙与负例见 2.4 B.3。
- **首步前 gap**：`record-v2.ts:1166` 的 startupDropped 只针对「无名、无窗口、不可回放」的启动噪声。sheet 内点击修复后不再成 gap；菜单项点击走 `menu_select` 不成 gap；顶层 `AXMenuBarItem` 点击显式不计入 startupDropped（2.2）。其余首步前 gap（如无窗口的桌面点击）继续丢弃，**不改** startupDropped 的去噪语义。

### 2.4 回放侧：菜单选择与 sheet 内元素定位

**A. `menu_select` 回放（`client/src/run-v2.ts` 新 `menuSelectStep`）**（B1、§二 2/3、B9）

**前置**：

1. `run()` 中 `menu_select` 属于 `inputKinds`（`run-v2.ts:126-129` 加 `'menu_select'`）：输入前走 `guardSecureInput()` 与 `SYSTEM_DIALOG_VISIBLE` 检查（安全输入/系统对话框期间不按菜单）。`menu_select` **不是** readiness-gated 步骤（`ReadinessGatedStep` = click/type/key 不变；`run-v2.ts:3334` 的 `pendingWindowSwitch` 门控只作用于 readiness-gated 步骤）；`switchesWindow(step)`（`run-v2.ts:536-540`）对 `menu_select` 返回 `false`（它没有 `focusAfter`，不置 `pendingWindowSwitch`），`pendingWindowSwitch` 是否置位完全由之前步骤（`activate_app`/`focus_window`/带 `focusAfter` 的步骤）决定；`menu_select` 自身**不重置** `pendingWindowSwitch`（与上下文菜单 `menuitem` 点击的“消费掉切换”不同：`menu_select` 只走菜单栏，不涉及窗口切换；若前一步把某窗带到前台尚未等就绪，`menu_select` 的 `step.scope.app` 激活会经由 `resolver.activateApp`，接着的窗口步骤仍按 `pendingWindowSwitch` 做 readiness；若 `menu_select` 打开了 sheet，下一个窗口步骤进入 `windowStep`→`confirmForeground`（2.4 B.3 放行）→ readiness 读宿主窗树（含 sheet 子树）。`menuStep` 既有逻辑（`run-v2.ts:1208`）不动。
2. 确保 `scope.app` 运行：复用 `requireRunningApp(scope.app)`（不启动 App；`launch_app` 负责）。把该 App 激活到前台：复用 `activate_app` 的激活路径（`resolver.activateApp(scope.app)` / `focusAfter` 的激活实现；已在前台则无副作用）——菜单栏需要 App 为 frontmost，且驱动 `surface('menubar')` 只读 `AXMenuBar` 树。激活失败（`APP_NOT_FOUND`/`APP_UNVERIFIED` 等）按既有错误传播。
3. **读取菜单栏**：`desktop.snapshotSurface('menubar', { app: scope.app })`（驱动 `Accessibility.swift:313-354`：`AXMenuBar` 根，`node()` 遍历其子树；无主菜单/读不到 → `ELEMENT_NOT_FOUND`）。

**B1：逐级展开为主路径，直读为快捷路径**（原稿写反，本稿改正）：

- **ref 生命周期**：驱动每次 `surface()` 调用都 `refs.removeAll(); nextRef = 0`（`Accessibility.swift:343-344`）。因此**每一级的 ref 只在当次 `snapshotSurface('menubar')` 返回的 snapshot 内有效**；不能先读顶层 ref 再重读后仍用旧 ref；每次“展开→等待→重读”都必须使用最新 snapshot 的 ref。
- **主路径（默认，逐级展开）**：`AXMenuItem`/`AXMenuBarItem` 在未展开子菜单时**仍在 AX 树里但没有 bounds**（`run-v2.ts:2147-2155` 的 `menuStep` 注释「A closed submenu still contributes items, but they carry no bounds」；`docs/window-resolution.md:49,123`「子菜单项在展开前没有 bounds」「子菜单展开后按 ref 按下」）。因此默认对每一级执行：
  1. 读 `menubar` snapshot；找顶层 `menubaritem` 且名称精确等于 `menuPath[0]`、非 disabled、唯一（多于一个可见者 → `MENU_ITEM_AMBIGUOUS`，零个 → `MENU_NOT_FOUND`）。`menubaritem` 在菜单栏**有 bounds**（屏幕顶部高度 ~24 px）。
  2. 按该顶层项把它展开：优先 `desktop.click(ref)`（驱动 `Accessibility.swift:627-651` 的 `click` 先 `AXPress`，失败才物理点 bounds 中心；bounds 不存在则 `ACTION_FAILED`）。`semanticClick(ref)` 只做 `AXPress` 不物理回退，不用于展开（展开需要菜单实际下拉出可见子菜单）。物理点击时 `click` 已从 snapshot 取 bounds 中心，**不盲点坐标**。
  3. 等待并重读：按 §二 3，重读在 `readMenuBar` 循环中进行（见下），直到下一级节点在**新 snapshot 中可见且有 bounds**（`bounds.width > 0 && bounds.height > 0`）。
  4. 第 `i` 级（`1 <= i < menuPath.length`）：在最新 snapshot 里，从当前已展开的 `menu` 子树中按名称找第 `i` 级节点。中间级（`i < last`）必须是 `menuitem` 且其子 `menu` 中存在路径的下一级；找到后同一 snapshot 内有 bounds 才可点击展开（无 bounds 说明父级未展开或该项被禁用 → 先展开父级/报 `MENU_ITEM_NOT_FOUND`，绝不按坐标猜）。展开动作同第 2 步（`click(ref)`；若 `AXPress` 成功但重读后子级仍不可见/无 bounds，回退用该 snapshot 的 bounds 中心物理点击一次，再重读）。
  5. **末项（`menuPath.at(-1)`）**：
     - 若在当前 snapshot 中**已处于展开态**：即 `menuitem` 节点带 bounds（`width/height > 0`）、非 disabled、可见（不在 `hidden` 状态）、名称精确相等且**唯一**（多个可见同名 → `MENU_ITEM_AMBIGUOUS`；不可见的同名项不计入歧义，与 `menuStep` 的可见性规则一致 `run-v2.ts:2147-2156`）→ 直接 `desktop.click(ref)`（驱动先 `AXPress`，成功 `delivered_verified`；失败则物理点该 snapshot 的 bounds 中心 `delivered_unverified`）。
     - 若末项是某个尚未展开的中间级的子项：先按第 4 步展开末项的父级（`i = last - 1`），重读看到末项带 bounds 后再按。
  6. 结束：按末项后再等菜单收起（可选，读一次 `menubar` 确认 `AXMenuBar` 已无可点击项，最多 300 ms；不视为失败）。
- **快捷路径（直读）**：**仅当**首次或某次重读的 snapshot 里，末项**自身**已经有 bounds 且唯一可见（例如菜单被快捷键/前一步打开、或单层菜单直接展开），**并且**末项的祖先链完整等于 `menuPath` 前缀（末项位于 `menuPath[0]` 顶层项的 `menu` 子树中，逐级经 `menuPath[1..last-1]` 各自的 `menu` 子节点到达；每个前缀级唯一可见）时，才直接按末项 `click(ref)`。已在第二轮审查 R2 删除「父级项自身就有子 `menu` 的 bounds 信息」这一例：父级项未展开时子 `menu` 即使带 bounds 也不能说明末项已展开，直接按末项会跳过父级展开（AXPress 对未展开子菜单结果未定义，物理点会点到不可见项）。其余一律走主路径逐级展开。快捷路径的前提是“已展开/有 bounds 且属于该路径”，不是“节点在树里”。若末项只在树里而无 bounds，**不得**直读点击。
- **重读等待窗口**（§二 3）：`readMenuBar()` 首次读取后，若 `AXMenuBar` 读不到或目标级未见带 bounds 的节点，按 100 ms 间隔重读，最多 20 次（总 2 s，与 `menuStep` 的 `20×100ms` 一致）；每次重读都是新的 snapshot（新 ref）。超过 2 s 仍未见目标 → 按错误码失败：
  - `AXMenuBar` 读不到或顶层 `menuPath[0]` 不存在 → `MENU_NOT_FOUND`；
  - 顶层存在、路径中某一级（`i >= 1`）在展开后超过 2 s 仍找不到（或名称不匹配） → `MENU_ITEM_NOT_FOUND`；
  - 同级匹配到多个可见同名项 → `MENU_ITEM_AMBIGUOUS`；
  - 驱动 `click(ref)` 返回 `STALE_REF`（菜单在此期间被关闭/重读导致 ref 失效）→ 重新从顶层开始对当前 snapshot 重试（最多 2 轮完整重试；超过则把最后一次错误包装成 `MENU_ITEM_NOT_FOUND` 或原样 `ACTION_FAILED` 作为 `failed`，具体：`STALE_REF`/`ACTION_FAILED` 归 `failed`，只有“找不到/歧义”归三个 `MENU_*` blocked 码）。
- **不盲点坐标**：只有驱动已读出的带 bounds 的菜单项才允许物理点击；物理回退使用 `click(ref)` 的驱动内路径（bounds 中心）或同 snapshot 的 bounds 中心，不使用任何录制坐标。
- **错误码**：`MENU_NOT_FOUND`、`MENU_ITEM_NOT_FOUND`、`MENU_ITEM_AMBIGUOUS` 都在 `blockingCodes`（2.1），报告条目 `status: 'blocked'`，`code` 为对应码；`message` 说明失败的路径级与观测到的名称（不写入密码等敏感内容；菜单标题可进报告）。
- **交付记录**：`click(ref)` 成功（`AXPress`）→ `delivery: 'delivered_verified'`；仅物理点击 → `delivery: 'delivered_unverified'`；沿用驱动 `click` 返回值（`Accessibility.swift:630-651`）。`StepResult.delivery` → `report-v2.ts` 的 `entry.delivery`（既有字段，`contracts-v2.ts:678`），**不把交付方式塞进 `message`**（B9）；`entry.message` 只写可读说明（如 `menu File › Open Folder`，失败时写原因）；`entry.locator` 不用于 `menu_select`（它没有元素 locator）；`entry.kind = 'menu_select'`，`entry.scope = { kind: 'app', app }`。
- **与后续步骤的关系**：`menu_select` 不硬编码“必须出现对话框”，也不强制等待 sheet；`menu_select` 结束后不改变 `expectedForeground`（`menu_select` 只做 app 激活，`activate_app` 已把 `expectedForeground` 交给该 app 的窗口；若 `menu_select` 打开 sheet，下一步 `confirmForeground` 经 2.4 B.3 放行并在放行后 `expectForeground(sheet.id)`）。后续步骤（sheet 内元素/点击）的 readiness 与 `confirmForeground`（2.4 B.3）自然等待并接受 sheet。`menu_select` 之后 `inlineRename` 不清（只 click 清）；`lastClickPoint` 不更新（菜单不是窗口点击）。
- **语义校验（`shared/src/flow-v2.ts`）**：
  - `scope.kind` 必须是 `app`（schema 已限制）；`menuPath` 至少 2 项、每项非空、相邻项不允许重复（`validateSteps` 新增规则：`menuPath[i] !== menuPath[i+1]`，违反 `fail`）。
  - `state.apps.add(scope.app)`：`validateScope` 的 `app` 分支对 `menu_select` 的 `scope` 已覆盖（`flowApps` 的 `add(step.scope)` 中 `scope.kind === 'app'` 加入 app 集合），供 `appPaths`/`validateAppPaths` 校验；`referencedApps`/`pruneAppPaths`（`workbench-edit.ts:24-37`）只按 `window`/`app`/`surface` 收集，`scope.kind === 'app'` 已覆盖 `menu_select`——但 `workbench-edit.ts` 的同文件 `'gap' | 'shell'` 特判与 `insertableKinds` 需按 §5 逐条改，见 B9。
  - `manual_checkpoint`：见 2.1 的 trigger 规则（`triggerStepId` 必须是紧邻前一步；`system_dialog` 允许 `menu_select` trigger；`trigger.scope.app === step.scope.app`；`resume.scope` 不变）。
  - `stepSupportsWindowFallback` / `windowFallbackLocators` / `windowTestInputs`：`menu_select` 不是 window scope，`stepSupportsWindowFallback` 返回 `false`（`step.scope.kind !== 'window'`）；`windowTestInputs` 无 target，返回空。

**B. sheet 内元素定位、匿名 AXCell 命名、`confirmForeground` 放行**

**B.1 匿名 `AXCell` 的命名与定位（B4，实现必须覆盖）**：

- **录制侧 · 原生（`recorder.swift` 的 `pointerIdentitySelection`，:687-758）**：现规则只接受“自带名字（`AXTitle`/`AXDescription`）且带 `AXPress`”的 `AXCell`/`AXRow`/`AXOutlineRow` 等（rank 4/3/2/1）；NSOpenPanel 的「下载」行单元格无 title/description、`fileItemIdentity`（:770-795）也拿不到文件名 → 命中落到 `pointerIdentitySelection` 末尾“无名的最近 named item 祖先或无名 role”。**扩展为覆盖匿名 item 单元格**：
  1. 对命中链上（≤ 6 层，`AXWindow`/`AXApplication` 停）遇到的 `AXCell`（或其 `AXRow`/`AXOutlineRow` 祖先）取**行内标签**：按优先级取 a) 同一行第一个 `AXCell`/`AXStaticText`/`AXTextField` 的 `AXTitle`/`AXValue`（即 `nameColumnValue`（:798-812）的逻辑，推广到“行内第一个有名字的单元”）；b) 行自身的 `AXValue`/`AXTitle`；c) 覆盖该单元格矩形（`AXPosition`/`AXSize` 与 cell bounds 相交或包含）的同级 `AXStaticText` 的 `AXValue`；d) 单元格自己的 `AXValue`/`AXTitle`/`AXDescription`。取到名字后产出 `PointerIdentity(role: "AXCell", name: label)`，`element` 为该 `AXCell`（或行内具名单元）。
  2. `fileItemIdentity` 仍优先（Finder/文件面板里有 `AXFilename`/`AXURL` 的行照旧返回文件名）。
  3. 仍无名时保持现状（返回无名 role，不猜名）。
  4. 以上取名逻辑做成纯函数 `CellLabel.resolve(candidates: [(role, name, bounds, isPressable)], rowBounds:) -> String?`（可离线单测，构造 role/name/bounds 链）。
- **录制侧 · TS（`record-v2.ts` 的 `recordClick`，:1424+）**：
  - 原生给出 `owner.role = "AXCell"`（或 snapshot 角色 `cell`）且 `owner.name` 为空时，`needsTree` 为真（现有逻辑：`!hitName && !fieldHit`）→ 走 `recordClick` 的树命名分支（`:1486-1640`）：从 `settledLookup`/`settledBefore` 的 pre-click 树或缓存里用 `contentHit(tree, event.point)` 找到命中点所在单元，用 `clickIdentity(tree, hit)`（`shared/src/locator.ts:360`：沿 item 链找最近具名节点）取到 `cell`/`row` 名字并 `toLocator(snapshot, chosen)`，产出 `role: "cell"`（或 `row`）、`name: "下载"`、`path: ["window","sheet",…,"cell"]` 的 element target（`completeFromCache` 可补 path/index）。
  - 若从树里仍命名不了（`clickIdentity` 返回 `undefined`，如匿名 cell 只有覆盖标签），用原生 `hit.name`（B.1 原生取的标签；**不是** `owner.name`）构造 element：`role` 取 `bareRole(hit.role ?? owner.role)`、`name` 取 `hit.name`、`path` 取 `nativePath(owner.path, role)`（`recorder.swift` 的 `owner.path` 对 `forClick && !menuAction` 写出，含 `sheet` 段）。第二轮审查 R3 已说明原稿的 `owner.name` 支路不可达：`owner.name` 来自 hit 自身，空时才进树命名，反过来若把 `CellLabel.resolve` 的名字写进 `owner.name` 会让 `needsTree` 变假、绕过树定位并在 `cell`/`statictext` 间漂移。实现按顺序：先树命名（`clickIdentity` → `toLocator`），树里命名失败才用 `hit.name`；`CellLabel.resolve` 的名字只经 `pointerHit`/`hit` 元数据上报，不写进 `owner.name`。
  - **原生 hit 也用于 record 决策（item 21 P2）**：`recorder.swift:596-608` 现在只在 `forClick && !isFocused && targetMatches && axOwnerMatches == true` 时读 `pointerHit`（AXIdentifier/bounds）；为让录制侧在 `isFocused` 放行后的 sheet 点击也有 `hit`/`pointerHit` 元数据，扩展为 `forClick && targetMatches && axOwnerMatches == true && !menuAction` 时也读 `hit`（仍受 `hitReadCapSeconds` 上限；安全输入已先判 gap 不读；`hitFields` 只在 `forClick` 输出）。这同时补充 `owner.name` 为空时报告可用的 `hit.name`/`hit.bounds`（item 21 P2）。
  - **结果**：s11「下载」行在录制里成为 `click element cell "下载" path […sheet…]`，而不是 `point`/`CLICK_UNPROVEN`；shim6/multi6 两套真实 fixture 的回放目标统一为 element。若真机上新 NSOpenPanel 版本 cell 完全没有可取名标签（row 的 "下载" 文本为 `AXImage` 图标无文本），作为兜底保留 point + `CLICK_UNPROVEN` 警告，并由 §2.5 的 `confirmed` 人工确认放行 dry-run——但这属于兜底，验收以 element 为准（§6）。
- **回放侧 · sheet 子树定位**：
  - sheet 在宿主窗口的 AX 树里是一个 `sheet` 节点（`Accessibility.swift` 的 `normalizedRole("Sheet") == "sheet"`）。任何 sheet 内元素（`Open Folder` 对话框里的 `button "打开"`、`textfield`、`outline`/`row`/`cell`）用**宿主窗 scope + 元素 locator** 正常定位：`resolve()` 在宿主窗 snapshot 的整棵树里找 `sheet` 子树下的控件。
  - locator 路径：录制器 `axPath()`（`recorder.swift:209-240`）从被点元素向上走到 `AXWindow` 停止，路径包含 `sheet` 段（`window → sheet → ... → button`，multi6 s5 实际为 `["window","sheet","splitgroup","button"]`）。回放按 `role+name` 先行、`path` 作 tie-breaker（`shared/src/locator.ts` 既有策略）。
  - **同名冲突**：宿主窗自身可能有同名控件（工具栏「打开」与 sheet 内「打开」）。在 `shared/src/locator.ts` 的候选匹配（`matches`，:416 起）加一条限定：**locator 的 `path` 含 `sheet` 段时，只考虑位于与 `path` 中 `sheet` 位置一致的 `sheet` 子树的候选**（即候选祖先链上存在 `role === 'sheet'` 的节点，且 `path` 的 `sheet` 段与候选 `path` 的对应段一致）；不含 `sheet` 段的 locator 不受影响。**不改** `locator.ts` 对外契约、策略枚举或 `ElementLocator` 字段。用 multi6 s5 的 `path: ["window","sheet","splitgroup","button"]` 做 fixture（§5）。
  - 对话框打开后的等待：`menu_select` 之后的第一步在宿主窗 readiness 阶段读取 snapshot；sheet 可能动画未落定，`node()` 读到 `sheet` 子树不完整时，现有 `INCOMPLETE_TREE` / `TARGET_NOT_READY` 重试路径覆盖（readiness 两次读取 + 稳定证明）。**与 #46 的配合**：绑定窗在 `menu_select` 前后没有变化（同一宿主 windowKey），所以 #46 的 recorded window number/pid 锁定继续指向宿主窗，不需要为 sheet 重新绑定。**与 #47 的配合**：path 仍是 window-rooted（`window → sheet → ...`），`RecordedPath.rooted` 只在 `AXWindow` 停止，sheet 在 `AXWindow` 之下，路径完整；#47 的旧截断路径解析（无 `sheet` 段）不受影响。

**B.2 驱动侧窗口 `role` 与 `owner_window_number` 的采集（B5 前置）**：

- `Accessibility.swift` 的 `axWindowInfo(pid:)`（:164-215）遍历 `AXWindows` 时为每个窗口附带 `role` 与（可选）`owner_window_number`：
  - `role` 永远从 **AX** 读：先读 `kAXSubroleAttribute`，`AXSubrole == "AXSheet"` → `"sheet"`；`AXSubrole == "AXDialog"` → `"dialog"`；否则 `AXRole == "AXSheet"` → `"sheet"`（兼容部分 App 只给 role 不给 subrole），`AXRole == "AXWindow"` → `"window"`，其它不写（未知）。**CGWindow 层（`windowNumber(for:)` 匹配）只作窗口号关联佐证，不决定 role**。
  - `owner_window_number`：仅对 `role == "sheet"` 的窗口，取 `kAXWindowAttribute` 指向的宿主 `AXWindow`（或沿 `AXParent` 上行到第一个 `AXWindow`），再用 `windowNumber(for:)` 匹配其 CGWindow 号；取不到则不写该字段（缺字段 ≠ 放行）。
  - 当 `AXWindows` 里没有该 sheet（NSOpenPanel 的 sheet 不总是出现在宿主 `AXWindows`，真机待确认，`docs/window-resolution.md` 第 6 节）：`axWindowInfo` 额外遍历 `AXFocusedWindow`/`AXMainWindow` 以及 `AXChildren` 的 `AXWindow`/`AXSheet` 子树，把 `AXSheet` 节点按自身 `AXPosition`/`AXSize` 匹配该 pid 的 layer 0 CGWindow 号（与 `windowNumber(for:)` 同容差 4/8 px）得到该窗口的信息，连同其宿主 `AXWindow` 匹配到的 `owner_window_number`。若仍匹配不到，该 sheet 窗口在 inventory 中就没有 `role` 字段 → 回放侧不放行（fail-closed）。
  - `WindowRecord`（`Driver.swift:103-115`）增加 `role: String?`、`ownerWindowNumber: Int?`，`windowRecords` 的两处 enrich 映射与 `windowInventory`（:243-264）输出 `role` / `owner_window_number`。`isFocused` 仍只在系统前台 app 的 AX focused/main 窗口上为真（`Driver.swift:203-220`），后台 app 的 sheet 不会被标 `is_focused`。
- Node 侧：`WindowInfo`（`client/src/desktop.ts:13-30`）增加 `role?: 'window' | 'sheet' | 'dialog'`（或字符串，未知不识别）、`ownerWindowNumber?: number`；`driver-client.ts` 的 `listWindows`（:125-148）解析 `window.role`（仅接受已知值）与 `positive(window.owner_window_number)`；`desktop.ts`/`desktop-swift.ts` 透传。旧驱动缺字段 → `role: undefined`，行为同旧版（不放行）。

**B.3 `confirmForeground` 的 sheet 放行：钥匙、位置、负例（B2、B5）**：

- **放行钥匙（全部满足才放行，`isOwnSheetSurface(binding, focused)` 辅助函数）**：
  1. `focused.role === 'sheet'`——**仅** `sheet`；`role === 'dialog'`（AXDialog）**不等于 sheet、不放行**（Electron/Chromium 的 `AXDialog` 常是普通弹层）；`role === undefined`（旧驱动/未知）不放行；`role === 'window'` 不放行。
  2. `focused.pid === binding.pid`（同进程）。**不比较**绑定侧 `binding.processInstance`（它是 JS identity 会话的 `startedAt` 字符串）与驱动侧 `focused.processInstance`（数字 pid）：实现只要求 `focused.processInstance` 在存在时等于 `focused.pid`（`focused.processInstance === binding.pid`，即驱动进程标记与 pid 自洽），缺失时按同 pid 放行（旧驱动无该字段）。XPC 文件面板进程（`com.apple.appkit.xpc.openAndSavePanelService` 的 pid）与宿主 pid 不同 → **不放行**；该 XPC 窗口在没有 `role` 且 pid 不同的情况下永远不会被当作 sheet。
  3. `focused.isFocused === true`——驱动只在系统前台 app 的 key 窗口上标真（`Driver.swift:203-220`）；`isFocused` 缺失或为 `false`（后台 app 的 sheet）→ 不放行。
  4. `focused.ownerWindowNumber !== undefined && focused.ownerWindowNumber === binding.windowNumber`——`ownerWindowNumber` 缺失 → **不放行**（不设“同 pid + 空标题 + layer 0-3”的退化证据；原稿的退化口径已删除，与 §4 口径统一为 fail-closed）。若真机确认 NSOpenPanel 的 sheet 窗口从不带 `owner_window_number`（XPC 场景），实现阶段再评估显式白名单 `xpcHost` 并另立审查，不在本设计先行放宽。
  5. `focused.title` 不参与判定（空标题与宿主标题都不影响）。
- **评估位置（B2）**：`confirmForeground`（`scope.ts:911-990`）在 `isRunnerWindow` 之后、**`focused?.id === binding.windowId` 的早期分支之前**（即 `scope.ts:923` 之前）先调用 `isOwnSheetSurface(binding, focused)`：
  ```
  if (focused && this.isOwnSheetSurface(binding, focused)) {
    this.expectForeground(focused.id);   // expectedForeground := w-<sheet号>
    return;                               // 不等待、不抛 FOCUS_INTERRUPTED、不 focus(binding)
  }
  ```
  之后的早期分支（`focused?.id === binding.windowId`、`expectedForeground` 不一致 → 12 s `sameApp` 轮询）只有在不是自家 sheet 时才走到。原稿把放行写在 `sameApp` 轮询里是错的：`scope.ts:929` 的 early 分支会先命中并进入 12 s 轮询，永远到不了 989 行的 `focus(binding)`。
- **`expectForeground(focused.id)` 后的 `expectedForeground = w-<sheet号>`**：`scope.ts` 的 `observedForeground` 仍返回 sheet 窗口（`focusedWindow()` = `listAllWindows().find(isFocused === true)`），下一次 `confirmForeground` 时 `focused.id === expectedForeground` 走 early 分支 929 行 → `expectForeground(binding.windowId)` → 返回，不抢焦点；sheet 关闭后 `observedForeground` 回到宿主窗 `binding.windowId` → 924 行分支，恢复正常。
- **`resolveWindow` 的 `activated` 回退不会把 sheet 当普通窗口（B2/B5）**：`resolveWindow`（`scope.ts:338+`）绑定候选只看**普通窗口**：
  - `owned = await identity.ownedWindows(this.desktop)`（`scope.ts:381`，来自 `listAllWindows` 的 `WindowInfo[]`）在后续所有使用前过滤掉 `window.role === 'sheet' || window.role === 'dialog'` 的条目（`const owned = raw.filter(w => w.role !== 'sheet' && w.role !== 'dialog')`；`app-identity.ts:712-734` 的 `ownedWindows` 也做同样过滤，或在 `resolveWindow` 入口统一过滤——实现取后者并在测试覆盖）。这样：
    - `matches = owned.filter(title === scope.windowTitle)`（`scope.ts:454`）不含 sheet：同名的 sheet 窗口（如标题 `Open Folder` 的 sheet）**不会进入同标题候选**（B5 ⑤），`windowIdentity` 报告的 `candidates` 也不会列出 sheet；
    - `only_window` 回退（`owned.length === 1`）、`focused`/`activated` 回退（`scope.ts:516`、`:591` 的 `visible.find(window => window.id === this.expectedForeground)`、`focused = visible.filter(isFocused === true)`）、Finder `openFinderSidebar` 刷新、`move_window` 的 `fallbackToActivated` 都不含 sheet；
    - recorded window number 路径（`scope.ts:388-452`）匹配到的是宿主窗（录制写的是宿主 windowNumber+pid），不可能是 sheet 号（录制侧折叠，B3）。
  - 若驱动未给 `role`（旧驱动），sheet 也不在 `AXWindows`（`axWindowInfo` 只覆盖 `AXWindows`/`AXFocusedWindow`/子树的 `AXSheet`），因此不会进入 `owned` 的可能性由 B.2 的 `role` 补充采集兜底；即使有遗漏，`confirmForeground` 的放行要求 `role === 'sheet'` 且 `ownerWindowNumber`，不会把未知 role 当 sheet。
- **负例（必须单测）**：
  1. 同 pid 普通第二窗（`role: 'window'`，同 app 另一文档窗）→ 仍走 12 s `sameApp` 等待，超时 `FOCUS_INTERRUPTED`；
  2. 同 pid 空标题普通窗（`role: 'window'`, `title: ''`）→ 同上，**不**放行；
  3. XPC 服务 pid 的 sheet/文件面板窗口（`pid !== binding.pid`）→ 不放行；
  4. 后台 app 的 sheet（`role: 'sheet'`, `pid === binding.pid`, `isFocused: false` 或缺省）→ 不放行；
  5. `role: 'dialog'`（AXDialog）同 pid、同宿主窗号、`isFocused: true` → **不**放行；
  6. `role: 'sheet'`、同 pid、`isFocused: true`，但 `ownerWindowNumber` 缺失或等于另一个窗口号 → 不放行；
  7. 旧驱动缺 `role` 字段（`undefined`）→ 同旧版（不放行）。
- **放行范围**：只对同 pid、AX 标记 `sheet`、`isFocused: true`、且 `ownerWindowNumber === binding.windowNumber` 的表面；同 app 的**普通**另一扇窗、`AXDialog`、XPC 进程窗口、后台 sheet 都仍按原规则（12 s 等待 / `FOCUS_INTERRUPTED`）。Installer 的既有特例（`scope.ts:976-979`）保留不动（第一层 sheet 级放行超集覆盖其常见 sheet；其“main pane 持焦而 step 按 sheet 内按钮”的场景仍由原特例处理）。
- **`requireForeground`（hover）不放行 sheet（§二 1）**：`requireForeground`（`scope.ts:1006-1020`）保持只接受 `focused.id === binding.windowId`。理由：sheet 在前台时 hover 命中主窗是“悬停在被 sheet 遮住的主窗”，与主窗在前台时语义不同；hover 是只读的，老老实实报 `HOVER_NOT_FOREGROUND`（或走 hover 既有 trusted/screen fallback），不把 sheet 前景当正常前景。原稿的 `requireForeground` 放行已删除。
- **`focusWindow`/`this.focus(binding)` 在 sheet 持焦时**：`focus(binding)` 里 `focusOwnedWindow` 把宿主窗 raise 不应关闭 sheet；若驱动 raise 后 `observedForeground` 仍是 sheet（放行场景通常不会走到 `focus(binding)`，因为 `confirmForeground` 已提前返回），既有 `observed.id !== binding.windowId` 的标题栏补点逻辑（`scope.ts:1051-1063`）不变。
- **sheet 内点击的命中判定**：`Accessibility.swift:414-478` 的 `hitTest` 比较父链 `CFEqual(node, window)`，sheet 内命中会沿 `AXSheet → AXWindow` 走到绑定窗 → `inside: true`，**无需改**；`hitTestPoint`/`pointLandsOnControl` 对 sheet 内坐标点击同样覆盖（`sheet` 子树节点在宿主窗树中）。

### 2.5 dry-run 对已确认 point click 不再报 `UNSAFE_POINT`（B6）

**现状**：`dryRunFlowV2`（`shared/src/flow-v2.ts:473-530`）对所有 `click.target.kind === 'point'` 报 `blocked/UNSAFE_POINT`；`pointTargetSteps()`（`:408-410`）用于统计；workbench 时间线对 point 目标显示「需确认」chip（`client/workbench/app.js:76-81`）；`workbench-point-confirm.test.mjs` 当前断言 point 必须“改成元素”才 `resolved`。目前 flow 契约里**没有**「已确认 point」字段。

**定位：审计标记，不是安全边界（B6 二选一，明确选前者）**：

- `target.confirmed` 是**操作者在工作台显式确认过该坐标的审计/UX 标记**，用于 (a) dry-run 不再对已确认的坐标步骤报 `UNSAFE_POINT`、(b) 工作台把「需确认」chip 变成「已确认」并展示 `by/at`、(c) 步骤被编辑后自动失效。**它不提供密码学保证**：flow 是本地 JSON 文件，任何人手工改写 JSON 并重算摘要都能通过；任何“看上去有哈希”的字段都不能替代签名。本设计**不**引入服务端签发（本迭代 workbench 是本地单进程 HTTP 服务，无持久化会话密钥与独立信任根；未来若需要可按 flow 级 `flowSha256` 或服务端 session 另立设计）。
- 摘要算法**不含密钥**，且哈希覆盖范围尽量小（见下）——它只是“这份确认针对的是当前这一步的坐标/绑定/按钮，改了就对不上”的一致性校验，不是防伪。
- **哈希校验位置**：在共享辅助函数 `confirmedPointState(flow)`（`shared/src/flow-v2.ts`，导出）中计算，**`dryRunFlowV2` 与 `workbench-edit`/`workbench-session` 的显示逻辑调用它**；**`parseFlowV2` / `validateFlowV2` / `flowV2Check` 不做哈希校验**（schema 只校验 `confirmed` 的结构：`by`/`at`/`stepDigest` 合法；哈希不匹配**不会**让 flow 解析失败，也不会让 `hashFlowV2` 变化）。
- **过期 `confirmed` 的后果**：**只让该步骤在 dry-run 中回到 `blocked/UNSAFE_POINT`**（message 说明“确认摘要与当前步骤不匹配，已失效”），整份 flow 仍可解析、可 `validate`（exit 0）、可实时回放（实时回放不看 `confirmed`，行为不变）。原稿“判据 3（该步骤之前的 flow 没有被编辑过导致它指向不同窗口上下文，由 2 覆盖）”是错的（同一 `windowKey` 的前一步 `focus_window`/`move_window`/前一步点击变了，本步屏幕落点会变但本步 `scope` 没变、哈希不变）→ **删除判据 3**，并明确不承诺覆盖“前置步骤改变导致的落点变化”。

**字段与摘要（`shared/src/contracts-v2.ts`）**：

```ts
const pointTarget = object({
  kind: T.Literal('point'),
  point: clickPoint,
  // 操作者在工作台确认过该坐标目标。审计标记，不是安全边界。
  // stepDigest = sha256(canonicalJson({ scope, point, button, count, secure }))：
  // 只覆盖步骤自身的绑定与点击参数；不含密钥、不覆盖前置步骤。
  confirmed: T.Optional(object({
    by: T.Union([T.Literal('operator')]),          // 仅 operator；为将来 auto 留位但不开放
    at: T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' }),
    stepDigest: T.String({ pattern: '^[a-f0-9]{64}$' }),
  })),
});
```

- `confirmedPointState(step)` 返回 `'confirmed' | 'stale' | 'absent'`：`absent` 无 `confirmed`；`stale` 有但 `stepDigest` 与当前 `{ scope: step.scope, point: step.target.point, button: step.button ?? 'left', count: step.count ?? 1, secure: step.secure === true }` 的 canonical JSON sha256（`shared/src/flow.ts:140` 的 `canonicalJson`）不一致；`confirmed` 一致。
- **有效（dry-run 通过）的判据**（全部满足才不再报 `UNSAFE_POINT`）：① `confirmedPointState(step) === 'confirmed'`；② 只对 `kind === 'click'`、`target.kind === 'point'`、非 `hover`、非 `secure === true` 的步骤生效（`secure: true` 的坐标点击有既有 `securePointClick` 专用校验，不走 `confirmed`）。
- **dry-run 输出**：已确认步骤的 entry 返回 `status: 'resolved'`（不新增 report-v2 枚举），`message` 说明「坐标目标已由操作者确认（by/at）；实时回放按窗口内坐标点击，窗口移动或前置步骤改变后可能失准」；`dryRunFlowV2` 整份报告 `status` 在无其它 blocked 时为 `passed`。`pointTargetSteps` 保持返回全部 point 步骤（兼容）；新增导出 `confirmedPointSteps(flow, state?)` 统计已确认数，`cli`/`mcp` 的 dry-run 摘要可带 `confirmed` 计数。
- **workbench 交互**：
  - 对 point target，`pointConfirmChip`（`client/workbench/app.js:76-81`）依据 `confirmedPointState` 显示「已确认」（`confirmed`）或「需确认」（`absent`/`stale`，stale 的 title 提示“确认已失效，需重新确认”）。
  - 新增确认操作：`workbench-edit.ts` 的 `EditOp` 增加 `{ kind: 'confirm_point', id }`（或 `StepPatch` 外的独立 op），由 `workbench-edit` 用同一个共享摘要函数写入 `{ by: 'operator', at: <ISO 毫秒 UTC>, stepDigest }`。`workbench.ts` 暴露对应 API（`workbench-point-confirm.test.mjs` 现有断言“必须改成元素”的用例需同步新增“确认坐标目标”路径，不替换现有“改成元素”路径——两条路径并存）。
  - **编辑即失效（两者都做）**：`applyStepPatch`/`mergeScope`（`workbench-edit.ts:335-440, 581-660`）与 `mergeElement`（对 `point` 目标）在 `scope`/`target`/`button`/`count` 任一被修改时**移除** `target.confirmed`（`mergeScope` 返回新对象时不再保留未知字段下的 `confirmed`——`confirmed` 本在 `target` 内，`target` 的 merge 分支改为显式丢弃旧 `confirmed`，需清 `element`/`point` 的 `confirmed` 一并不带过来）；即便手工 JSON 改了坐标留下旧摘要，`confirmedPointState` 也会判 `stale`。
  - 实时回放：`run-v2.ts:2253-2305` 的 point click 路径不看 `confirmed`，**行为不变**（本设计不改实时回放严格性）。
- **影响面**：`shared/src/contracts-v2.ts`（`pointTarget.confirmed`）、`shared/src/flow-v2.ts`（`confirmedPointState`、`confirmedPointSteps`、`dryRunFlowV2` 判据、`describePlannedStep`）、`schemas/flow-v2.schema.json` 重新生成、`client/workbench/app.js`、`client/workbench/model.js`、`client/src/workbench-edit.ts`、`client/src/workbench.ts`、测试。

## 3. 与 #46 / #47 的配合

| 主题 | 本设计行为 | 配合点 |
| --- | --- | --- |
| #46 window identity/lock | `menu_select` 是 app scope，不占用 windowKey、不写 recorded window number；sheet 折叠在宿主窗内，宿主窗的 `windowNumber/pid/bounds/observedTitle` 在录制时照旧写入相邻的 sheet 内元素步骤的 `scope` | 回放时 sheet 内步骤仍按宿主窗 recorded window number 锁定（同一宿主窗，`scope.ts:388-452`），sheet 关闭/重开不改变绑定；`confirmForeground` 的 sheet 放行基于同 pid + AX `role=sheet` + `isFocused` + `ownerWindowNumber === binding.windowNumber`，不绕过同一标题双窗的锁定选择 |
| #47 path 解析 | 录制器 `axPath()` 已穿过 `AXSheet` 且 root 于 `AXWindow`；sheet 内元素 path 形如 `window/sheet/...`（multi6 s5：`["window","sheet","splitgroup","button"]`） | #47 的 window-rooted 与旧截断路径修复不变；sheet 子树的 path 解析用同一 `resolve`；`findWindow`/`snapshot` 的 scoped path 过滤对 `sheet` 段天然可用；locator 的 sheet 子树候选限定只在 `path` 含 `sheet` 段时生效 |
| 菜单栏菜单 | `menu_select` 的菜单路径通过 `snapshotSurface('menubar')` 逐级展开读取，不依赖窗口树 path | 与 #47 无关；菜单项不写 `path`；`surface_press{app_menu_bar, menu_item}` 只在消费端等价 |
| 同 app sheet 前景 | `confirmForeground` 把**满足钥匙**的同 pid `sheet` 视为绑定宿主窗的前景（见 2.4 B.3），不改变 `binding.windowId/windowNumber`；`resolveWindow` 从 `owned` 中排除 sheet/dialog | #46 的锁定仍指宿主窗；sheet 不是同标题候选，不参与 same-title 选择与 `windowIdentity` 报告，也不进入 `activated`/`focused`/`only_window` 回退 |
| 匿名 AXCell | 录制侧用行内标签命名 `AXCell`（B4），回放侧用 sheet 子树 + path 定位 | #46 绑定不变；#47 path 不变；#47 旧截断路径（无 sheet 段）不命中 sheet 子树构件 |

## 4. 风险与影响面

- **AXPress 对菜单项 / 菜单栏项**：不同 App（尤其 Electron / 自绘菜单栏 App）的 `AXMenuBarItem`/`AXMenuItem` 是否都支持 `AXPress` 需真机验证（TextEdit、Finder、Xcode、VS Code）；不支持时走 `click(ref)` 驱动内物理点击（bounds 中心），且必须先经逐级展开使目标带 bounds；`snapshotSurface('menubar')` 能否读出逐级展开后的带 bounds 子项需真机确认（`docs/window-resolution.md:49,123` 已有子菜单未展开无 bounds 的证据，本设计据此把逐级展开设为默认）。展开失败不会盲点，只会以 `MENU_*` 失败。
- **动态菜单项名称**：本地化（File/文件）、最近打开列表、动态勾选；录制写的是录制时名称，回放到另一系统语言会 `MENU_ITEM_NOT_FOUND`，不做模糊猜测；workbench 允许手工改 `menuPath`。`menu_select` 不承诺触发方式一致（菜单点击 vs 快捷键）。
- **sheet 内点击的判定（原生）**：`focusSheetNumbers` 依赖 sheet 的 CGWindow 能被 `windowNumber(for:)` 用位置/尺寸匹配到（偏移 ≤ 4/8 px）且 layer 0（采样里 sheet 是 `visible: true, focused: true` 的 CGWindow，但 layer 号需真机确认）；若匹配不到，集合为空，仅保留折叠行为（点击仍 gap），不会误放行。`sheetNumbers` 只在 `AXFocusedWindow`/`AXMainWindow` 是 `AXSheet`/`AXDialog` 时非空，后台 sheet 不参与 `isFocused`。
- **`confirmForeground` 放行边界**：只对 role=`sheet`（AXSubrole 优先）、同 pid、`isFocused: true`、`ownerWindowNumber === binding.windowNumber` 的表面；`AXDialog`、同 pid 普通第二窗、空标题普通窗、XPC pid 窗口、后台 sheet、缺 `role`/缺 `ownerWindowNumber` 全部不放行（负例见 2.4 B.3）。NSOpenPanel 的 sheet 是否出现在宿主 `AXWindows` 需真机采样；未出现在 `AXWindows` 时由 `AXFocusedWindow`/`AXSheet` 子树 + CGWindow 几何匹配补 `role`/`owner_window_number`，仍拿不到则 fail-closed（不放行，行为同旧版 12 s → `FOCUS_INTERRUPTED`），不退化放宽。
- **匿名 AXCell 取名**：NSOpenPanel 不同版本（macOS 14/15）的“下载”行 AX 结构不同（`AXOutlineRow` vs `AXRow`、cell 内是 `AXStaticText` 还是 `AXImage` + `AXTextField`）；`CellLabel.resolve` 的优先级覆盖四种来源，真机采样确认优先顺序；全部取不到时兜底 point + `confirmed`（§6 验收以 element 为准，若不成立需回到设计评审）。
- **dry-run 确认可被误用（审计标记）**：`confirmed` 可被手工伪造/重算，它只阻止“忘了确认”与“编辑后旧确认残留”，不阻止有意绕过；`message` 明示「坐标随窗口移动可能失准」；不把确认放进录制器自动产物；`stepDigest` 不含前置步骤，前一步 `move_window`/点击改变落点不会使确认失效（已从判据删除，不承诺）。
- **`resolveWindow` 过滤 sheet 的副作用**：若某步骤确实需要绑定一个 AXDialog/AXSheet 作独立窗口（历史 flow 可能把 sheet 当窗口），过滤后该 flow 会走 `WINDOW_NOT_FOUND`/`AMBIGUOUS_TARGET`——这是本设计“sheet 不是窗口”口径的预期结果；旧 flow 中若存在以 sheet 名为 title 的 `focus_window`（如 multi6 的 `windowKey 2`），`resolveWindow` 过滤后该窗口不在 `owned`，这类旧 flow 需要重录或手工删步骤，设计文档在 §6 旧 flow 回归里注明「仅断言解析/哈希不变，回放行为以 sheet 折叠后新录为准」。因此实现对 **`owned` 的过滤按 `role === 'sheet'`/`'dialog'` 进行，并作为独立小改动与文档同提交**，旧 flow 的 `hashFlowV2` 不变（不涉及 schema）。
- **`record-v2` 首步前菜单/启动噪声**：`AXMenuItem` 首步前不丢；`AXMenuBarItem` 不计数；`menu_select` 后紧跟 gap 不丢首步（§二 8 测试）。`EMPTY_RECORDING` 判定本身不变（`record-v2.ts:4223`）；若真机仍有 sheet 点击成 gap 被 startup 丢，属 B4/2.3 判定失败，需查原生事件而不是放宽 startupDropped。
- **item 21 P0（gap detail 可观测性）**：与 B 设计关系不大，**不在本设计范围**（§二 7）；实现若顺带做 `CAPTURE_GAP.detail` 透传/`UNSUPPORTED_CLICK` 带 point/owner/phase 的 warning，另立小任务，不阻塞本设计。
- **旧客户端读新 flow**：含 `menu_select` 的 flow 在旧客户端报 schema mismatch；发布说明需写明。
- **`confirmed` 字段与 `workbench-point-confirm.test.mjs`**：现有用例断言 point 必须改成元素；新路径“确认坐标目标”会增加通过方式，测试需保留“改成元素”断言并新增确认用例（§5）。

## 5. 预计改动文件与测试

### 产品代码（实现阶段，本次不改）

| 文件 | 改动 |
| --- | --- |
| `shared/src/contracts-v2.ts` | 新增 `menuPath`/`menuSelectStep`（`minItems: 2, maxItems: 4`，无 `name`/`identifier`/`itemRole`）；`entryKind` 加 `menu_select`；`pointTarget.confirmed`（`by`/`at`/`stepDigest`）；`report-v2` `entry.delivery` 已存在无需改 |
| `shared/src/flow-v2.ts` | `validateSteps`：`menu_select` 的 `menuPath` 非空/无相邻重复；`manual_checkpoint` trigger 规则（`triggerStepId` 紧邻；`system_dialog` 允许 `menu_select`；`trigger.scope.app === step.scope.app`）；`flowApps`/`scopeLabel`/`describePlannedStep`（`menu_select` 路径展示，`PlannedStepV2.menuPath?`）；`confirmedPointState`/`confirmedPointSteps`；`dryRunFlowV2` 已确认/过期判据；`pointTargetSteps` 兼容；`parseFlowV2`/`hashFlowV2` **不改写** `surface_press` |
| `shared/src/locator.ts` | `matches()`：locator `path` 含 `sheet` 段时限定候选在其 `sheet` 子树内；`clickIdentity` 不变（B4 复用） |
| `shared/src/contracts.ts` | 新错误码 `MENU_NOT_FOUND`/`MENU_ITEM_NOT_FOUND`/`MENU_ITEM_AMBIGUOUS` 加入 `errorCode` 列表 |
| `client/src/capture-protocol.ts` | `CaptureOwner.menuPath`/`menuPathTruncated` 字段与解析（字符串数组 ≤ 4 项、每项 ≤ 256；布尔）；`hit`/`pointerHit` 已在 `CaptureHit`（`role/name/identifier/bounds`） |
| `client/src/record-v2.ts` | `consume`：`AXMenuItem`/`AXMenuBarItem` 在 `startupOpen` 判定前拦截（`AXMenuBarItem` 静默忽略、不计数）；`onClick`：`recordMenuSelect`（截断/过浅不产步骤 + `MENU_PATH_TOO_DEEP` 警告、不产 gap；无 app 首步前丢弃/之后 `CLICK_OUTSIDE_WINDOW`；`pendingGapClick` 先 flush；不占 `bindings`/`lastClick`）；`recordClick`：无名 `cell` 走树命名、树里命名失败用原生 `hit.name` 命名成 element（含 `owner.path` 含 `sheet`；R3，不写 `owner.name`）；`startupDropped` 注释更新；`stepAppId`（`record-v2.ts:4350`）对 `menu_select` 走 `scope.kind === 'app'` 分支取 app；`record-v2.ts:1685/1739/2928/3947/4154` 等 `kind === 'click'` 特判确认不受 `menu_select` 影响（`menu_select` 不产生 click 时间/双击合并） |
| `client/src/run-v2.ts` | `blockingCodes`（:111）加 `MENU_*` 三码；`inputKinds`（:126）加 `menu_select`；`dispatch` 新 `case 'menu_select'` → `menuSelectStep`；`menuSelectStep`（激活 app、`snapshotSurface('menubar')`、逐级展开主路径 + 直读快捷路径、`readMenuBar` 100ms×20 重读、`STALE_REF` 重试、错误码、`delivery`）；`surface_press{app_menu_bar, menu_item}` 在 `dispatch` 走等价 `menuSelectFromStep`（消费端，不改写 step）；`switchesWindow`（:536）对 `menu_select` false；`pendingWindowSwitch` 不重置；`windowTestInputs` 对 `menu_select` 返回空；report `entry.delivery` 用既有 `result.delivery` |
| `client/src/scope.ts` | `WindowInfo` 新字段 `role`/`ownerWindowNumber` 使用；`isOwnSheetSurface(binding, focused)`（role=sheet、同 pid、`isFocused===true`、`ownerWindowNumber===binding.windowNumber`）；`confirmForeground` 在 `scope.ts:923` 早期分支**之前**放行并 `expectForeground(focused.id)`；`requireForeground` **不放行** sheet（不改）；`resolveWindow` 的 `owned` 过滤掉 `role === 'sheet' \|\| role === 'dialog'`（:381 及 `app-identity.ts:712-734` `ownedWindows` 同步过滤），同标题候选/activated/focused/only_window 不含 sheet |
| `client/src/app-identity.ts` | `ownedWindows` 过滤 sheet/dialog（或 `resolveWindow` 统一过滤，实现二选一并在测试固定） |
| `client/src/desktop.ts` / `desktop-swift.ts` / `driver-client.ts` | `WindowInfo.role?: 'window' \| 'sheet' \| 'dialog'`、`ownerWindowNumber?: number` 透传；`listWindows`（`driver-client.ts:125-148`）解析 `role`/`owner_window_number`；`snapshotSurface('menubar')` 类型校验（已存在，补 `menubaritem` 节点/无 bounds 的处理） |
| `client/src/workbench-edit.ts` | `referencedApps`/`pruneAppPaths`（:24-37）已在 `scope.kind === 'app'` 分支收集 `menu_select` 的 app，但同文件 `'gap' \| 'shell'` 特判与 `insertableKinds`（:189-191）需核对（`menu_select` 不可手插或按决定加 `menu_select` 为可插入？本设计：`insertableKinds` **加** `'menu_select'` 允许手工插入菜单步骤，插入默认 `menuPath: []` 无效 → 改为插入时要求给 `menuPath`，或**不加**，只允许编辑既有 `menu_select`——选择：**不加** `insertableKinds`，只允许编辑既有步骤（避免空路径）；`patchFields` 无新字段；`confirm_point` 新 op；`mergeScope`/`mergeElement` 清除 `confirmed`；`menu_select` 的 `StepPatch.menuPath` 新增字段或独立 `update_menu_path` op（实现取 `patchFields` 加 `'menuPath'` 并校验 `minItems 2, maxItems 4`） |
| `client/src/workbench.ts` / `client/src/workbench-session.ts` | `confirm_point` API 与步进统计；`workbench-session.ts:377/405` 的 `'gap' \| 'shell'` 特判对 `menu_select` 走 `scope` 分组（app scope，已覆盖） |
| `client/src/cli.ts` | `cli.ts:1052` 的 clicks 质量统计只统计 `click`（不改）；新增 `MENU_PATH_TOO_DEEP` 警告文案；dry-run 摘要 `confirmed` 计数（可选） |
| `client/src/viewer.ts` | `kindLabels`（:68-71）加 `menu_select: '菜单选择'`；`errorSection`（:318-324）加 `entry.kind === 'menu_select' ? '菜单栏路径逐级展开并选择菜单项'` |
| `client/src/workbench-batch.ts` | `MENU_NOT_FOUND`/`MENU_ITEM_NOT_FOUND`/`MENU_ITEM_AMBIGUOUS` 归 `locator` 类（:397 附近） |
| `client/workbench/app.js` | `KIND_TONES`（:59-67）加 `menu_select: 'accent'`；`KIND_ICONS`；动作摘要（:264-268）`case 'menu_select': return \`菜单 ${action.menuPath.join(' › ')}\``；编辑入口（:1746）`menu_select` → `v2MenuPathDialog`（改 `menuPath`/`scope.app`，不可改 window 目标）；`pointConfirmChip`（:76-81）依据 `confirmedPointState` 显示「已确认」/「需确认」；确认按钮 |
| `client/workbench/model.js` | `KIND_LABELS`（:6-14）加 `menu_select: '菜单选择'`；`v2StepSummary`（:532 附近）`case 'menu_select': return \`菜单 ${step.menuPath.join(' › ')}\``；`V2_TARGET_KINDS` 不含 `menu_select` |
| `server/web/app.js` | `FLOW_KIND_LABELS`（:143 附近）加 `menu_select: '菜单选择'` |
| `client/native/recorder.swift` | `focusedWindowInfo()` 返回 `sheetNumbers`（仅 `reported` 为 AXSheet/AXDialog 时解析 sheet 自身 CGWindow 号）；`noteFocus` 维护 `focusSheetNumbers`；`pointerEvidence()` 用 `onFocusedSurface`；`menuItemIdentity`/新增 `MenuPath.collect` 写 `owner.menuPath`/`menuPathTruncated`（`menuAction` 仍只对 `AXMenuItem`）；`pointerIdentitySelection` 的 `CellLabel.resolve` 行内命名（B4）；`pointerHit` 读取条件扩到 `forClick && targetMatches && axOwnerMatches == true && !menuAction`（item 21 P2）；`owner.path` 对匿名 cell 的 `identityElement` 正确写（含 sheet 段） |
| `client/native/recording-pointer.swift` | `GlobalPointerEvidence` 注释/字段说明；`fields(forClick:)` 条件不变（`isFocused` 由 `pointerEvidence` 传入） |
| `client/native/focus-evidence.swift` | 纯函数 `onFocusedSurface(stackWindow:focusWindow:sheetNumbers:stackPid:focusPid:)`、`CellLabel.resolve(...)`、`MenuPath.collect(...)`（可离线单测） |
| `client/native/driver/Accessibility.swift` | `axWindowInfo` 采集 `role`（AXSubrole 优先：`AXSheet`→sheet、`AXDialog`→dialog，回退 AXRole）与 `owner_window_number`（sheet 的宿主 AXWindow 匹配号）；覆盖不在 `AXWindows` 的 sheet（`AXFocusedWindow`/`AXSheet` 子树 + CGWindow 几何）；`menu`/`menubar` surface 的注释（refs 每次 `surface()` 重置、未展开项无 bounds） |
| `client/native/driver/Driver.swift` | `WindowRecord` 加 `role`/`ownerWindowNumber`；`windowRecords` 两处 enrich 传递；`windowInventory` 输出 `role`/`owner_window_number` |
| `schemas/flow-v2.schema.json`、`schemas/report-v2.schema.json` | `npm run schemas:write` 重新生成（与契约改动同提交；`npm run build` drift 检查） |
| `docs/window-resolution.md`（:49,123）、`docs/support-matrix.md` | sheet 放行钥匙与负例、菜单逐级展开与未展开无 bounds、匿名 AXCell 命名的当前行为 |

### 测试计划

- `client/test/flow-v2.test.mjs`：
  - `menu_select` schema/语义：`scope` 必须 app（window scope 拒绝）；`menuPath` 少于 2 项/超过 4 项/空串/相邻重复拒绝；额外字段（含旧版 `name`/`identifier`/`itemRole`）因 `additionalProperties: false` 拒绝；`entryKind` 接受 `menu_select`；`manual_checkpoint`：`triggerStepId` 非紧邻拒绝、`secure_input` 不接受 `menu_select` trigger、`system_dialog` 接受且 `trigger.scope.app !== step.scope.app` 拒绝；旧 `click`/`key` trigger 规则不变。
  - `surface_press{app_menu_bar, menu_item}` 旧 fixture：`parseFlowV2` 输出与 `hashFlowV2` 与旧版逐字节一致（不被规范化改写）。
  - 旧 flow 回归：`examples/*.flow.json` 与 `client/test/fixtures` 的 v2 flow 解析/validate 通过且 `hashFlowV2` 快照不变（含 `examples/global-two-apps.flow.json` 等）。
  - `pointTarget.confirmed`：结构合法/非法；`confirmedPointState`：正确摘要 → `confirmed`；改 `point`/`button`/`count`/`scope`（含 windowNumber/pid/windowTitle 任一）→ `stale`；无 confirmed → `absent`；`dryRunFlowV2`：已确认 → `resolved/passed`（message 含 by/at），过期 → `blocked/UNSAFE_POINT`，`secure: true` 不因 confirmed 放行，`hover` 不适用；**`parseFlowV2`/`validateFlowV2` 对过期 confirmed 不抛错**（单测固定该行为）；伪造摘要（手算 sha256）→ 文档 `passed`（说明它是审计标记不是安全边界，测试固定这一已知边界）。
  - `flowApps`/`stepSupportsWindowFallback`/`describePlannedStep` 对 `menu_select` 的分支；`appPaths` 校验。
- `client/test/record-v2.test.mjs`：
  - `AXMenuItem` 事件（带 `menuPath`、`decision: record`）→ `menu_select`，无 gap、不推进 `focusGeneration`、不占 `bindings`；
  - 首步前 `menu_select` 不丢、不计 `startupDropped`；`AXMenuBarItem` 点击（`decision: gap`）不产步骤、不产 gap、**不计 `startupDropped`、无 `CAPTURE_STARTUP` warning**；
  - `menuPathTruncated: true` → 不产步骤 + `MENU_PATH_TOO_DEEP` 警告、不产 gap；`menuPath.length === 1` → 不产步骤、不产 gap；无 `app` → 首步前 `startupDropped` / 之后 `CLICK_OUTSIDE_WINDOW`；
  - `pendingGapClick` 与 `menu_select` 共存先 flush；`menu_select` 后紧跟 `decision: gap` 的 sheet 外点击 → `menu_select` 保留为首步（§二 8）；`menu_select` 不触发 `lastClick` 双击合并；
  - sheet 点击 `decision: record`（原生已判 `isFocused`，`owner.windowNumber = 宿主窗号`）→ 普通元素点击、无 gap、`current.key` 不变；sheet 点击 `decision: gap` 仍为 gap（负例）；
  - **B3**：sheet 内 element 点击 → 关闭 sheet（无 focus 事件/代数不变）→ 立即主窗 element 点击 → 无 `focus_window`、无 `CAPTURE_SCOPE_UNVERIFIED` gap、步骤连续；
  - **B4**：匿名 `AXCell`（owner.role `AXCell` 无名 + pre-click 树里有 `cell "下载"`）→ element `{role:'cell', name:'下载', path:[... 'sheet' ...]}`；树里无名但原生 `hit.name` 有值 → element（`nativePath`；R3）；两者都无名 → point + `CLICK_UNPROVEN`（兜底）；用 multi6/shim6 fixture 的事件流构造；
  - 暂停期菜单/普通点击不出现事件（原生 `phase == .paused` 直返；TS 侧收到 `CAPTURE_GAP(detail: pause_input)` → `PAUSE_INPUT_IGNORED`，不产 `menu_select`/`click`）；非前台窗口点击（`decision: gap/navigate`）仍不产 click；
  - `EMPTY_RECORDING`：只有被 startup 丢的事件（无 app/无窗口）仍抛 `EMPTY_RECORDING`（行为固定）。
- `client/test/run-v2.test.mjs`：
  - `menuSelectStep`：mock `snapshotSurface('menubar')` 树（顶层 `menubaritem` 有 bounds、子 `menuitem` 未展开无 bounds）→ 默认逐级展开：先 `click` 顶层 ref → 重读返回新 ref 树（下一级有 bounds）→ `click` 末项 req → `delivery`；直读快捷路径仅当末项已有 bounds；`STALE_REF` 重试；节点在树但无 bounds **不得**直读点击；同名不可见项不计歧义、多个可见同名 → `MENU_ITEM_AMBIGUOUS`；顶层缺失/`AXMenuBar` 读不到 → `MENU_NOT_FOUND`；中间级找不到 → `MENU_ITEM_NOT_FOUND`；`AXPress` 失败 → 物理点 bounds 中心（`delivered_unverified`）；重读 100ms×20 后失败；
  - `blockingCodes` 含三个 `MENU_*`（mock fault → entry `status: 'blocked'`）；`inputKinds` 含 `menu_select`（安全输入/系统对话框时被 `guardSecureInput`/`SYSTEM_DIALOG_VISIBLE` 拦截）；`pendingWindowSwitch` 行为（`activate_app` → `menu_select` → `click` 仍做 readiness；`menu_select` 不置位、不重置）；
  - `surface_press{app_menu_bar, menu_item}` 走等价 `menuSelectFromStep`（消费端等价，step 对象不变）；
  - `entry.delivery` 记录交付方式、`entry.message` 只含可读路径说明；
  - sheet 内元素：宿主窗 snapshot 含 `sheet` 子树时解析（用 multi6 s5 的 `path: ["window","sheet","splitgroup","button"]` fixture；工具栏同名「打开」与 sheet 内「打开」，`path` 含 sheet 的 locator 只命中 sheet 子树）；无 sheet 段 locator 不受影响；
  - `confirmForeground` 正负例（用 fake desktop 的 `list-windows`）：同 pid `role: 'sheet'` + `isFocused: true` + `ownerWindowNumber === windowNumber` → 放行且在 929 早分支之前（无需 12 s，`foreground === 'w-<sheet号>'`）；同 pid 普通第二窗 → 12 s 等待/`FOCUS_INTERRUPTED`；同 pid 空标题普通窗 → 不放行；XPC pid → 不放行；后台 sheet（`isFocused: false`）→ 不放行；`role: 'dialog'` → 不放行；`ownerWindowNumber` 缺失/不匹配 → 不放行；旧驱动无 `role` → 同旧版；`requireForeground`（hover）在 sheet 前景 → `HOVER_NOT_FOREGROUND`；`resolveWindow` 同标题候选/`activated`/`focused`/`only_window` 不含 `role: 'sheet'`/`'dialog'` 窗口；sheet 关闭后 `observedForeground` 回到宿主窗 `binding.windowId` 正常走 924 分支；
  - s11 形状 mock 流 fixture（`client/test/fixtures`：multi6 8 步 + `menu_select` 替换 s3/s4）离线走查：steps ≥ 11 的 s11 形状版本，无 `WINDOW_NOT_FOUND`/`FOCUS_INTERRUPTED`/`UNSAFE_POINT`。
- `client/test/desktop-swift.test.mjs` / `driver-client` 测试：`list-windows` 的 `role`/`owner_window_number` 透传（已知值、缺省、非法值被忽略为 `undefined`）；`hitTestPoint` sheet 内 `inside: true`。
- `client/test/recording-pointer-tests.swift` / `recording-focus-tests.swift` / `focus-evidence-tests.swift`：
  - `onFocusedSurface`：sheet 号命中且 stackPid==focusPid → true；宿主窗号 → true；sheet 在集合但 pid 不同 → false；`sheetNumbers` 为空（宿主主窗在焦、后台）→ sheet 窗口 false；
  - `MenuPath.collect`（构造 role/title 链）：`["File","Open Folder"]`；5 层 → `truncated = true`；空标题层不可用；`AXMenuBarItem` 命中不返回 `menuAction`；
  - `CellLabel.resolve`：行首具名 statictext、cell 自身 value、覆盖标签、行 value 四种来源与优先级；无名 → nil；
  - sheet 折叠不变（`isTransientSurface` 既有测试）；`settleHeldPress`/启动路径不丢 `menu_select`（TS 侧覆盖）。
- `client/test/workbench-edit.test.mjs` / `workbench-point-confirm.test.mjs`：
  - `confirm_point` 写入 `stepDigest`（时间 UTC 毫秒格式）；改 point/button/count/scope 后 `confirmed` 被清除、手工保留旧摘要 → `stale`；chip 文案「需确认/已确认/已确认（失效）」；
  - **既有 `workbench-point-confirm.test.mjs` 断言“必须改成元素”的用例保留**，新增“确认坐标目标”路径（两条并存：改成元素 或 确认后 dry-run `passed`）；`menu_select` 展示/编辑表单（`v2MenuPathDialog`，`menuPath` 校验）；`referencedApps`/`pruneAppPaths` 保留 `menu_select` 的 `appPaths`；`workbench-batch.test.mjs` 错误分类。
- `client/test/mcp-tools.test.mjs`：`cuekeeper_validate_flow`/`cuekeeper_dry_run_flow` 的 `menu_select` 与 confirmed point 输出字段（`confirmed` 计数、blocked 条目）。
- `client/test/viewer` / workbench DOM 测试：`menu_select` 的中文 kind/标签/摘要（`app.js`、`model.js`、`viewer.ts`、`server/web/app.js`）。
- 回归：现有 `client/test/*.test.mjs`（尤其 `workbench-point-confirm`、`workbench-edit`、`scope-focus`、`window-identity`、`run-v2`、`flow-v2`、`mcp-tools`）、Swift 测试脚本（`npm run test:pointer` 等）、`npm test`、`npm run build` 的 schema drift 检查。

## 6. 验证计划与验收标准（真机，桌面空闲后；不阻塞本设计）

**验收标准（原文，B7）**：

> 按原 11 步路径录出多步 flow，gaps 为空，在最新 main 上 headed 回放全部通过；dry-run 不再因已确认的点击报 UNSAFE_POINT。

**量化验收（全部满足才算通过）**：

| 编号 | 标准 | 量化判据 / 检查方式 |
| --- | --- | --- |
| A1 | 原 11 步路径录制成功 | 录出 flow `steps.length >= 11`；`gaps.length === 0`（flow 无 `kind: 'gap'` 步骤）；录制 warnings 中无 `CAPTURE_STARTUP`（`CAPTURE_STARTUP` warning 数 = 0）、无 `EMPTY_RECORDING`；flow 中无 `focus_window` 的 `title` 为 sheet 名（如 `"Open Folder"`，即不再出现 multi6 `windowKey 2`） |
| A2 | 前置校验通过 | `cuekeeper validate <flow>` exit code 0；`cuekeeper dry-run <flow>`（或 `--dry-run`）报告 `status: 'passed'`；报告无 `blocked` 条目；`pointTargetSteps` 中**已确认数 ≥ point 步骤数**（即未确认的 point 步骤 = 0；点步骤数 `pointSteps <= confirmedPointCount`）；菜单步骤存在：flow 至少 1 个 `menu_select`（`menuPath: ["File","Open Folder"]` 或对应语言） |
| A3 | headed 回放通过 | headed（非离线）`cuekeeper run` 报告 `status: 'passed'`，entries 总数 = flow 步骤数，其中无 `code` 为 `WINDOW_NOT_FOUND`、`FOCUS_INTERRUPTED`、`UNSAFE_POINT`、`MENU_NOT_FOUND`、`MENU_ITEM_NOT_FOUND`、`MENU_ITEM_AMBIGUOUS` 的条目；`menu_select` 条目 `status: 'passed'` 且 `delivery` 存在（`delivered_verified` 或 `delivered_unverified`）；s4（打开对话框）之后的 sheet 内步骤 `status: 'passed'` 且 `locator` 命中 `sheet` 子树 |
| A4 | 匿名 AXCell 成为 element | 「下载」行步骤 `kind: 'click'`、`target.kind: 'element'`（`role` 为 `cell`/`row`/`statictext`，`name` 非空，`path` 含 `sheet` 段），chip 不是「需确认」。**无兜底豁免**（R4）：若真机 4 种取名来源都取不到而降级 point，**A4 记不通过**并进入设计复审；不得以「已确认」或 dry-run 通过替代 element 作为 A4 通过条件（workbench 的「确认坐标目标」只是审计/UX 标记，见 §2.5） |
| A5 | 回归 | `npm test`、`npm run build`（schema drift 无差异）、Swift 测试脚本全绿；旧 `examples/*.flow.json` 与 `client/test/fixtures` v2 flow `hashFlowV2` 快照不变 |

**真机用例清单**（对应上述已知失败与 B 项；桌面空闲后执行，不阻塞设计评审）：

1. **11 步路径录制 → validate → dry-run → headed 回放全通过**（A1–A3）：在 VSCode 上按原 11 步路径重录（File → Open Folder → 打开/取消 → 下载行 → …）：检查 flow 中出现 `menu_select`（`menuPath` 两段）、`window/sheet/...` element 点击（下载行见 4）、`gaps` 为空；hot/pause 无；validate exit 0；dry-run `passed`；headed 回放 `passed`，s4 不再 `WINDOW_NOT_FOUND`。
2. **菜单逐级展开 / 多级子菜单**（B1）：TextEdit、Finder、Xcode、VS Code 各录制并回放一个菜单项：确认 `AXMenuBar` 树里未展开子菜单项无 bounds；顶层 `AXMenuBarItem` 有 bounds 且 `click(ref)` 展开；逐级展开后重读的下一级 ref 有效；`AXPress` 可用性（`delivered_verified` vs 物理 `delivered_unverified`）；8 步（s11）中单级菜单（File → Open Folder）走逐级展开成功。**按第一轮报告加强**：在真实 app 中找跨菜单同名与父子路径同名项（注意 flow v2 禁止相邻同名层，如 `View › As PDF › As PDF` 不是合法 flow；使用同名前缀链与跨菜单同名项，如 `View › Export › As PDF` 与 `File › Export › As PDF` 并存），确认只按路径前缀链命中的末项，不按到其他菜单同名项；核对 `AXMenuBar` 实际树深度是否命中 `barItems` 的深度 3 fallback、菜单项是否可能出现 `name` 缺失而 `value` 等于标题（实现只按 `name` 匹配），以及目标顶层菜单已展开但末项未展开时主路径按顶层项的行为；确认 `activateMenuBar` 后前台 app 确实切换（未切换应 fail-closed 为 `MENU_NOT_FOUND`，不盲按）。
3. **sheet 内点击与关闭后回到主窗点击**（B3）：录「File → Open Folder → 点 sheet 内元素 → 取消/打开关闭 sheet → 立即点主窗元素」：`gaps` 长度 0；flow 无 `focus_window`（`title` 为 sheet 名）；回放该段 `confirmForeground` 放行不等待 12 s、sheet 关闭后下一主窗步骤回到 924 分支正常通过；同时核对 `list-windows` 中 sheet 的 `role='sheet'`、`owner_window_number=宿主窗号`、`is_focused=true`（sheet 样品用 §6 用例 9 的 CKSheetTest；TextEdit `Cmd+O` 在 macOS 27.2.1 是独立标准窗口，不能当 AXSheet 样品），且单窗口宿主记录不被覆盖成 sheet（同用例 9/10）。**按 R1 前置复核**：先在真机记录 `focus_window`（含 `windowKey 2`）的产生点（`ensureScope`/`claim` 调用处的 `reported`/`axWindow`/`owned` 日志），确认是否仍出现以 sheet 名为 title 的 `focus_window`；若出现，按复核到的产生点再定修法（本轮不做无证据的猜测性修改）。
4. **匿名 AXCell**（B4）：在 NSOpenPanel 的「下载」行点击，录制 flow 产 `element cell "下载"`（或 `row`）带 `sheet` path；chip 不显示「需确认」；回放 `locator` 命中 sheet 子树。
5. **首步前菜单项点击 / 首步前 gap**（B7 ②③）：开始录制后立即点菜单项（500 ms 内）→ flow 首步为 `menu_select`、不丢、无 `CAPTURE_STARTUP`；同一轮中首步前无窗口的桌面点击仍被当启动噪声丢（`startupDropped` 计数但不影响首步）；全部事件都无 app/无窗口时仍按现状 `EMPTY_RECORDING`（行为确认）。
6. **焦点丢失后再回前台再点**：切到别的 App 再切回宿主窗，首次点击按既有 recovering 规则（不再因 sheet 折叠误判）；切回后 sheet 仍在前台时 `confirmForeground` 放行。
7. **HUD 暂停期点击不进 flow**（item 21 回归）：录制中 ⌃⌥P 暂停 → 在宿主窗/sheet 内点击 → 恢复：flow 无该点击步骤、`PAUSE_INPUT_IGNORED` 警告存在、无 `menu_select`；非前台窗口点击（另一 App 在前台时点宿主窗）仍不产 `click`（`navigate`/`gap`/`UNSUPPORTED_CLICK` 按既有路径），sheet 放行没有放宽到「非前台也 record」（`isFocused` 只在焦点表面成立）。
8. **dry-run 与 confirmed**：原 11 步 flow 中若仍有 point（兜底场景）：未确认 → `blocked/UNSAFE_POINT`；工作台确认 → `passed`；改 scope 或坐标后再 `--dry-run` → 重新 `blocked`；工作台 chip 从「需确认」变「已确认」；工作台“确认+改字段”不静默丢确认，且改字段后把字段恢复原样时确认按钮文案回到「确认该坐标目标」并重新可用。
9. **AXSheet 窗口属性采样**（B2/B5）：**样品改用自建单窗口 AppKit 宿主 `CKSheetTest`**（基线证据 `~/.cuekeeper/verification/s11-baseline-72728a7/tools/verification-host/sheet_host.swift`，仓库当前不包含该宿主源码；以 `beginSheetModal` 呈现真实 `NSOpenPanel`），并保留 TextEdit `Cmd+O` 作独立标准窗口对照。
   - **CKSheetTest**：核对 sheet **不在宿主 `AXWindows` 中**也能经 `AXFocusedWindow`/`AXSheet` 子树 + CGWindow 自身帧匹配被 `list-windows` 枚举，且自带 `role: "sheet"`、`owner_window_number` 为宿主窗号且 ≠ sheet 自身窗号、`is_focused: true`（前台时），宿主仍为 `role: "window"`（`role`/`owner_window_number` 未被覆盖）；记录前台 → 后台 → 回前台 → 关闭过程中 sheet 的 `is_focused` 为 `true → false → true → 关闭`，关闭后宿主恢复焦点（`is_focused: true`、`AXFocusedWindow` 回宿主 `AXWindow`）。
   - **TextEdit 对照**：验证 `Cmd+O` 打开的是独立标准窗口——独立面板与文档窗各为 `role: "window"`，面板无 `owner_window_number`，关闭面板后焦点回文档窗（不出现 `role: "sheet"`）。
   - 若 sheet 拿不到 `owner_window_number`，记录并保持 fail-closed（不放行）——此时不判本设计通过，回到设计评审决定是否加 `xpcHost` 白名单。
10. **sheet CGWindow 几何、layer 与录放**（B2/B3/B5）：在 **CKSheetTest** 上把同一时刻的 `AXSheet` frame 与同进程 sheet CGWindow 配对，核对窗号、layer、可见性（sheet 自身 CGWindow 为 layer 0、onscreen），按 4/8 px 位置/尺寸阈值核对偏差（`focusSheetNumbers` 可解析）；**保留录制与 headed 回放证据**：在 sheet 内点一次元素，关闭 sheet 后立即在主窗点一次，核对窗口归属、录制无 gap/无 sheet 名 `focus_window`、headed 回放通过，且该段焦点确认（`confirmForeground`）耗时不到 12 s（未等满 same-app grace、不报 `FOCUS_INTERRUPTED`）。同时核对单候选 `owned.count == 1` 兜底是否触发（由 `list-windows`/构造说明记录）、宿主记录未被覆盖成 sheet，并核对 `recorder.swift` 旧 `windowNumber(for:)` 计算的 `sheetNumbers` 是否误用单窗口兜底拿到宿主号及 `list-windows` 的 `drive`/`sheetNumbers` 输出。sheet 不在 `AXFocusedWindow` 时 `sheetNumbers` 为空须按源码/可观测字段核对。
11. **旧 flow 回归**：不含 `menu_select` 的旧 flow（`examples/*`、`client/test/fixtures`）解析/哈希/validate/dry-run 行为不变（`hashFlowV2` 快照断言）；旧 flow 里若存在以 sheet 名为 title 的 `focus_window`，在 `resolveWindow` 过滤 sheet 后回放行为按 §4 风险说明处理（不承诺回放通过，只保证解析不变）。
12. **旧客户端读新 flow**：旧版客户端对含 `menu_select` 的 flow 报 schema mismatch（预期）。
13. **右键/上下文菜单安全边界与安全证据 gap 时间**（PR #55 第二轮阻塞项 1/2 专项）：对无 `menuPath` 的右键/上下文菜单项分别构造 `event.secure`、`focus.secure`、`owner.securityAgent`：确认不产 `menu_select`、不落普通 `click`（不出现该菜单项点击步骤），而是进入安全区间/checkpoint 或 `SECURE_INPUT` 证据 gap；在 `menu_select` 之后的安全菜单点击后关闭，确认证据 gap 的 `atMs` 等于安全点击发生时刻而非关闭点击时刻，且 `secure_input` checkpoint 不锚定 `menu_select` trigger（§2.1）。
14. **原场景确认**：正式验收前，先在原 11 步路径的目标 App（如 VSCode）里按原动作打开 Open Folder，记录目标 App 与版本、AX 角色/父链、焦点窗口、面板与宿主 PID/窗口号/bounds/layer，判定窗口形态是 **AXSheet / 独立标准窗口 / 跨 PID XPC**：若为 sheet 按 sheet 规则核对录放，若独立窗口按独立面板核对，若跨 PID 按现有作用域规则验证；随后原 11 步路径仍须逐步核对录制、validate、dry-run、headed 回放。若原目标无法复现该形态，在 §8 标证据缺口（不拿 CKSheetTest 结果替代目标 App 结论）。

## 7. 评审意见处理对照

| 评审项 | 处理 | 见 |
| --- | --- | --- |
| B1 展开策略写反 / ref 生命周期 | 主路径改为**逐级展开**（顶层 `AXMenuBarItem` 有 bounds → `click(ref)` 展开 → 重读下一级 ref → … → 末项带 bounds 后 `click(ref)`/物理点）；「直读」仅在末项已展开、带 bounds 且唯一时作为快捷路径；写明每次 `surface()` 清空 ref、每级 ref 只在当次 snapshot 有效；不得对无 bounds 末项直读点击 | §2.4 A「B1」 |
| B2 `expectedForeground` 衔接 / early 分支 / `resolveWindow` activated 回退 | 放行在 `scope.ts:923` early 分支**之前**；放行后 `this.expectForeground(focused.id)`；`resolveWindow` 的 `owned` 排除 `sheet`/`dialog`，同标题候选、`activated`/`focused`/`only_window` 回退不含 sheet | §2.4 B.3、§3、§5 |
| B3 回到宿主主窗点击 / 不再产生 sheet 名 `focus_window` | 新增「回到宿主主窗的点击」：折叠下 sheet 开关不推进 `focusGeneration`、不改 `focusTitle`、不切 `current`/`bindings`，回主窗点击走正常 `recordClick`，无 recovering gap；明确新语义不再产生 `focus_window "Open Folder"`；§6 加「sheet 内点击→关闭→立即主窗点击」用例 | §2.3「回到宿主主窗的点击」、§6 用例 3 |
| B4 匿名 AXCell 命名/定位 | **实现必须覆盖**：录制侧原生 `CellLabel.resolve` 行内标签命名 + TS `recordClick` 树命名/原生 `owner.name`/`owner.path`；原生 `pointerHit` 读取条件扩到 record 点击；写出 `sheet` path 的 element；回放侧 sheet 子树 + path 含 sheet 限定；§5 测试与 §6 用例；兜底 point+confirmed 需在验收记录说明 | §1.4、§2.4 B.1、§5、§6 用例 4 |
| B5 放行钥匙与负例 | 仅 `role === 'sheet'`（AXSubrole 优先，AX 读取）；同 pid；`isFocused === true`；`ownerWindowNumber === binding.windowNumber`（缺失**不放行**）；`AXDialog` 不等于 sheet；删退化证据；负例（同 pid 普通窗/空标题窗/XPC pid/后台 sheet/`dialog`/缺 ownerWindowNumber/旧驱动）全部仍等待/中断；sheet 窗口不进同标题候选 | §2.4 B.2、B.3、§5 |
| B6 `target.confirmed` | 明确定位为**审计标记不是安全边界**（`stepDigest` 无密钥、可手算；不引入服务端签发）；判据 3 删除并说明不覆盖前置步骤；`confirmed` 改为 `{by, at, stepDigest}` 覆盖 `{scope, point, button, count, secure}`；校验在 `confirmedPointState`（`dryRunFlowV2`/`workbench-edit` 调用），`parseFlowV2`/`validateFlowV2` 不校验；过期 confirmed **只让该步 dry-run blocked/UNSAFE_POINT**，不拒绝 flow；`applyStepPatch`/`mergeScope`/`mergeElement` 编辑即清除 | §2.5、§5 |
| B7 第 6 节验收标准原文与量化 / 回归用例 | 原文写入 §6；量化表 A1–A5（步数 ≥11、gaps=0、validate exit 0、dry-run passed、headed 回放 passed 且无 `WINDOW_NOT_FOUND`/`FOCUS_INTERRUPTED`/`UNSAFE_POINT`、`CAPTURE_STARTUP`=0、point 步骤 ≤ 已确认数）；加 12 条真机用例（含 EMPTY_RECORDING、首步前 gap、AXCell、HUD 暂停期点击、非前台点击）；第二轮新增第 13 条（右键菜单安全边界与证据 gap 时间）与第 14 条（原场景确认） | §6 |
| B8 `menuPath` 截断/长度/surface_press/name/identifier | `menuPathTruncated` 不产步骤（不发 gap、不计 startupDropped）；长度 < 2 不产步骤（不发 gap）；schema `minItems: 2` 与规则一致；`surface_press` 仅在消费端等价、`parseFlowV2`/`hashFlowV2` 不改写；删除 `name`/`identifier`/`itemRole`；明确 `menu_select` 是菜单路径选择、不承诺触发方式一致，匹配精确等于 `menuPath[i]` | §2.1、§2.2、§2.4 A |
| B9 穷尽假设补全 | `run-v2 blockingCodes` 加 `MENU_*`；`workbench-edit` 的 `referencedApps`/`pruneAppPaths`/`insertableKinds`/`patchFields`；`cli.ts:1052`、`record-v2` 的 `kind==='click'` 过滤逐条确认；`inputKinds`/`guardSecureInput` 加 `menu_select`；`switchesWindow`/`pendingWindowSwitch` 规则写明；`viewer.ts`/`workbench/app.js`/`model.js`/`server/web/app.js` 渲染全列；report 用 `entry.delivery` 不塞 message；`manual_checkpoint` trigger 与 `triggerStepId` 紧邻规则；`AXMenuBarItem` 不计 startupDropped | §2.1、§2.2、§2.4、§5 |
| §二 1 hover 不放行 sheet | **不采纳原稿放行，改按建议**：`requireForeground` 保持只接受绑定窗本身，sheet 前景时 hover 报 `HOVER_NOT_FOREGROUND`；理由：hover 命中被 sheet 遮挡的主窗语义不同且 hover 只读 | §2.4 B.3 |
| §二 2 `focusAfter` | **不采纳**：`menu_select` 不加 `focusAfter`；菜单按下不改变焦点归属（`activate_app` 已声明 app 激活），`switchesWindow` 对 `menu_select` 为 `false`、不置/不重置 `pendingWindowSwitch`；由前置步骤决定 | §2.4 A 前置、§2.1 |
| §二 3 重读次数/时限 | **采纳**：`readMenuBar` 首次读 + 100 ms 间隔最多 20 次（共 2 s），与 `menuStep` 一致；每次重读新 snapshot/新 ref | §2.4 A「重读等待窗口」 |
| §二 4 schema 重生成命令 | **采纳**：`npm run schemas:write` 与契约改动同提交；`npm run build` drift 检查覆盖；§5 表更新 | §2.1、§5 |
| §二 5 `AXMenuBarItem` 与 `CAPTURE_STARTUP` | **采纳**：`AXMenuBarItem` 点击显式忽略、不产步骤不产 gap、不计 `startupDropped`、无 `CAPTURE_STARTUP` 误报；TS 在 `consume` 的 `startupOpen` 判定前拦截 | §2.2 |
| §二 6 `identifier` 录制来源 | **采纳（删除字段）**：`identifier` 与 `name`/`itemRole` 一并删除；`AXIdentifier` 是内部编号不稳定 | §2.1 |
| §二 7 item 21 P0 gap detail 可观测性 | **不在本设计范围**（文档点明）；不阻塞，另立小任务 | §4 |
| §二 8 `settleHeldPress` 首步前 / `menu_select` 首步后紧跟 gap | **采纳测试**：加「`menu_select` 为首步、其后紧跟 `decision: gap`」用例确认 `menu_select` 不被 startup 丢；`startupDropped` 语义不变 | §2.2、§5 |

## 8. 实现记录（v4，实现期间与上文的偏差）

实现按本文 v3 落地。以下几点在实现时与上文（§2.4 A / §5）的措辞不同，以此处为准：

| 项 | 上文措辞 | 实际实现 | 原因 |
| --- | --- | --- | --- |
| 重读等待窗口 | 首次读 + 100 ms 间隔最多 20 次（写「共 2 s」，20×100 ms 实为 2 s 不含读取耗时）；每级一次重读 | `reread` 改为**墙钟预算** `menuRereadBudgetMs = 6000`，间隔 `menuRereadIntervalMs = 50`（`client/src/run-v2.ts`）；每次调用重新计时 | 慢读环境下按次数没有上界；按墙钟上限兜底。菜单栏与顶层项只在进入循环前等一次（`MENU_NOT_FOUND` 约 6 s，不重试）；中间级/末项等不到是 `MENU_ITEM_NOT_FOUND` 约 6 s 后进入下一轮重启（重启同样等顶层项），三轮最多约 24 s |
| 崩溃式重试 | 「最多 2 轮完整重试」 | 总轮数 `round = 0..2`（3 轮，含首轮）；只有 `STALE_REF` / `ELEMENT_NOT_FOUND` / `ACTION_FAILED` / `DELIVERY_UNCERTAIN` / `NOT_DELIVERED` 可重启（`restartableFault`），其它 fault 立即上抛 | 稳定上界；`PERM_DENIED` 等重试无意义 |
| 同名歧义 | 「失败」 | 顶层或任一级看到多个可见同名项立即 `MENU_ITEM_AMBIGUOUS`（不重试）；`openNow`（末项直读）多个同名同样立即阻塞 | 歧义不是瞬时状态，重试只会把阻塞拖成超时 |
| 最终结果码 | 「`STALE_REF` / `ACTION_FAILED` 归 failed，找不到/歧义归 blocked」 | `MENU_NOT_FOUND` / `MENU_ITEM_NOT_FOUND` / `MENU_ITEM_AMBIGUOUS` 在 `blockingCodes` → `blocked`；三轮都因可重启 fault 失败时按最后一个 fault 上报（如 `ACTION_FAILED` / `NOT_DELIVERED` → `failed`），其它阻塞码（如 `PERM_DENIED`）由既有 `blockingCodes` 决定 `blocked` | 与报告条目语义一致 |
| `menu_select` 激活 | 激活 app：`resolver.activateApp` | 实现新增 `ScopeResolver.activateMenuBar(app)`（`client/src/scope.ts`）：`requireRunning(app)` 后调 identity 的 `activate`（LaunchServices 激活并校验仍是同一实例），**不**走 `activateApp` 的窗口 `focusWindow` 兜底、**不**设置 `expectedForeground`；随后 `snapshotSurface('menubar', { app })`。`activateApp` 的兜底会挑一个 `isActivationWindow` 并 `focusWindow`（且置 `expectedForeground`），与 2.4 A「自身不设 `expectedForeground`」冲突 | 符合 R5；不抢焦点、不消费 `pendingWindowSwitch`；单测断言 `open(activate)` 先于菜单读取、菜单步骤自身不调 `focusWindow`。真机若 `activate` 后前台 app 未切换（罕见），下一次读取会报 `MENU_NOT_FOUND`（不盲按），真机用例 2 复核 |
| 物理点回退（`AXPress` 失败 → bounds 中心） | 「`AXPress` 失败 → 物理点 bounds 中心」 | 依赖驱动 `click(ref)` 自身语义（`Accessibility.swift` 的 AXPress 优先、失败时该 App 内 bounds 中心物理点击并返回 `delivered_unverified`）；`menuSelectStep` 只调 `click(ref)` 并透传 `delivery`，不自行 `clickPoint` | 与既有点击路径一致；物理点击仍需 `--headed`，由驱动/回放参数决定 |
| `workbench-edit` 插入 | 「`insertableKinds` 不加 `menu_select`」 | 已实现：`insertStep` 对 `menu_select` 报 `STEP_KIND_NOT_INSERTABLE`；`updateStep({menuPath})` 就地编辑并报 `INVALID_MENU_PATH` | — |
| `pointTarget.confirmed` 编辑清除 | 「`applyStepPatch`/`mergeScope`/`mergeElement` 编辑即清除」 | `updateStep` 在 `target` / `scope` / `button` / `count` 任一被改时 `delete next.target.confirmed`（`setTarget` 把点改成元素也清除）；`confirmPoint` 写 `{by, at, stepDigest}` | — |
| `confirmForeground` 的完整条件 | 「`role: 'sheet'`、同 pid、`isFocused === true`、`ownerWindowNumber === binding.windowNumber`」 | 以 §8「PR #55 阻塞项 B1」行为准（`isOwnSheetSurface`）：`role === 'sheet'` ∧ `focused.pid === binding.pid` ∧（`focused.processInstance` 存在时须等于 `binding.pid`）∧ `isFocused === true` ∧ `ownerWindowNumber === binding.windowNumber`。**不比较**绑定侧 `binding.processInstance`（`startedAt` 字符串）；第一轮实现曾加跨类型「都存在时必须相等」，B1 修复时已删除 | 同 pid 是进程证明；驱动 `WindowInfo.processInstance` 是数字 pid，与绑定字符串跨类型比较恒不相等会让放行失效 |
| Swift 纯函数单测 | 「`recording-pointer-tests.swift` / `recording-focus-tests.swift` / `focus-evidence-tests.swift`」 | 新增用例全部在 `client/test/recording-focus-tests.swift`（`onFocusedSurface` 3 例、`CellLabel.resolve` 既有 3 例、`MenuPath.collect` 既有 3 例；另有 `CellLabel.descendants`、`MenuPath.ancestorChain`、第 5 层空标题截断等新增用例，共 20/20）；`recording-pointer-tests.swift` 未新增（109/109 保持）；不存在 `focus-evidence-tests.swift` | `MenuPath.collect` 最多保留 4 个标题（点击项 + 其上级 3 级），更上面的层级只置 `truncated`；`descendants`/`ancestorChain` 为原生收集逻辑的可测 seam |
| 真机基线采样（72728a7，仅基线，不是修复版验收） | 真机验收用例 9/10 的样品形态与前置 | 72728a7 在 macOS 27.2.1 (26B131) arm64 上构建（`cuekeeper-capture` sha256 `e769f28f…`、`cli.js` sha256 `208215ad…`）后采样：**TextEdit `Cmd+O` 的 NSOpenPanel 是独立 `AXStandardWindow`**（`role="window"`、无 `owner_window_number`、`AXWindows` 中无 `AXSheet`）；**自建单窗口 AppKit 宿主 `CKSheetTest`**（`beginSheetModal` + 真实 `NSOpenPanel`）的 sheet **不在宿主 `AXWindows` 中**仍经 `AXFocusedWindow`/`AXSheet` 子树 + CGWindow 自身帧匹配被 `list-windows` 枚举：`role="sheet"`、`owner_window_number` = 宿主窗号（如宿主 #15470、sheet #15471）且 ≠ sheet 自身窗号、前台 `is_focused=true`、后台 `is_focused=false`、回前台恢复 `true`，关闭后宿主恢复 `is_focused=true`/`AXFocusedWindow` 回宿主 `AXWindow` 且 sheet 变 `visible=false`、AX 无 role；宿主全程 `role="window"`、无 owner，未被覆盖；**AXSheet frame 与同进程 sheet CGWindow bounds 偏差 0/0/0/0 px**（CGWindow 窗号 #15471、layer 0、onscreen）；宿主进程 layer-0 条目共 **6** 个（2 onscreen + 4 个不可见 33 高辅助窗），**`owned.count == 1` 单候选分支未触发**；TextEdit 进程 layer-0 条目 8 个。原始证据：`~/.cuekeeper/verification/s11-baseline-72728a7/REPORT.md`（`build-72728a7/`、`72728a7/01-axsheet/`、`72728a7/02-focus/`、`72728a7/03-oldflow/`）。基线未执行 4 个第二轮阻塞项相关行为与正式录放 | 保留为修复版对照基线；基线只说明样品形态与 §6 前置，不构成验收通过 |
| 真机 §6 14 例（修复版正式验收） | 真机验收 | **修复版 14 例全部未执行**：桌面由真机基线 worker 独占，须经协调者排期；用例 9/10 已改用 CKSheetTest + TextEdit 对照，新增用例 14 原场景确认须在正式验收前做；基线采样（见上行）仅覆盖 72728a7 的样品形态、焦点/暂停与旧 flow 基线 | 项目纪律：不自行占用桌面；正式结果将另记修复提交、实际构建、用例结果与原始证据 |
| 真机未实测项（基线范围外） | 真机验收 | layer 1–3 的 sheet、跨 PID XPC 文件面板（`com.apple.appkit.xpc.openAndSavePanelService`）的独立窗口/pid、sheet 内元素点击录制与 headed 回放、`owned.count == 1` 单候选分支真机触发、右键/安全输入、headed 回放及 4 个第二轮阻塞项行为均未实测；若原 11 步目标 App 无法复现 sheet 形态，按用例 14 在正式验收记录标证据缺口 | 不得把 72728a7 基线观察当修复版通过 |
| 第二轮条件项 R1（multi6 `windowKey 2` 根因） | 「旧实现把 sheet 当独立窗口焦点」 | §2.3 根因已改为「未证实」：折叠路径 `focusedWindowInfo()` 取宿主 `AXTitle`，`noteFocus` 不写 sheet 标题；`ensureScope`/`claim` 未改；§6 用例 3 正文已写入前置复核（记录 `focus_window` 产生点），若仍出现再按证据修 | R1 要求给出可核对机制或明说未证实；不从无证据的猜测改产品代码 |
| 第二轮条件项 R2（父级 bounds 直读例） | 快捷路径含「父级项自身就有子 menu 的 bounds」 | §2.4 A 快捷路径已删该例，并限定为「末项自身有 bounds 且唯一可见 + 祖先链完整等于 `menuPath` 前缀」；`menuSelectStep` 只按前缀链匹配（见下「菜单匹配」行） | R2：未展开的子菜单带 bounds 时直读会跳过父级展开 |
| 第二轮条件项 R3（`owner.name` 支路不可达） | 树里命名失败用原生 `owner.name` | §2.4 B.1 改为使用 `hit.name`（先树后 `hit.name`）；`CellLabel.resolve` 只经 `pointerHit`/`hit` 上报，不写 `owner.name`；`recorder.swift` 的 `pointerName` 读取 title/description/statictext value，`cellLabelSelection` 经 `CellLabel.descendants` 收集：先加被点 cell 自身候选，再遍历容器子树（跳过被点 cell 的重复候选、仍递归其子树）并最后加容器自身 | R3：`owner.name` 非空时 `needsTree` 为假，写进 `owner.name` 会绕过树定位；第二轮修复匿名 `AXCell` 子树被跳过取不到 `AXStaticText` 标签的回归 |
| 第二轮条件项 R4（A4 兜底） | A4 允许「降级 point + 已确认」通过 | §6 A4 已删除该兜底：降级 point 即 A4 不通过并进入设计复审 | R4：验收要求 element 目标，不得以人工确认替代 |
| PR #55 阻塞项 B2（录制菜单路径末项重复） | `owner.menuPath` 由录制器直接给出 | `client/native/recorder.swift` 的 `menuPathSelection` 先从命中点（≤4 层）找到最近的 `AXMenuItem` 作为被点项，再经 `MenuPath.ancestorChain(from:parent:role:title:)` 从它的**父节点**起上行到 `AXMenuBar` 收集祖先（不再手工重复遍历）；`MenuPath.collect` 额外防御：跳过与被点项标题相邻相同的祖先（保留更深的同名层，如 `File › Export › As PDF › Export`），第 5 层及以上只置 `truncated`（第 5 层标题为空也不丢弃已收的四层）。`capture-protocol.ts` 校验 `menuPath`：数组 ≤4 层、每层 trim 后非空且 ≤256、相邻层不相等（单层列表由协议接受、由 `recordMenuSelect` 静默丢弃）；`recordMenuSelect` 对非法路径 fail-closed：`MENU_PATH_INVALID` 警告且不产步骤（标题 trim 后写入，长度校验用 trim 后长度） | 原实现从 hit 自身起收集祖先，被点项既是 `item` 又是祖先，录出 `["File","Open Folder","Open Folder"]`，过不了 `parseFlowV2`；测试覆盖 `MenuPath.ancestorChain` 从父节点起走 + `MenuPath.collect`（`recording-focus-tests.swift`）与录制端非法路径/边界（`record-v2.test.mjs`） |
| PR #55 阻塞项 B3（`owned.count == 1` 兜底覆盖宿主记录） | B.2 用 `windowNumber(for:)` 匹配并写 `role`/`owner_window_number` | `client/native/driver/Accessibility.swift`：新增 `axLayerZeroFrames`/`axMatchWindowFrame(position:size:owned:fallback:)`/`axWindowNumber(_:owned:fallback:)`；sheet/dialog 只按**自身帧**匹配（`fallback: false`，不用单窗口兜底），宿主窗口允许单窗口兜底（`fallback: true`）；新增 `AXWindowCandidate` 与 `axMergeWindowCandidates`：sheet 记录永不覆盖已有宿主记录（丢弃 sheet 的 role/owner），宿主记录可替换先前的普通表面；`Driver.swift` 拆 `rawWindowRecords`/`enrichedWindowRecords`/`markFocusedWindow` 组合成 `windowRecords` | 单窗口 App 的 sheet 在几何瞬时不一致或不在 layer 0 时会落到兜底拿到宿主号并把宿主记录标成 sheet；现在 fail-closed（取不到 sheet 号就不写 role/owner）。**真机验证自身帧匹配与宿主记录保留；单候选分支待确定性测试**（72728a7 基线）：CKSheetTest 中 sheet 自身帧匹配到独立 #15471（偏差 0/0/0/0 px、layer 0）、owner=宿主窗号、宿主记录保留 `role="window"` 无 owner；单候选 `owned.count == 1` 分支未触发（宿主进程 6 个 layer-0 条目），现由下述离线确定性测试覆盖。`client/test/recording-window-info-tests.swift`（`scripts/test-recording-window-info.sh`，7/7）新增 `aSingleHostCandidateSheetMismatchDoesNotStealHostNumber`：仅 1 个同 PID 候选且为宿主、AXSheet 自身 frame 不匹配 → sheet 解析返回 `nil`（不拿宿主号）、宿主 merge 后仍为 `window`；补上 sheet 自身 CGWindow 条目后正例解析到 sheet 窗号且 merge 出 `role="sheet"`/`owner_window_number`=宿主、宿主仍 `window` |
| PR #55 阻塞项 B5（菜单项全局标题匹配） | §2.4 A 第 4/5 步「从当前已展开的 `menu` 子树中」 | `menuSelectStep` 重写（`client/src/run-v2.ts`）：`barItems` 只取菜单栏根的直接 `menubaritem`（或角色深度 3 的 `menubaritem`）；`topShown` 只在该集合内按标题找可见项；`named` 只比 `node.name === title`（不再退回 `node.value`，避免 value 恰好等于标题的邻项被当候选）；`menuOf(node)` 只取其直接 `menu` 子节点；`itemsIn(menu, title)` 只取该 `menu` 下可见 `menuitem`；`matchesAt(barItem, level)` 沿 `menuPath[1..level]` 逐级经 `menuOf` 下降。快捷路径：`path.length === 2` 时直接看 `top[0]` 的 `menu`；更深时先前缀链逐级唯一，再检查末项在父项 `menu` 中唯一可见。主路径：每级按下后重读，`probe(candidate)` 重新校验前缀唯一并只在被按项的 `menu` 子节点里找下一级；前缀/层级歧义 → `MENU_ITEM_AMBIGUOUS`（不按），等不到 → `MENU_ITEM_NOT_FOUND`；末项永远用最新 snapshot 的 ref 按下。删除未使用的 `levelMatches` | 原实现 `flatten` 全树按标题找，可能按到其他菜单/父级的同名项；现在只认前缀链与各自的 `menu` 子树。测试覆盖 Edit › Copy 与 Color › Copy 并存、同名子项在不同菜单、父子路径跨菜单同名（`View › Export › As PDF` 与 `File › Export › As PDF` 并存，实际用例在 `run-v2.test.mjs`；相邻同名层 `View › As PDF › As PDF` 被 `validateSteps` 的相邻重复规则禁止，不是合法 flow，不再声称覆盖）、关闭的父链与 Calculator 的 Zoom 并存、同父两个可见同名 → `MENU_ITEM_AMBIGUOUS`、value 相同而 name 不同不算候选 |
| PR #55 阻塞项 B6（`recordMenuSelect` 分支偏离设计） | §2.2/§2.4：`decision !== 'record'` 按普通 gap 路径；`!event.focus?.secure` | `record-v2.ts`：`consume` 里 `menuRole === 'menubaritem'` 直接忽略返回（不推动任何绑定逻辑、不 flush `pendingGapClick`）；`menuitem` 交给 `recordMenuSelect`；其余角色（`AXMenu`/`AXMenuBar`/窗口控件等）不再特判，全部走原 `onClick` 路径（删除 `recordMenuRoleGap`）。`recordMenuSelect`：app/exclude 边界判定在最前（无合法 app 或在 `exclude` 内的菜单项一律不产步骤/gap/安全 checkpoint，之后才是安全判定；见 R3-2 行），安全判定（`event.secure \|\| focus.secure \|\| owner.securityAgent`，无 `menuPath` 的右键/上下文菜单项也在委托 `onClick` 之前走此判定）→ 不产 `menu_select`、不写普通 `click`，打开安全区间；非安全菜单事件先关闭仍打开的旧安全区间，再处理上下文菜单委托/`menu_select` 逻辑。`secure_input` checkpoint 不接受 `menu_select` trigger（§2.1），menu_select 之后的安全菜单点击在关闭时产 `SECURE_INPUT` 证据 gap；`secureGapAt` 记录开启安全区间的安全点击时间，`closeSecure` 先 `pushCheckpoint` 再清 `secureScope`/`secureGapAt`，证据 gap 的 `at` 即该时间。无菜单栏路径的 `menuitem`（右键/弹出菜单）走 `onClick`（保留既有 `pendingGapClick`/首按恢复/gap 行为）；`decision !== 'record'` → `onClick`；显式 `event.gapCode`（非 `CAPTURE_SCOPE_UNVERIFIED`，`STALE_CAPTURE`/`CAPTURE_GAP` 映射为 `CAPTURE_SCOPE_UNVERIFIED`）→ 直接以该码 push gap，其余走通用 held press（`gapCode` 不存到 `HeldClick`）。`pushCheckpoint` 对 `menu_select` trigger：`secure_input` → `SECURE_INPUT` 证据 gap（`at: secureGapAt`）；`system_dialog` 用同 app 最后窗口步骤作用域，否则 `CAPTURE_SCOPE_UNVERIFIED`（`at: secureGapAt`，缺失回退事件时间） | 原分支绕过 `onClick`、丢 `gapCode` 与 `focus.secure`；右键菜单回归、安全证据类别丢失。第二轮修复安全判定先于右键委托，并修正 `closeSecure` 清空顺序导致的证据 gap 时间戳错误与 `secureScope` 死逻辑。测试覆盖 `focus.secure`/SecurityAgent/event secure（含带与不带 `menuPath`）、显式 `gapCode`、decision gap 走 held press/导航、右键 `menuitem` 的 pending 首按与 gap、以及 `menu_select` 后安全菜单点击的 `SECURE_INPUT` gap `atMs` |
| 第二轮阻塞项 1/2/3/4（PR #55 review round 2） | 第二轮复审结论「仍需修改，4 个阻塞项」 | 阻塞项 1：`recordMenuSelect` 安全判定移到无 `menuPath` 委托之前，补齐右键菜单 `event.secure`/`focus.secure`/`owner.securityAgent` 三例并去掉 `manual_checkpoint \|\| gap` 宽松 OR；阻塞项 2：`closeSecure` 在 `pushCheckpoint` 之后清理 `secureScope`/`secureGapAt`，菜单安全分支不再从旧窗口步骤伪造 `secureScope`，`menu_select` trigger 的 `secure_input` 按 §2.1 保持 `SECURE_INPUT` 证据 gap 且 `atMs` 取安全点击时刻；阻塞项 3：`CellLabel.descendants` seam 让 `cellLabelSelection` 跳过被点 cell 自身候选时仍递归其子树（`AXRow > AXCell > AXStaticText`），Swift 测试覆盖收集与解析；阻塞项 4：同步本文 §2.4 B.3 钥匙 2、§8 各相关行与 §6 用例 2/3/8/10/13，修正 §8 对不存在的 `View › As PDF › As PDF` 用例的记录（相邻同名层被 flow 校验禁止，改为核对 `View › Export › As PDF` 用例），`runMenu` 传入短预算 | 第二轮报告阻塞项 1–4 与「非阻塞但值得注意」1/2/6 |
| 第三轮阻塞项 R3-1/R3-2/R3-3（PR #55 review round 3） | 第三轮复审：CI Node 22 4 例 `cancelledByParent`；被排除 App 菜单项绕过 exclude；非菜单安全点击的 `SECURE_INPUT` 时间落到关闭点击 | **R3-1**：`client/test/record-v2.test.mjs` 的 4 个 s11 用例不再用 `scheduleSettle: () => {}` 丢任务——`8216`/`8281`/`8350` 把 settle 任务入队并在事件后 drain；`8307` 同样入队 drain，执行时把测试钟推进 300 ms（真实 settle 读发生在点击之后，held press 仍按无 pre-click tree 落 point），断言不变；本机 4 例各 0.4–7.4 ms（原 8216 约 4.3 s 的 4×900 ms 等待消失）。`scripts/ci-summary.mjs` 修复「未映射」：Node 22 JUnit 不含 `file` 属性、TAP `location` 带 `:line:column`、node TAP 文件名是 `ci-test.log`（脚本原找 `test.log`）；现规范化 TAP 文件路径并从 TAP `location` 按用例名回填 JUnit 的 `file`，artifact 复跑把 4 例映射到 `record-v2.test.mjs`/「录制 v2 / 全局录制 / gap / focus」；`.github/ci-feature-map.json` 已有该文件映射，无需增改。**R3-2**：`recordMenuSelect` 入口先校验 `owner.app` 合法且不在 `exclude`，再做安全分支、关闭旧安全区间或 `onClick` 委托；无合法 app/被排除 App 的菜单项首步前计入 `startupDropped`、首步后只 `CLICK_OUTSIDE_WINDOW` 警告，不产步骤/gap/安全 checkpoint；补无 `menuPath` 的普通/`secure`/`focus.secure`/`securityAgent` 且有/无前一步回归测试。**R3-3**：`openSecure(event)` 对开启安全区间的所有事件（菜单或非菜单点击，`event.secure`/`focus.secure`/`securityAgent`）统一设 `secureGapAt = event.t`；R4-1 起 `enterSecure(event)` 转发所有调用点的真实事件/时间（树中 `hit.node.secure` 命中、text/gap/scroll/drag 及 `settleHeldPress` 合成点击），统一按开启安全区间的事件时间设置 `secureGapAt`（`recordMenuSelect` 不再单独设）；`system_dialog visible` 改为 `pushCheckpoint('system_dialog')` 之后在 `finally` 清 `secureGapAt`；补 `menu_select` 后非菜单安全点击的 `SECURE_INPUT` gap `atMs`（`securityAgent`/`event.secure`/`focus.secure`）与 `system_dialog visible`（无窗口 scope 的 `CAPTURE_SCOPE_UNVERIFIED` 证据 gap 保留安全点击时间；同 app 窗口 scope 的 `system_dialog` checkpoint 锚定 `menu_select`）测试；同步 §6 用例 9 基线宿主源码路径（仓库不含 `tools/`，实际在基线证据目录） | 第三轮报告阻塞项 R3-1/R3-2/R3-3 与非阻塞 1/3；保持第二轮已修项不回退 |
| 第四轮阻塞项 R4-1（R3-3 残留，PR #55 review round 4） | `enterSecure()` 不传 event；树中 `hit.node.secure` 命中（及 text/gap/scroll/drag 等入口）在 `menu_select` 后开启安全区间时 `secureGapAt` 仍为空 | `client/src/record-v2.ts`：全部 `enterSecure()` 调用点转发开启安全区间的真实事件/时间——`recordClick` 的 `event.focus?.secure`、`requireElement` 缓存命中、首/次 snapshot 的 `hit.node.secure`（含树中 `treeField?.node.secure` 命中）传 `event`；`onScroll`/`onDrag`/`onText` 传 `event`；`resolvePendingText` 传 `{ t: pending.at } as CaptureEvent`；`settleHeldPress` 传合成 `click`（`t: pending.at`）；`enterSecure(event?: CaptureEvent)` 转发 `openSecure(event)`；`openSecure` 对任何带事件的开启统一设 `secureGapAt = event.t`（不再仅限 `kind === 'click'`）。补回归测试：树中 secure 文本字段上的匿名点击（`AXButton` 与无 role owner，`event.secure`/focus.secure 均非安全）在 `menu_select` 后开启安全区间、关闭点击 t=500 → `steps` 为 `click/menu_select/gap/click`，`SECURE_INPUT` gap `atMs` 为 `[0,100,200,400]`（安全树命中 t=300 相对 200）；同树命中 + 无窗口 `system_dialog` → `CAPTURE_SCOPE_UNVERIFIED` gap `atMs` 为 `[0,100]`（t=300 相对首步 200）；`focus.secure` 安全 text 与 SecurityAgent 安全 gap t=300 开启亦断言 `SECURE_INPUT` gap `atMs` `[0,100,200,400]` | 第四轮报告阻塞项 R4-1 与非阻塞 1/3；`enterSecure` 丢事件导致证据 gap 落到关闭点击或后续事件时间；保持 R3-1/R3-2 不回退 |
| 单元格标签优先级（`CellLabel.resolve`） | B.1 a) 行内第一个具名 cell/statictext → b) 行值 → c) 覆盖的 statictext → d) cell 自身 | `client/native/focus-evidence.swift`：a) 与 cellBounds **相交**的 cell/statictext/text/textfield 中第一个具名者（`cell` 自身若与其 bounds 相交也在此列）；b) 行自身的 `AXValue`/`AXTitle`；c) 与 cellBounds 相交的覆盖 `statictext`；d) `AXCell` 自身名字（bounds 不与 cellBounds 相交时）；另提供 `CellLabel.descendants` 可测遍历：跳过被点 cell 自身候选但继续递归其子树。`recorder.swift` 的 `cellLabelSelection` 先尝试被点 cell 自身（`candidate(_:)`），再用 `CellLabel.descendants` 遍历容器（结果不含被点 cell、含其子树静态文本），最后容器；`pointerName` 读 `title`/`description`/`statictext value` | 文档 B.1 写「第一个具名单元」时未说明相交判定；实现对邻居列不越界，被点 cell 有名则先用自身，覆盖 statictext 优先于不相交的自名。第二轮修复匿名 cell 子树被跳过导致取不到 `AXStaticText("下载")` 的回归。测试 `recording-focus-tests.swift`（20/20）含邻居列与行值冲突、自名 cell、覆盖 statictext、子树收集三例与菜单路径收集 seam |
| `AXMenu`/`AXMenuBar` 点击 | 设计只识别 `AXMenuItem` 与 `AXMenuBarItem` | 非这两类角色不再产 `CAPTURE_SCOPE_UNVERIFIED`，走原 `onClick`（事件级回归测试保留） | 原 `recordMenuRoleGap` 是未记录在设计里的行为；与 B6 一并修正 |
| `menuSelectOutcome` | §2.4 A 第 6 步「按末项后再等菜单收起（可选，最多 300 ms）」 | **不等待**：按下的菜单项自行收起，下一步重新读窗口或菜单栏；注释改为「no wait」 | 可选步骤；等待会拖慢回放且不改变结果 |
| 重读预算/间隔/宽限可注入 | 无 | `runFlowV2` 选项与 `StepRunner` 接受 `menuRereadBudgetMs`（默认 6000）、`menuRereadIntervalMs`（默认 50）、`sameAppFocusGraceMs`（默认 12000）、`otherAppFocusGraceMs`、`focusPollMs`（传给 `ScopeResolver`）；测试用短预算（`runMenu` 默认 120/10），保留一个 250 ms 墙钟测试 | 避免每个菜单测试真实等 6 s，缩短 CI 时长 |
| `AXMenuBarItem` 不结算已挂起的 gap 按下 | §2.4「忽略、不触发任何绑定逻辑」 | `GlobalRecording.flushBefore` 对 `menubaritem` 点击直接返回：它既不 `flushPendingGap` 也不触发该窗口的 tree 读取；已挂起的 gap 按下由下一个真实事件（菜单项 / 点击 / focus）结算。`recordMenuSelect` 的安全边界证据 gap（`SECURE_INPUT` / `CAPTURE_SCOPE_UNVERIFIED`）保留安全点击发生的时间（`secureGapAt`）：`closeSecure` 先发出 checkpoint/证据 gap 再清 `secureScope`/`secureGapAt`，`pushCheckpoint` 的证据 gap 统一带 `at: secureGapAt`（未设置时回退事件时间） | 非阻塞建议 4 / 11：原先 `add()` 的 `flushBefore` 在 `consume` 之前就把按下结算掉，bar item 实际参与了结算；第二轮修复 `closeSecure` 清空顺序导致 `at` 落到关闭点击时刻 |
| 工作台确认 UI | §2.5「确认坐标目标」按钮 | `client/workbench/app.js` `v2TargetDialog`：按「确认该坐标目标」后编辑 role/name/index（或从窗口拾取）会丢弃 `confirmPoint`、禁用按钮并在说明中提示「原勾选的坐标确认不会写入」；字段恢复原样则按钮重新可用且文案恢复「确认该坐标目标」（改字段时也把已勾选文案还原）；提交时只有未改动且未拾取才写 `confirm_point`。测试 `workbench-point-confirm.test.mjs` | 非阻塞建议 2：避免点了确认又改字段时静默丢失；第二轮补文案恢复 |
| 菜单路径编辑分隔符 | 无 | `v2MenuPathDialog` 只按 `›` 分割（`/\s*›\s*/`），帮助文字说明标题含 `/` 或 `>` 不会被拆开；`File / Open Folder` 视为一层被拒 | 非阻塞建议 3：`View > Zoom`、路径类标题含 `/` 会被误拆；测试同上 |
| `sheetEligible` 的 path 截断旧 locator | §2.4 B.1「不含 `sheet` 段的 locator 不受影响」 | `shared/src/locator.ts` 的 `sheetEligible` 对 window-rooted 且无 `sheet` 段的 path 拒绝 sheet 内候选（含 `options.path === false`）；属 fail-closed 加强，真机用例 11 复核旧 flow | 非阻塞建议 7：需真机确认不会误伤历史上 path 未带 `sheet` 段的旧 locator |
| 首步 `menu_select` 的 `expectedForeground` | §二 2 不采纳 `focusAfter` | 首步 `menu_select` 只做 `activateMenuBar`（不设 `expectedForeground`），下一步 `confirmForeground` 按既有规则 `focus(binding)` 补齐；R5 的说明落地于 `activateMenuBar`（§8「`menu_select` 激活」行） | R5：`activateApp` 的 `focusWindow` 兜底会抢焦点 |
| 第二轮注意点 R6（摘要字段与编辑清除） | `stepDigest` 覆盖 `{ scope, point, button, count, secure }`；编辑时显式丢弃旧 `confirmed` | `shared/src/flow-v2.ts` 保持一致：`secure: true` 永远不进 `confirmed`；`workbench-edit.ts` 对 `point` 目标被改 `scope`/`target`/`button`/`count` 时显式删除旧 `confirmed`；`client/workbench/model.js` 的副本与 shared 结果由测试对照（含 button/count/secure 变体） | R6 |
