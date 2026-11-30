# 定位边界与排障对照

本文把“找不到控件”拆成不同层，避免以后把所有失败都当成 locator 问题，也避免用放宽定位去掩盖窗口、时序或权限问题。

相关文档：[窗口遍历与找不到兜底](window-resolution.md)、[应用身份](app-identity.md)、[等待](waiting.md)。

## 1. 原则

1. **层与层分开**：App 身份 → 窗口身份 → 元素身份 → 就绪/时序 → 输入送达 → 结果验证。只放宽失败的那一层。
2. **元素身份先用可访问语义**：`identifier` → `role + name` → 角色组 + `name` → 祖先/上下文 → `path` 只做 tie-breaker。
3. **唯一才点击**：多个候选就报歧义，不取第一个。
4. **不猜窗口、不猜控件、不猜时序**：窗口不在就准备窗口；元素不在就停下来重拾取；读不到树就等或报错。
5. **每次回退都要可解释**：报告写清楚原目标、命中目标、窗口、策略和原因。

## 2. 分层边界

| 层 | 负责什么 | 典型错误 | 归 locator 吗 | 处理方向 |
| --- | --- | --- | --- | --- |
| 权限 / 环境 | TCC、辅助功能、输入监控、驱动存在 | `PERMISSIONS_REQUIRED`、`DESKTOP_DEPENDENCY` | 否 | 授权、重装、修环境 |
| App 身份 | 运行实例、bundle path、PID 启动标识 | `APP_NOT_FOUND`、`APP_UNVERIFIED`、`APP_PATH_INVALID`、`APP_AMBIGUOUS` | 否 | 启动/确认实例；不按 bundle id 偷换副本 |
| 窗口状态 | 窗口是否存在、最小化、Space、标题 | `WINDOW_NOT_FOUND`、`WINDOW_CHANGED` | 部分 | 先准备窗口；标题漂移时才用窗口回退 |
| 窗口选择 | 同标题多窗口、focused/sole 窗口 | `AMBIGUOUS_TARGET`（窗口） | 部分 | 用本步骤目标证明窗口；否则停 |
| 元素身份 | role、name、identifier、角色组、上下文、path | `NOT_FOUND`、`AMBIGUOUS` | 是 | 方案 A 的有序匹配 |
| 就绪 / 时序 | 窗口重绘、AX 树未完成、元素出现/消失 | `TARGET_NOT_READY`、`INCOMPLETE_TREE`、`TIMEOUT` | 否 | 等、重读、readiness；不盲点 |
| 输入送达 | `AXPress`/物理点击/键盘是否真正送达 | `ACTION_FAILED`、`DELIVERY_UNCERTAIN`、`UNSAFE_TARGET` | 否 | 按送达规则重试/停止；不换目标盲试 |
| 安全 / 系统界面 | 密码框、SecurityAgent、系统弹窗 | `SECURE_INPUT`、`SYSTEM_DIALOG_VISIBLE`、checkpoint | 否 | 检查点 / 自动授权 / point fallback |
| Web 内容 | 浏览器/Electron 的 `webarea` 子树 | `NOT_FOUND`、`ACTION_FAILED` | 部分 | AX 语义优先；DOM 专属定位需要 Web Bridge |
| 点 / Canvas | 无元素的坐标、画布、自绘控件 | `UNSAFE_POINT`、`POINT_TARGET_UNPROVEN` | 否 | 重新拾取、人工确认或坐标回放 |
| 流程语义 | 目标根本不在当前页面、窗口/导航步骤缺失 | `WINDOW_NOT_FOUND` + 目标不存在 | 否 | 改 flow、补 setup、重录 |

## 3. 错误码对照

| 错误码 | 首先检查 | 可以放宽什么 | 不要做什么 |
| --- | --- | --- | --- |
| `APP_NOT_FOUND` / `APP_UNVERIFIED` | App 是否运行、路径/身份 | 无 | 不换另一个副本、不按显示名猜 |
| `WINDOW_NOT_FOUND` | 窗口是否打开、标题是否被改写、目标是否在别的窗口 | 标题消失时可用 `only_window`/`focused`/目标证明的窗口 | 不按标题相似度、不按列表第一个 |
| `AMBIGUOUS_TARGET` | 多窗口还是多元素 | 可用 identifier、目标证明、focused 或人工 pick | 不取第一个、不自动点 |
| `NOT_FOUND` | 元素是否在当前窗口树、role 是否漂移、name 是否变化 | 方案 A：角色组 + name、祖先/上下文 | 不跨 App、不做全局 name-only 搜索 |
| `TARGET_NOT_READY` / `INCOMPLETE_TREE` | 页面是否还在重绘/加载 | 重读和 readiness 等待 | 不把元素目标降级成盲坐标 |
| `WINDOW_CHANGED` | 窗口是否被替换/重建 | 同 `windowKey` 一次重绑；目标/标题唯一 | 不无限重绑、不跨实例 |
| `FOCUS_INTERRUPTED` | 前台是否被别的 App 抢走 | 等回前台或停止 | 不强行抢回、不把输入发给新前台 |
| `ACTION_FAILED` | 控件是否可 press、页面是否可写 | 一次 freshness 重读/中心物理点击（按现有规则） | 不换同名控件重试 |
| `DELIVERY_UNCERTAIN` | 是否真的送达 | 停止并报告，必要时人工确认 | 不重试未知送达的输入 |
| `SECURE_INPUT` / `SYSTEM_DIALOG_VISIBLE` | 是否系统安全/授权界面 | 检查点、自动授权、已记录的 secure point | 不读密码、不猜安全控件 |
| `UNSAFE_POINT` / `POINT_TARGET_UNPROVEN` | 目标是否只是坐标 | 重新拾取元素或人工确认坐标 | 不为了通过 dry-run 盲点 |

## 4. 排障决策树

```text
失败
  ├─ 权限 / 驱动 / 环境错误
  │    → 修环境，不动 locator
  ├─ App 不存在 / 身份不符
  │    → 启动或确认实例，不换副本
  ├─ 窗口不存在 / 标题变了
  │    → 先准备窗口；标题漂移才用窗口回退
  ├─ 同标题多窗口
  │    → 用本步骤目标证明；证明不了就停
  ├─ 元素找不到
  │    ├─ identifier 存在？→ 用它
  │    ├─ role + name 唯一？→ 用它
  │    ├─ 角色组 + name 唯一？→ 方案 A
  │    ├─ 祖先/上下文 + name 唯一？→ 方案 A
  │    ├─ 多个候选？→ 报歧义 / pick
  │    └─ 没有名字或 AX 被屏蔽？→ 不猜，改流程或人工
  ├─ 读不到树 / 时序
  │    → 等待、重读、readiness
  ├─ 输入送达不确定
  │    → 停止并报告；不重试未知输入
  ├─ 安全 / 系统界面
  │    → 检查点 / 自动授权 / point fallback
  └─ Web 内容
       ├─ AX 有 role/name → 方案 A
       └─ 只有 DOM/testid/iframe/canvas → Web Bridge 或人工
```

## 5. 方案 A 的边界

方案 A = **AX 证据包 + 有序匹配 + 唯一性校验 + 可解释回退**。

能解决：

- 同一控件的 role 漂移：`cell ↔ row ↔ statictext`，按钮/文本角色变体；
- 旧 path 失效时用 name/角色组重定位；
- 只有原生命中、没有 path 时，用 role/name/组回退；
- 同窗口同名候选的排序与歧义报告；
- Web 内容在 AX 里暴露的 ARIA role/name（不含 DOM 专属信息）。

不能解决：

- 窗口/应用根本不存在；
- 两个完全同名、同 role、同上下文的控件；
- 目标文本动态变化、无名字、无 identifier；
- SecurityAgent、系统密码框、Canvas、自绘控件；
- Web 的 `data-testid`、DOM id、shadow DOM、iframe（AX 不暴露）；
- 权限、时序、焦点、送达、流程语义问题。

出现这些情况时，不要继续加 locator 特判；按上面的层去处理。

## 6. 方案 B：Web Bridge（后评估）

只有采样证明 AX 对目标网页覆盖不足时才考虑：

- 检测 `webarea` 并显式启用；
- 用 CDP/Playwright 读网页 DOM 的 role/name/testid；
- 原生部分仍走 AX；
- 网页内定位和原生定位共用同一 runner 的 scope/窗口模型；
- 不默认启用，避免引入第二套元素模型和浏览器依赖。

## 7. 固定规则

- 新 role 回退必须归入明确的 role group，并有对照测试；
- 任何回退都要写入报告；
- 多个候选绝不取第一个；
- 路径只做 tie-breaker，不做主身份；
- 录制不为了补 path 在点击后读树；
- 读不到树不盲点，元素目标不降级成坐标；
- 不是元素身份的问题，不要改 resolver。
