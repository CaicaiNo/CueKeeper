# Swift 桌面驱动方案（替换 agent-desktop）

## 结论

macOS 端用 **Swift** 实现一个常驻的 `cuekeeper-driver` 子进程：

- 不再每次操作 `spawn agent-desktop`；
- 一次运行只启动一个驱动，通过逐行 JSON 通信；
- 直接使用 `AXUIElement`、`CGEvent`、`CGWindowList`、`NSWorkspace`、`NSPasteboard`、`ScreenCaptureKit`；
- 保留现有 Node 引擎和 `Desktop` 语义，只替换驱动层；
- 产品默认走 Swift 驱动；旧的 agent-desktop 适配器只保留为显式测试/调试 fixture（设置 `CUEKEEPER_AGENT_DESKTOP` 时才启用）。

Rust 不作为首选：AX 是 C/Objective-C API，Swift 在这个域里开发、调试和签名成本更低；Rust 的优势主要是跨平台和嵌入 Node，本项目暂时不需要。

## 为什么不是“换个更快的语言”就够了

现在的调用链是：

```text
Node 引擎 → spawn agent-desktop → 等进程退出 → 解析 stdout
```

每个 `list-windows` / `snapshot` / `click` 都付一次进程启动、AX 连接和 JSON 序列化；某个 AX 调用阻塞时，整个命令超时（本次报告里的 `list-windows returned TIMEOUT` 就是这一类）。

所以第一步是**常驻进程**，语言只是第二步。Swift 常驻驱动的目标是：

- 进程启动一次（~50 ms）；
- 热态 `list-windows` < 100 ms；
- 普通窗口 `snapshot` < 500 ms；
- 单次 AX 调用有 1–2 s 的 `AXUIElementSetMessagingTimeout`；
- 每个请求有独立 deadline 和取消；
- 慢调用不会拖死整个驱动。

## 架构

```text
src/run-v2.ts / src/record-v2.ts
        │  Desktop 接口（不变）
        ▼
src/desktop-swift.ts（新）         src/desktop.ts（agent-desktop 回退）
        │  JSON line / stdio
        ▼
dist/cuekeeper-capture --driver（与录制器同一个二进制）
        ├─ WindowInventory   CGWindowList + NSWorkspace + AX 标题/焦点
        ├─ Accessibility     AXUIElement / AXObserver / ref 映射
        ├─ Input             CGEvent 鼠标/键盘/拖拽/滚轮/剪贴板
        ├─ Surfaces          menu / menubar
        └─ Capture           ScreenCaptureKit / CGWindow 截图
```

**一个二进制，两种模式**：

- `cuekeeper-capture --global ...`：录制器；
- `cuekeeper-capture --driver`：常驻桌面驱动。

录制器和驱动仍然可以是两个进程（录制和回放不会同时跑），但它们是**同一个代码签名/同一个 TCC 授权对象**。这样系统设置里不会出现第二个 helper，只需要授权一次 Accessibility/Input Monitoring。`dist/cuekeeper-driver` 只保留给开发对照，正式路径是 App 内的 `cuekeeper-capture --driver`。

## 协议

逐行 JSON，stdin 请求、stdout 响应，stderr 只写诊断。

请求：

```json
{"id":7,"command":"list-windows","args":{"app":"com.apple.installer","timeoutMs":3000}}
```

成功：

```json
{"id":7,"ok":true,"data":{"windows":[...]}}
```

失败：

```json
{"id":7,"ok":false,"error":{"code":"WINDOW_NOT_FOUND","message":"..."}}
```

约定：

- `id` 由客户端递增，响应必须带同一个 `id`；
- 一个连接内请求可以串行，驱动内部按命令类型选择串行/并发；
- `cancel` 请求可以取消尚未完成的读；
- 所有 AX 读都受 `AXUIElementSetMessagingTimeout` 和请求 deadline 双重限制；
- 进程在 stdin EOF 时退出，客户端 abort 时杀死进程。

## 命令映射

| Desktop / 现有命令 | Swift 驱动命令 | 实现 |
|---|---|---|
| `version` | `version` | 协议版本、二进制版本 |
| `list-windows` | `list-windows` | CGWindowList + NSWorkspace；标题/焦点用 AX 缓存 |
| `list-apps` | `list-apps` | NSWorkspace.runningApplications |
| `list-displays` | `list-displays` | CGGetActiveDisplayList + CGDisplayBounds |
| `snapshot` | `snapshot` | AX 树遍历，输出与 agent-desktop 2.6 兼容的节点 |
| `snapshot --surface menu/menubar` | `snapshot-surface` | AX menu bar / menu |
| `get` / `is` / `property` | `get` / `is` | AX 属性读取 |
| `click` / `double-click` / `triple-click` / `right-click` | `click` | AXPress 或 CGEvent |
| `mouse-click` / `mouse-move` / `mouse-wheel` | `point-click` / `point-move` / `point-wheel` | CGEvent |
| `scroll` | `scroll` | AXScroll 或 CGEvent |
| `drag` | `drag` | CGEvent 按下/移动/释放 |
| `type` | `type` | AXValue/CGEvent；secure 字段用 set-value |
| `set-value` | `set-value` | AXValue（secure 字段） |
| `press` | `press` | CGEvent 键盘 |
| `focus` | `focus` | AXFocused |
| `focus-window` / `move-window` | `focus-window` / `move-window` | AXRaise / AXPosition |
| `clipboard-get` / `clipboard-set` | `clipboard-get` / `clipboard-set` | NSPasteboard |
| `screenshot` | `screenshot` | ScreenCaptureKit / CGWindow |
| `launch` | `launch` | NSWorkspace.openApplication |
| `ensure app_running` | `list-apps` + `launch` | 复用 |

`snapshot` 的节点形状保持与现在 `parseSnapshot` 一致：`role`、`name`、`ref_id`、`bounds`、`states`、`actions`、`secure`、`value`、`text`、`children`。这样引擎侧不用改解析器。

## Swift 模块与文件

建议放在 `native/driver/`：

- `main.swift`：stdio JSON 循环、请求分发、deadline、错误封装；
- `Windows.swift`：窗口/应用/显示器清单，焦点与标题缓存；
- `Accessibility.swift`：AX 树遍历、ref 映射、属性、动作、`AXUIElementSetMessagingTimeout`；
- `Input.swift`：CGEvent 鼠标/键盘/拖拽/滚轮、secure input、剪贴板；
- `Surfaces.swift`：menu/menubar；
- `Capture.swift`：窗口截图；
- `Protocol.swift`：请求/响应 Codable 类型。

可复用的现有代码：

- `native/recorder.swift` 里的 AX 读取、窗口编号、事件 tap、secure input 检查；
- `native/app-identity.swift` 里的 `CGWindowList`、`NSRunningApplication`、进程启动标记；
- `native/focus-evidence.swift` 里的焦点/元素证据。

驱动本身不实现 flow 语义：窗口回退、目标证明、readiness、checkpoint 仍由 Node 引擎负责。

## 性能设计

1. **常驻**：`withDesktop()` 每次运行启动一次驱动，运行结束关闭；不在每次调用启动。
2. **AX 超时**：每个 `AXUIElement` 读前设置 `AXUIElementSetMessagingTimeout(element, 2.0)`；驱动层再把请求 deadline 传下去。
3. **窗口清单缓存**：`list-windows` 先读 CGWindowList（快），标题/焦点从 AX 缓存补齐；缓存按 window number + pid 失效。
4. **焦点读取**：优先用 `NSWorkspace.frontmostApplication` + CGWindowList 顺序，不调用会阻塞的 `AXFrontmost`。
5. **快照**：一次遍历生成 ref；ref → AXUIElement 保存在最近一次快照的 session map 中；窗口/树变化时失效。
6. **请求隔离**：读操作可以在后台队列；输入操作串行；一个慢读只让它的请求超时，不阻塞后续请求。
7. **取消**：客户端 abort 时发送 `cancel` 或直接杀进程；驱动内部的 AX 调用有 timeout，不能无限阻塞。

## TCC 与打包

- 编译产物：`dist/cuekeeper-capture`（包含 `--driver` 模式），打包到 `CueKeeper.app/Contents/Resources/cuekeeper/lib/dist/`；
- 与 App 一起 ad-hoc 签名，只有一个 helper 路径/一个 cdhash；
- TCC 授权对象是 App；录制和驱动作为同一个二进制的子进程继承 App 的 Accessibility/Input Monitoring；
- 替换 helper 会改变 cdhash，只需要重新授权一次；
- 开发时可以用 `dist/cuekeeper-driver` 单独跑驱动，但它不是正式路径。

## 分阶段

### M0：协议与只读清单

- [x] `native/driver/Driver.swift`：持久 JSON 循环；
- [x] `version` / `list-windows` / `list-apps` / `list-displays`；
- [x] `scripts/build-driver.sh`；
- [x] `src/driver-client.ts` 常驻客户端（version / 窗口 / 应用 / 显示器 / snapshot 包装）；
- [x] 对照 agent-desktop 的窗口/应用/显示器 JSON（协议测试）；
- [x] 性能门槛：热态 `list-windows` < 100 ms。

M0 实测（本机，Installer 有 6 个窗口）：

```text
驱动启动          7 ms
list-windows 20 次  min 5 ms / median 5 ms / max 49 ms
```

这是常驻进程、热态调用的数字；对比现在每次 spawn agent-desktop 的秒级延迟。

当前 M0 骨架可以直接跑：

```sh
sh scripts/build-driver.sh
printf '%s\n' '{"id":1,"command":"version"}' '{"id":2,"command":"shutdown"}' | ./dist/cuekeeper-driver
```

已知限制：

- `CGWindowName` 在没有屏幕录制授权时为空；窗口标题和 `minimized` 在 M1 用 AX 补齐；
- `is_focused` 先用 `NSWorkspace.frontmostApplication` + CGWindowList 顺序推断；
- `snapshot` 和所有输入命令暂时返回 `UNSUPPORTED`，现有 agent-desktop 路径不受影响。

### M1：快照与元素操作

- [x] `snapshot`（普通窗口，输出兼容节点）；
- [x] ref 映射、`get`/`is`/`property`；
- [x] `click`/`focus`/`set-value`/`press`/`type`；
- [x] `src/desktop-swift.ts` 适配 `Desktop` 接口（fake driver 测试通过）；
- [ ] TextEdit / Finder / Safari 的 live smoke（需要 App 宿主/TCC，见下）；
- [ ] `npm test` 全绿（fake 驱动不变）。

M1 代码在 `native/driver/Accessibility.swift`、`native/driver/Input.swift` 和
`src/driver-client.ts`。从普通 shell 启动驱动时没有 Accessibility 授权，
`snapshot` 会返回 `WINDOW_NOT_FOUND`；live 验证需要把驱动作为 App 子进程启动
（M4 打包/宿主）或单独给驱动授权。

### M2：坐标与物理输入

- [x] `point-click`/`point-move`/`point-wheel`/`scroll`/`drag`（协议已实现，待 live 验证）；
- [x] `src/desktop-swift.ts` 的窗口/快照/点击/坐标证明通过 fake driver 测试；
- [x] `ensure/launch`、`typeFocused`；
- [ ] 菜单 surface、截图（适配器暂返回 `UNSUPPORTED_DRIVER`）；
- [ ] 双击/三击/右键；
- [ ] hover 路径；
- [ ] 剪贴板；
- [ ] 截图；
- [ ] 安装器流程的 s1–s14 对照。

### M3：Surface 与回退

- [ ] menu/menubar；
- [ ] `launch`/`ensure`；
- [ ] `agent-desktop` 回退开关；
- [ ] 失败码与报告字段对齐。

### M4：默认切换

- [x] Swift 驱动默认（`withDesktop` 不再 spawn agent-desktop）；
- [x] `doctor` 检查 `cuekeeper-capture --driver` 版本，不再检查外部 agent-desktop；
- [ ] 重新打包 + 重新授权流程验证；
- [ ] live installer flow 对照；
- [x] 移除 agent-desktop 运行时依赖（旧适配器仅测试/调试）。

## 验收标准

- 现有 `npm test` 不依赖新驱动，保持全绿；
- 同一批 live flow 用 Swift 驱动回放，报告中的步骤状态与 agent-desktop 一致；
- 安装器 flow 的 `s1`–`s14` 不再出现 `list-windows TIMEOUT`；
- 热态 `list-windows` < 100 ms，普通 `snapshot` < 500 ms，单次 AX 调用不超过 2 s；
- 驱动进程异常退出时，Node 侧能重试一次并给出 `DESKTOP_DEPENDENCY`，不挂死整个运行。

## 风险

- **AX 树差异**：Swift 遍历顺序、`ref_id`、`states`/`actions` 必须与 agent-desktop 对齐，否则 locator 解析会变；
- **Electron/Chromium**：需要 `AXManualAccessibility`/`AXEnhancedUserInterface`，否则 aTrust 页面读不到；
- **窗口标题**：`CGWindowName` 在未授权屏幕录制时可能为空，必须用 AX 标题或 owner 名兜底；
- **焦点**：不能用会阻塞的 `AXFrontmost`；用 NSWorkspace + CGWindow 顺序；
- **Secure input**：`IsSecureEventInputEnabled` 只读；密码框用 AX set-value，普通输入用 CGEvent；
- **TCC**：新二进制需要重新授权一次，必须写进升级说明；
- **截图**：ScreenCaptureKit 需要屏幕录制授权，失败时报告明确的 `SCREENSHOT_FAILED`。

## 建议的第一步

先做 M0，不改引擎默认路径：

1. 落地 `native/driver/Driver.swift` 与 `scripts/build-driver.sh`；
2. 用 `CUEKEEPER_DRIVER` 指向新二进制，只启用 `version` / `list-windows` / `list-apps` / `list-displays`；
3. 对比现有驱动输出和耗时；
4. 确认常驻进程和 AX 超时模型后，再进入 `snapshot`（M1）。

这样风险最低：即使 Swift 驱动只完成清单层，现有 agent-desktop 路径仍然可用。
