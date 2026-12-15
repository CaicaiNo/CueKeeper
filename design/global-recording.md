# CueKeeper macOS 全局录制与跨 App 回放

HAOC-108 · 设计评审稿 · 基线 `3ada404`

`cuekeeper record --global` 开启当前 macOS 登录会话的录制。用户可切换 App 和窗口，工作台按实际顺序展示操作。全局 flow 使用 `version: 2`，每步声明作用域，回放按同一顺序验证并执行。归属不明、界面不可验证或涉及敏感数据时，时间线上留下可见的缺口，运行前要求用户处理。HAOC-107 的一键窗口识别继续走 v1。

> **当前实现（2026-12）。** 产品不采集键盘内容：helper 的指针 tap 只订阅鼠标按键、拖拽、滚轮和指针移动，不需要 Input Monitoring。键盘快捷键只有两个 Carbon 全局热键：Esc 停止录制/回放、⌃⌥P 暂停/继续录制（HUD 按钮下方显示这两个提示）；其他按键原样传递、不记录、不进入 helper。点击 AX `editable` 为 true 的控件时自动生成 `paste` 占位步骤和输入参数；Finder 文件名单元格等不可编辑的 `AXTextField` 不生成文本步骤。操作者随后在工作台填写文本，回放通过剪贴板一次粘贴。下文涉及 `text` / `key` 捕获、IME 合并、键盘热键、`values.json` 自动写入和输入监控的段落是旧设计的兼容说明；新录制不会产生这些事件。旧 flow 的 `type` / `key` / `paste` 仍可回放。

## 1. 捕获与作用域

现有 `native/recorder.swift` 使用会话级 CGEvent tap，按目标 App 和原生窗口过滤事件。`src/record.ts` 固定读取一个窗口，并在焦点变化时切断文本与滚动合并。v2 复用这些边界和输入归一化逻辑，在原生捕获端先判定事件归属，再交给 TypeScript 生成步骤。CGEvent 提供事件时间，AX 与前台通知各自存在可见延迟。[Apple CGEvent](https://developer.apple.com/documentation/coregraphics/cgevent) · [Apple AX 通知](https://developer.apple.com/documentation/applicationservices/carbon_accessibility/notifications)

| 输入 | 归属证据 | 切换规则 |
| --- | --- | --- |
| 键盘 | **不采集内容。** 只有 Esc（停止）和 ⌃⌥P（暂停/继续）两个 Carbon 全局热键被接收；其他按键不进入 helper，也不申请输入监控 | 焦点变化仍由前台通知和窗口证据记录；文本由真正可编辑控件的 `paste` 占位表达 |
| 点击、悬停、滚动 | 从事件点进行原生命中测试，核对 AX owner PID、窗口号、层级与上层遮挡 | 鼠标按下冻结作用域。已证明只激活窗口的点击生成导航。有证据交付给控件的点击保留为点击。无法区分时记缺口，避免回放时预聚焦改变第一次点击的含义。代只由流自己的上一步串起来：当前窗口的焦点（或当前窗口里的点击）决定 `ownedGeneration`，流自己的点击进入某个窗口时把「点击它然后离开」的那一代交给它，任何导航步都结束这条链。待定的按下（`decision: gap` 且帮手指出了窗口）只有在同一窗口、且世代正好是按下之后的那一代的焦点才能被证明为「只把窗口带到前台」而吞掉：它只能是按下之后的第一条焦点（窗口改了标题时是重取名的那一拍，Electron 页从 Welcome 改名即如此），中间的世代缺口不会让后来的「回到窗口」被当成激活。按下之后的第一次点击先结算它；同一世代已被同一进程**另一个窗口**的点击认领，不说明这一窗口已经聚焦，按下仍可能是激活；同一窗口的点击只有在它是流进入该窗口的那一击时才认领世代，回放里那一击之后再按下的点击不再认领。窗口名第一击（流离开过后、其世代没有焦点行确认）按 `decision: record` 记录为导航加点击，不再记缺口；无法命名落点的按下保留其点位并给出可编辑的警告，而不是留下阻断整条流的缺口，这正是 global-6ab51025 s11 曾留下 `CAPTURE_SCOPE_UNVERIFIED` 的原因 |
| 点击目标身份 | 命中元素自身有名字或 identifier 就用它；否则按顺序找唯一的证据：最靠近的**可按键祖先**（带 press action 且有名字 / identifier）、覆盖该点的唯一命名后代或兄弟控件（只在 24 pt 内但不覆盖落点不算）、最近的有名字祖先；文件项额外由文件本身命名：`AXFilename`（树的等价物是名称列）优先，其次文件 URL，最后名称列里的文本；日期/大小/种类列以及拼接各列的 row 名称都不是文件身份。Finder 的窗口树在窗口成为当前作用域时预先读一次（30 s 缓存、有界、不占事件流），因为点文件 / 文件夹会在点击自己的读树开始前就导航走，只有点击前的树还留着被点的项 | 只有角色没有名字的点击不是目标：记坐标并告警 `UNTARGETED_FILE_CLICK` / `UNTARGETED_ELEMENT_CLICK`，回放前必须改成有名字的元素；多个命名候选同时成立时不猜，记坐标并报 `CLICK_AMBIGUOUS_CANDIDATES`。回放遇到无名元素目标按 `AMBIGUOUS` 拒绝，不会静默点同角色的其他元素 |
| 拖拽 | 记录按下和抬起的 owner / window，拖拽期间绑定原窗口 | v2 先支持单窗口内拖拽。跨窗口、跨 App 拖放记 `CROSS_SCOPE_GESTURE` |
| 焦点变化 | `NSWorkspace` 激活通知、AX focused window 变化和原生窗口清单 | 同 App 切窗也推进焦点世代。由上一步引发且可验证的切换用 `focusAfter`，有明确用户切换证据的生成独立步骤。仅有迟到通知时记缺口 |

`list-windows` 提供 `pid`、`id`、`is_focused` 等字段，按 `pid` 与 `list-apps` 的 `bundle_id` 关联。录制开始与窗口归属冲突时，查询清单并交叉核实原生观察，要求前台 App 下只有一个一致的 focused window。PID 与进程启动标识只在当前会话缓存，进程退出或身份发生变化时失效。清单是查询时刻的状态，不能倒推已经结束的事件。原生 AX 系统级命中可区分叠在普通窗口上的界面。[Apple AX 命中测试](https://developer.apple.com/documentation/applicationservices/1462077-axuielementcopyelementatposition) · [Apple 前台应用](https://developer.apple.com/documentation/appkit/nsworkspace/frontmostapplication)

- Tap 回调只采集有限的事件元数据并快速返回。原生观察器为证据分配递增序号与单调时间，记录前后焦点世代、进程实例和窗口身份。队列按序提交，迟到的通知只能确认已有证据。冲突、超时、权限丢失或队列溢出都会切断合并并记缺口，禁止把后一个窗口的快照回填给前一个事件。
- 录制路径不以「每条事件读一次窗口树」为前提。原生在 `click` 上用 `kAXFocusedUIElementAttribute` 附加聚焦元素的 `role` / `name` / `bounds` / `editable` / `secure`，都是常数时间的单属性读取，不遍历树、不读控件值；secure 控件不带 label。新的键盘路径不存在：TS 侧收到任何遗留 `text` / `key` 事件都只记一次 `KEYBOARD_IGNORED` 并丢弃内容。可编辑点击直接生成 `paste` 占位，`read` 调用通常为 0。
- 读树只是兜底，且按窗口 + 焦点世代缓存：只有事件没带证据、也还没有 burst / 点击锚点时才读一次（快照预算 3 秒），读到或读不到的结果都缓存给后续字符，失败不级联。驱动在预算内没走完树会回答 `complete:false`，那只是慢，不等于树不可用（改标题、跟随目录、重绘都会重建树），所以只有这种「预算用尽」会重读一次，而且只对不改变屏幕的只读读树（悬停、文本兜底）生效：重试发生在手势之后，点击/滚动/拖拽再读一次可能描述的是手势刚造成的新画面。重试只被接受，当且仅当它仍覆盖该手势的点位；两次读共用一个 4 s 截止时间（含驱动进程余量），落在 8 s 文本积压线以内。首次失败应有的缺口不会被第二次失败降级成「窗口已替换、跳过该步」。`truncated` 与 `identity_unproven` 是树本身的问题，不重试。兜底读取不阻塞事件消费：文本先缓冲，读取在后台完成后再落成 `type` 步骤；读不到聚焦可编辑控件时按 `UNTARGETED_TEXT` 丢弃这几个字符并给警告，不产生 `STALE_CAPTURE` 缺口。队列落后 helper 超过 8 秒的文本统一按 `CAPTURE_BACKLOG` 丢弃，不生成一串缺口；录制开始 500 ms 内没有窗口证据的事件按 `CAPTURE_STARTUP` 丢弃；第一个可重放步骤之前的 `CAPTURE_SCOPE_UNVERIFIED` 缺口同样按 `CAPTURE_STARTUP` 丢弃（它没有可落脚的窗口，任何回放都无法执行），`CROSS_SCOPE_GESTURE`、`CAPTURE_GAP` 与读树失败等证据缺口仍然保留。指针手势（滚动 / 悬停 / 拖拽）仍按 `--window-id` 读快照并核对 owner，读取失败时按缺口处理。
- 事件 tap 必须与主 run loop 解耦：tap 的 run loop source 装在独立线程上，tap 回调只复制事件、投递给主线程，然后立即返回，所以主线程做焦点探测、AppKit 或指示器时不会让系统把 tap 当成超时禁用。主线程处理指针事件的 AX 工作受 120 ms 总预算约束，每次读取（单属性、hit test、action 列表、enhanced-interface 两次写）拿「剩余时间」作为自己的消息超时，预算用尽后不再发起新读取，目标应用忙时证据退回 Quartz 已证明的窗口层。主线程的焦点探测另有 150 ms 总预算。输出行先入队、由后台串行队列写 stdout，读端落后只拖慢写队列，不会把 `write` 堵在事件处理里。主线程处理超过 250 ms 会以 `TAP_SLOW_CALLBACK` 报一次（前 3 次），带上当时在处理什么（hover / pointer / scroll）。系统真的禁用 tap 时，tap 线程先立即重新启用，再把「原因、上一次处理耗时、在处理什么、本会话第几次」投递给主线程写进 `TAP_INTERRUPTED` 警告；`STALE_CAPTURE`（`detail: tap_interrupted`）仍然保留，因为重新启用只能证明之后可观测，不能证明禁用区间没丢输入。会话定时器保留同一条恢复路径，防止通知没送到时 tap 一直停着。**没有键盘 filter、键盘 tap 或文字事件**；Esc（停止）和 ⌃⌥P（暂停/继续）由 Carbon 全局热键接收，HUD 的暂停/继续和停止按钮调用同一条切换路径（⌃⌥P 的默认键在 `SessionHotkey.pause` 定义，HUD 提示在 `IndicatorControlsLayout.pauseChord`）。hover 和 scroll 是只读事件，使用会话定时器和激活通知维护的前台状态。
- **同一个窗口的树只读一次**：缓存键是 `app + pid + processInstance + windowNumber`，并记下读取时的窗口标题与窗口根 `bounds`。后续点击、悬停、拖拽、滚动与文本兜底都用这棵树补全 `path/index`，不再读树。失效条件是标题变化、事件点落在缓存 `bounds` 之外（窗口缩小或移动）、缓存 `hitTest` 为空、以及缓存超过 30 s TTL；命中任一条就重读一次并替换缓存。缓存按窗口分别保存，最多 8 个窗口（LRU 淘汰），secure 区间开始与结束时清空；切换焦点本身不让其他窗口的缓存失效。滚动用缓存里的「滚动前」树给自己的步骤命名，用完立刻丢弃，不留给后续事件。点击若把焦点移到缓存树没显示为聚焦的可编辑控件上，这棵树也立即丢弃，避免后续文本兜底沿用旧焦点。
- 用户点另一个窗口把它带回前台时，那次按下本身会带来激活，它引发的焦点被系统吞掉，随后第一击与该激活的世代相同，没有任何焦点行能确认这个世代。所以「流离开过的窗口」上的第一击按 `decision: record` 且帮手指出了带角色、同进程窗口的元素时，就把自己命名的窗口当作证据照常记录，不记缺口；之后的点击仍要证明指向它自己的窗口。这正是 global-6ab51025 s11 留缺口的那一击原先走到的分支。
- 坐标不是主路径：点击目标优先用 helper 的即时命中证据（`role` / `name` / `identifier` / 屏幕 `bounds`）。点击事件附带点击瞬间、属于同一 owner 的 `hit`；当窗口/页面切换让该击暂时是 `decision: gap` 时，TS 端暂存这击，后续输入证明点击已发生时仍按 `hit` 记元素步骤（`CLICK_NAMED_FROM_NATIVE_HIT`）。`hit` 的 bounds 必须覆盖点击点，角色不能是窗口/页面容器，名称与 identifier 至少有一个；只由后续 focus 证明是纯激活时仍只输出导航。hover / scroll 不读取也不携带 `hit`。已经读到的树只用来补全 `path/index`，绝不为了补全再读一次树；文本目标优先用 helper 的聚焦元素证据。只有当任何元素证据都没有时点击才落到 `point`——包括只命中窗口根的空白点击——并且必须带明确警告（`UNTARGETED_ELEMENT_CLICK` / `UNTARGETED_FILE_CLICK` / `NATIVE_POINT_FALLBACK`）。坐标步在工作台时间线上标成「坐标回放 · 需确认」，dry-run 以 `UNSAFE_POINT` 拒绝，必须先改成元素目标才能通过。
- 录制侧先尽量录准，再谈事后确认。两处补强：
  - **点击前的树**：当前窗口成为当前作用域后，除了一次有界的预读，还每 250 ms 后台读取该窗口，保留最近 6 棵带时间戳的树；点击按自己的 `seen` 选择点击前最近的一棵。事件处理即使落后于点击、或上一次点击后才发起的读还没来得及完成，点击也能拿到它发生时的屏幕。轮询适用于所有 app，不只 Finder：Electron 窗口也会在点击时替换整棵 AX 树，窗口标题不变也不能靠点击后的读命名。轮询与预读/落定读互斥，同一窗口不会同时向驱动发两次读；读失败只丢这一棵，不产生缺口。Finder 窗口成为当前作用域时，用一次有界的后台读（30 s 缓存、不占事件流、读失败不报缺口）把屏幕记下来。点文件 / 文件夹会在点击自己的读树开始前就导航走，窗口标题和内容都换了；此时只有点击前的树还能命名被点的项，而且**目标与作用域必须来自同一份点击前的证据**——同一坐标在新目录常常压着另一个文件，从导航后的树命名就会记下用户没点过的目标。所以有点击前的树时，Finder 的目标和窗口标题都取它；点击自己导航且只有导航后的树可用、或事件标题已经是目的目录而无法区分点击前后画面时，保留坐标（`UNTARGETED_FILE_CLICK` 会写明读到的已是另一个标题的窗口）。例外是能证明的导航目标：点击确实打开了文件夹时，新窗口标题就是被打开的文件夹名；侧边栏/路径控件在新树同一点仍有同名项时用该控件，否则记同名的 row 家族文件夹项（`CLICK_NAMED_FROM_FINDER_NAVIGATION`），不拿新目录同点的文件当目标。Finder 的导航键（⌘↑ / ⌘↓ / ⌘[ / ⌘] / ⌘⇧G）会先让旧树失效：按键前发起、按键后才返回的预读/落定读也会被丢弃；按键后的第一次点击改用按键后读到的目录命名，作用域也跟到该目录。启动 500 ms 内的首次点击不会被启动检查提前改写旧标题，无法确定落点属于哪个画面时保留坐标。点击自己的读树仍是常规路径，缓存只是它之前的那一眼：点击前读到的树（前一次点击的 settle 读或窗口缓存）参与命名，但只有 settle 读能把点位判成「空白」并丢掉这一步，较旧的缓存只能命名、不能删步骤。
  - **匿名容器**：Electron 页面在命中点上方通常是几层匿名 `group`。命中节点没有名字时，按「自身 identifier → 最近的可按键祖先 → 覆盖落点的唯一可操作后代 / 命名兄弟 → 最近的有名字祖先」找唯一候选，各自给 `CLICK_NAMED_BY_IDENTIFIER` / `CLICK_NAMED_BY_PRESSABLE_ANCESTOR` / `CLICK_NAMED_BY_NEARBY_CONTROL` / `CLICK_NAMED_BY_CONTAINER_LABEL`；候选多于一个就地停止，保留坐标并报 `CLICK_AMBIGUOUS_CANDIDATES`，不猜，也不再用更大的父级兜底。候选必须唯一、非 secure、非可编辑、面积不超过窗口 1/4（布局不是控件）。邻近规则只接受**可见、驱动能操作**且**bounds 覆盖落点**的节点（有 action ref 或 press action）：单纯在 24 pt 内的按钮或静态标签都可能属于别的控件，按它回放会把物理点击挪到用户没点的地方，因此它不构成目标、保留坐标；这类邻近候选仍会阻止更大的命名父级吞掉点击。
  - **停录统计**：`record --global` 结束时汇报 click 总数、元素目标数、坐标兜底数以及解释兜底的 warning 码（JSON 信封里的 `data.clicks`，人类可读输出里同一行）。warning 只统计**最终仍保留坐标、且真的写入了 flow** 的步骤：双击第二击把同一步升级为元素后，第一击的坐标 warning 不再计入；达到步数上限而被截掉的点击也不计入。会话级 `warnings` 仍保留完整诊断。它衡量录制质量，不代表回放成功率；元素目标率不设硬指标，门槛是错目标为 0。
- 元素目标也可能没有可执行动作：Electron 页面里带名字的往往是容器，驱动只给真正能按的节点分配 action ref。录制保持「元素身份」（名字 / identifier）不变，并在控件及其所有容器都没有 action ref 时给 `CLICK_TARGET_UNPRESSABLE`，提示回放只能按控件中心做物理点击。回放侧的恢复顺序是：最近的**可操作祖先**（`click <ref>`）→ 该控件自身 bounds 的中心（物理点击，走 `UNSAFE_POINT` 同一条窗口/落点校验，需要 `--headed`）→ 两者都没有时以 `UNSAFE_TARGET` 点名控件并提示重新拾取。窗口 / 页面根节点的 ref 不算可操作目标，避免把「点窗口根」当成点了控件。若语义按压返回 `ACTION_FAILED`（刚激活的 Electron 页面常见：树读得到、控件还没接受 AXPress），先等 300 ms 重读快照，目标仍唯一解析才重试一次同样的按压；仍失败且目标有 bounds 时改点**同一控件**的中心（报告注明 `CLICK_POINT_FALLBACK`），没有 bounds 或中心点击也失败则以 `ACTION_FAILED` 停止并写明控件与尝试次数。最多一次语义重试加一次物理回退，安全控件不进入这条恢复路径；重读后目标无法证明时宁可不点，也不按旧坐标点。
- 上面是失败后的兜底，预防在派发之前：`activate_app`、`focus_window` 以及任何声明了 `focusAfter` 的步骤（`wait` / `hover` 不接管焦点，不算）把后面的第一个 `click` / `type` / `key` 标成「切换后的第一次输入」。该步在派发前先做就绪证明：相隔 200 ms 连读两次快照，要求两次是**同一窗口、同一进程实例**上同一位置的同一控件，且没有 `disabled`；取证直接复用该步派发时选目标的规则（右键容器取它选中的行、`type` 取它最终要输入的控件，含焦点启发式与 name/value 兜底），派发用的就是证明接受的同一份快照。`type` 的目标还必须唯一：命名字段仍匹配多个、多于一个可编辑控件自报 focused、或两个候选与锚点的距离分不出先后，都当还没就绪，持续不收敛时以 `TARGET_NOT_READY` 停止而不是挑第一个；控件级安全属性在每条 `type` 路径上都先拒绝（`UNSAFE_TARGET`），聚焦宿主行本身也要证明。两次读数一致后、派发之前还会在预算内再确认一次前台：取证期间用户切走则 `FOCUS_INTERRUPTED`，不发 `focus-window`、零输入。坐标点击与 `key` 这类没有元素目标的步骤必须读到真实窗口 `bounds` 且两次一致。证明阶段只读：不调用会重开窗口的 Finder 侧栏准备路径，提示阶段零点击。同标题窗口在证明阶段把「还没有窗口持有目标」和「候选树暂时读不到」都当作还没就绪、在同一预算内重读，真歧义仍报 `AMBIGUOUS_TARGET`，驱动自身故障保留原码。整段最多 1.5 s，一个单调时钟截止时间同时约束选窗、焦点、身份校验、快照与重试，**挂住不返回的驱动调用也被截止**，迟到结果被丢弃、不产生输入，超时报 `TARGET_NOT_READY`；截止信号一直传到焦点命令发出前，截止后才返回的前台观察不会再发 `focus-window`。等待期间可能出现密码提示，所以派发前重新核对 secure input 与系统弹窗门禁。只有这一次有效：同窗口的后续步骤不再等待，避免整条流程变慢。目标证明就绪但按压仍返回 `ACTION_FAILED` 时交给上面的重试 / 中心点回退，不用「不稳定」掩盖真实不可用。上下文菜单项走菜单自己的打开-重试路径；没有 name / identifier 的目标只证明窗口，具体拒绝仍由该步自己的 `AMBIGUOUS` / `UNSAFE_TARGET` 给出。录制侧不写固定等待：步骤的 `atMs` 已经保留「激活到下一步」的观测间隔，回放不拿它做 sleep。
- Electron 编辑器（VS Code 一类）把文本面暴露在聚焦的可编辑控件之下，同时用一层更深的 group 承接指针命中。点击落点在聚焦可编辑控件的 bounds 内、而命中的是容器时，target 直接取聚焦控件（`FOCUSED_EDITABLE_TARGET`），点击与文本都不读树；点击当时没有焦点证据、后来由文本事件证明控件的，已记录的容器点击就地改成该控件（`CLICK_RETARGETED_TO_TEXT`）。没有焦点证据时复用点击证明的控件（`TEXT_TARGET_FROM_CLICK`）；既无证据也无点击锚点才走一次兜底读树。
- 对标题动态变化的窗口，录制会话内以原生窗口身份跟踪并复用同一 `windowKey`。窗口销毁后再开，即使标题相同，也分配新键。按窗口 ID 读树时，身份只看驱动返回的 `window.id`：标题只是提示，记录时与读取时不同（编辑器的未保存圆点、问题计数、Finder 跟随目录）都要读取成功，解析用驱动同一份回答里的标题，读失败的错误里带窗口 ID 与实际标题。按标题选窗的 `snapshot` 仍然要求标题精确相等。PID、原生窗口号、AX ref、事件坐标和未经筛选的 AX 树均不写入 v2 flow。

### 窗口以外的界面

| 界面 | AX 归属判定 | 支持边界 |
| --- | --- | --- |
| Dock | Dock 的系统级 surface，owner 用 AX 命中 PID 与受信系统组件交叉验证 | P3 按应用 bundle ID 选择图标。Dock 位置、自动隐藏和显示器变化由适配器验证，坐标不进入 flow |
| App 菜单栏和上下文菜单 | 菜单栏使用 owner App 的 `AXMenuBar`，owner 可以和键盘焦点不同。上下文菜单核对打开它的窗口与元素 | P3 记录 App 菜单路径，优先验证稳定标识，名称路径必须唯一且可识别本地化 |
| 系统状态项 | 通过系统级 `menu-bar-extras` 或状态项实际 owner 验证，可为系统进程，也可为第三方 App | P3 逐项开放经过实机验证的适配器，未知项记 `SURFACE_UNSUPPORTED` |
| Spotlight | 独立系统 overlay，以实际 AX owner、角色和可见性验证。适配器按支持的 macOS 版本识别，进程显示名仅用于诊断 | P3 验证打开与按 bundle ID 确认应用结果。任意搜索结果、排名、个性化建议及搜索原文均不进入契约 |
| Sheet、App 弹窗 | 验证宿主 PID、附着窗口与是否为普通 App UI | 同窗口可验证的普通 sheet 仍用窗口作用域，使用 sheet 下的控件 locator。独立窗口分配新键。不同 PID 的安装器或卸载器须有自己的可验证 bundle ID 和窗口 scope |
| 系统授权与密码界面 | 可能由独立的 Security Agent 呈现。来源以已验证的触发步骤和 secure 边界为证据 | 记录有作用域的人工检查点。无法关联触发窗口时保留 `SECURE_INPUT` 缺口。[Apple Security Agent](https://developer.apple.com/library/archive/documentation/Security/Conceptual/Security_Overview/Architecture/Architecture.html) |

驱动区分 App 拥有的 `menu` / `menubar` 与系统 surface。macOS Dock 的 `open-system-surface` 结果不能当作已经显示且可操作的证明。Spotlight 的 Command-Space 是系统常见入口，适配器需验证实际结果，不能假定快捷键仍是默认值。这些是能力探测的依据，CueKeeper 固定的驱动版本和目标 macOS 版本以 fixture 与批准后的实机验证为准。[Apple AX 属性](https://developer.apple.com/documentation/applicationservices/carbon_accessibility/attributes) · [Apple Spotlight 快捷键](https://support.apple.com/en-euro/guide/mac-help/mh26783/mac)

## 2. Flow、schema 与工作台

v1 的 `flowSchema` 和 `reportSchema` 都是 `version: 1` 的封闭对象。全局流采用独立的 v2 封闭对象和解析分支。v2 没有主窗口，也没有默认作用域。目标只从当前步骤产生。已有 v1 文件继续由原解析和执行路线处理，保存时保留原版本及哈希。旧版工具读取 v2 会拒绝。新工具在桌面调用之前完成版本与功能检查。

| 契约位置 | v2 schema diff |
| --- | --- |
| `Flow` | `version: 2`，保留 `id`、`name`、`steps`。移除 `target`。允许 `appPaths?: Record<BundleID, MacAppPath>`、`inputs?: InputName[]`、`intents?: Intent[]`。P2 支持 1–500 步，ID 唯一。顶层 `setup`、`behaviors`、`behavior` 调用和 `shell` 暂限 v1 |
| `step.scope` | `window` 为 `{ kind, app, windowKey, windowTitle }`。`app` 为 `{ kind, app }`。P3 `surface` 以 `surface` 枚举区分 `dock`、`app_menu_bar`、`app_context_menu`、`menu_bar_extras`、`spotlight`。App 菜单栏要求 `app`。上下文菜单还要求 `windowKey` 和 `windowTitle`。其他 surface 只含 `kind`、`surface`。`gap` 是唯一无作用域的步型 |
| 窗口与 App 步骤 | 窗口动作和元素断言使用 `window`。新增 `launch_app`、`activate_app` 使用 `app`，`focus_window` 使用 `window`。可能改变焦点的动作可带 `focusAfter`，使用与目标相符的 `window` 或 `app`。`type` 可用 `text` 或 `input`，二者必须恰有其一。`paste` 以 `source: { kind: "copy", stepId }` 或 `{ kind: "input", input }` 取代内联剪贴板值。窗口动作的 locator 使用元素契约，P2 拒绝 v2 原始坐标兜底 |
| 条件等待 | `wait` 允许 `window`、`app` 或 `file` scope。`check` 可为 `{ kind: "window_exists", equals }`、`{ kind: "element_enabled", target, equals }`、既有的安全元素条件，App scope 下的 `{ kind: "app_running" \| "app_installed", equals }`，或 file scope 下的 `{ kind: "file_exists", equals }` / `{ kind: "file_stable", quietMs }`。file scope 为 `{ kind: "file", directory, name }` 或 `{ kind: "file", directory, suffix }`，只读本地下载目录。进程退出用 `app_running: false` 的等值比较。`timeoutMs` 默认 15 秒，上限 30 分钟 |
| 人工检查点 | `manual_checkpoint` 包含 `id`、触发块的 `scope`（窗口）、`triggerStepId`、`reason: "secure_input"`、`resume: { scope, check }` 和 `timeoutMs`。触发步紧邻检查点，且作用域一致。`resume` 用同一套只读条件，由录制结果提出或由工作台确认。占位未确认或未填恢复条件时，作为缺口阻塞实时回放 |
| P3 与缺口 | `open_system_surface`、`surface_press` 使用 `surface`。`surface_press` 的 selector 按 surface 分支校验，例如 Dock 的 `bundleId`、App 菜单的标识路径。`gap` 只保存 `id`、`kind`、`code`，不包含原始事件。存在尚未处理的缺口时整条 flow 在产生副作用前被拒绝 |
| `Intent` | 沿用 HAOC-99 顶层注释模型。每个可执行注释保存 `id`、`action`、封闭的 `params`、连续的 `sourceStepIds`、`equivalence`、`skippedUiStepIds` 和 `observableEffects`。跳过的界面步骤必须是来源区间的有序子集。`observableEffects` 由适配器定义，包含作用域及可验证条件，例如 Installer 打开指定 pkg。可执行的 `equivalence` 限于 `same_ui` 和 `same_end_state`。编译后的计划项继承原始区间的起止作用域。替换区间不得重叠，区间、参数、类别或效果变更后重新确认 |
| 引用规则 | `app` 为已解析的 bundle ID。`windowKey` 在 flow 内唯一绑定 App，同键后续可携带新标题作为显示名。首次绑定使用首次实际需要时的精确标题。`appPaths` 每个 bundle ID 最多一条 macOS 绝对 `.app` 路径，且必须被该 flow 引用。`inputs` 只保存参数名，值不进 flow。引用必须存在，`copy.stepId` 必须指向已出现的合规复制步。解析器另校验作用域、动作和 P2/P3 能力组合 |
| 输入参数值 | 录制时把 `type` 步骤读到的非安全文本写进 flow 同目录的 `<flow>.values.json`（`0600`，临时文件 + rename）。文件含 `version: 1`、`flowId`、`updatedAt`、每个参数的值、`complete`/`issues`、来源步骤与目标控件；`sensitive` 条目只有标记、没有值。它不进 `flowV2Schema`、`hashFlowV2`、`flow validate`、报告或发布集；`resolveValues()` 按同名文件 → 同目录 `flowId` 最新的顺序查找。文件损坏只警告并按「没有值」处理，缺值仍按必填。`record --global --no-input-values` 关闭写入，`run --no-stored-inputs` 关闭读取，显式 `--inputs` 永远优先 |
| `Report` | `version: 2` 并保留 `flowId`、`flowSha256`、`startedAt`、`mode`、`status` 和顺序 `entries`。每个 action entry 带 `scope`，可带 `phase`、经验证的语义来源、`delivery` 与错误码。语义结果含 `intentId`、`sourceStepIds`、实际采用的 `equivalence`、实际跳过的 `skippedUiStepIds` 与效果核验结果。回退时按原始步骤记结果，并保留未采用的候选及原因。身份验证按 App 记录，移除单数 `appIdentity`。缺口、全局验证失败可以没有作用域。报告不含运行时 PID、绝对 App 路径或输入原文 |

最小跨 App 样例，前两个窗口标题均来自待回放的测试夹具。

```json
{
  "version": 2,
  "id": "cross-app-smoke",
  "name": "跨 App 输入并检查窗口",
  "inputs": ["sampleText"],
  "steps": [
    {
      "id": "s1", "kind": "type",
      "scope": { "kind": "window", "app": "com.apple.TextEdit", "windowKey": "editor", "windowTitle": "QA Notes" },
      "target": { "kind": "element", "role": "textfield" }, "input": "sampleText"
    },
    {
      "id": "s2", "kind": "activate_app",
      "scope": { "kind": "app", "app": "com.apple.finder" },
      "focusAfter": { "kind": "window", "app": "com.apple.finder", "windowKey": "files", "windowTitle": "QA Files" }
    },
    {
      "id": "s3", "kind": "assert",
      "scope": { "kind": "window", "app": "com.apple.finder", "windowKey": "files", "windowTitle": "QA Files" },
      "check": { "target": { "kind": "window" }, "expect": { "property": "title", "equals": "QA Files" } }
    }
  ]
}
```

**哈希与分发。** 沿用 `hashFlow` 对完整文档的 canonical JSON 算 SHA-256，递归排序对象键，保留数组顺序。v2 的版本、scope、步骤顺序、应用路径、参数名和已保存 intent 都参与哈希。报告关联用 `flowId + flowSha256`，执行时提供的输入值和机器快照不进入哈希。`scripts/schemas.mjs` 发布版本化 schema，保留现有 v1 schema 路径。P2 接入 CLI validate/record/run、工作台与本地报告查看。现有 batch、独立 behavior 和上传打包依赖 v1 契约，P2/P3 使用时提前给出 `UNSUPPORTED_FLOW_VERSION`，后续按入口独立支持。

**时间线。** 用 `stepId` 关联录制、计划、报告和证据。每行显示 App、窗口或 surface，同一作用域连续段可折叠并保留原始序号。支持按 bundle ID + `windowKey` 筛选，另给每个作用域显示步骤、失败与耗时汇总。跨 App 切换显示独立行，步骤自己的 `focusAfter` 展示为结果。快照与拾取状态按 `windowKey` 隔离。切换选择、重新捕获或编辑过 flow 后，只有作用域和哈希匹配的快照及报告可关联。

**Setup 推断。** 按输入、导航及 `focusAfter` 首次引用派生 `app_running` 与 `window_ready` 提示，分别去重到 bundle ID 和 `windowKey`，显示首次需要的 `stepId`。纯观察步骤不生成启动或开窗口的修复提示。明确的启动、激活和聚焦动作出现在录制的位置，且满足其后的相应提示。观察就绪与自动启动在首次实际需要处记为 `prepare`，可在报告展开。若窗口要由前序动作打开，只等待实际出现，避免提前执行、伪造文档窗口或改变依赖时序。

## 3. 回放编排

**会话准备。** 校验 flow、缺口、能力、运行时输入和 App 路径格式，创建只覆盖本次运行的桌面独占租约与取消监听。实时 v2 需操作者显式开启前台回放。有人工检查点时还需可用的人机交接通道。只读 dry-run 使用按作用域索引的离线 fixture，输出 `resolved` 或不可验证，且无启动、聚焦、剪贴板与输入操作。后台/批量模式拒绝 v2 的实时执行。

```text
Validate → ResolveScope → Prepare → ConfirmForeground → Dispatch → Verify → Next
                         └─ read-only → ObserveScoped → Verify → Next
                         └─ manual_checkpoint → HandOff → ObserveScoped → Next
any failure/cancel → Stop → Release
```

1. **ResolveScope**。按 bundle ID 建进程会话，复用 `AppIdentitySession` 的路径、窗口 owner 与原生身份验证。需要绑定或启动时，校验 `.app` 的真实路径与 bundle ID，允许前置步骤安装该 App。有 pin 时从精确 URL 启动并反查实际进程，禁止替换成同 ID 的其他副本。无 pin 时要求唯一已运行实例，或在获准启动时唯一已安装副本。v2 多 App 用 `appPaths`，拒绝含糊的单值 `--app-path`。同一 flow 暂以一个 bundle ID 对应一个已绑定进程实例。只读检查可观测该进程退出，后续输入需要它时不得静默重新绑定。
2. **Prepare**。对输入步，在该 App 首次需要时按授权启动缺失 App，默认准备预算 15 秒，可取消。运行中已绑定进程消失时停止，防止用新实例接着旧状态。`launch_app` 允许已运行的同一实例作为幂等成功，明确校验启动结果。`activate_app` 要求进程已运行，`focus_window` 只聚焦已解析的窗口。窗口首次精确标题匹配必须唯一。绑定后跟随已证明存续的同一窗口，改名继续可用，原窗口消失或身份不再可证时阻塞。同标题的新窗口不能接管旧键。下一步需要另一个窗口时使用新键。
3. **ConfirmForeground**。当作用域确需输入时，确认前台 PID、窗口号、focused window/element 或 surface owner 一致，并检查模态层、secure input、用户输入与焦点世代。菜单动作先验证所属 App 的菜单栏，从根重新解析并等待层级可用。窗口切换前收束本运行打开的菜单，核对已关闭后才继续。普通断言在 `ObserveScoped` 路径读目标对象，无须抢焦点。
4. **Dispatch / Verify**。同一时刻最多一个副作用命令。驱动须能在投递边界重新验证绑定对象，优先精确窗口与原生 AX 元素的定向操作。需要物理输入时，适配器必须提供投递前检查、窗口命中与有界输入；独立 CLI 调用间的一次前台查询不足以证明后续投递安全。无法建立投递保护返回 `UNSAFE_TARGET`。操作后再验证身份、交付和声明的 `focusAfter`。可能已投递时记 `delivery_uncertain` 并停止，禁止重试或自动切到下一 App。
5. **Stop / Release**。自动执行期间可观测的人工鼠标/键盘介入，或预计之外的 App、窗口、菜单 owner 变化，令当前或下一待执行步骤 `FOCUS_INTERRUPTED`。声明的 `focusAfter`、可验证的导航和紧邻的人工检查点可消费相应焦点变化。取消后释放本次持有的键/鼠标、观察器与租约，并终止本次派生的命令。阻塞后需要用户重新发起运行。已发生的 App 操作无通用回滚。

**条件等待。** 下载、安装与卸载使用可取消、有截止时间的只读观测。录制以可验证的窗口/进程事件生成候选条件，工作台可补充完成指示或可用按钮。单调时钟计算预算，优先订阅状态通知并有限轮询补漏，检查当前状态而非仅消费通知。等待可绑定尚未出现的窗口或探测已退出的进程。安装状态通过受信安装清单与精确 bundle/path 身份确认。安装包落地以下载界面完成且目标文件可唯一定位为准，进程退出单独不足以证明安装或卸载成功。只读等待禁止补点、重开窗口或反复激活。不能从空闲段推断条件时，在工作台标注为待确认。

**人工授权交接。** Secure 输入拒绝持续有效，允许录制在安全边界之后继续。确认触发关系后，连续 secure 区间折叠成一个 `manual_checkpoint`。当预期的授权界面出现在绑定触发步之后，`Verify` 只允许进入紧邻的 `HandOff`，同时撤下输入记录与截图路径。操作者在真实系统或 App 界面完成授权，通过独立于目标 App 的会话控件确认继续。即使系统复用已有授权而没有再次弹出窗口，也需完成继续确认和恢复条件验证。随后核实 secure 状态已清除，并满足 `resume` 的只读条件才重新获取输入权限。默认等待 120 秒，可由用例延长。落在密码框或确认按钮上的未命名 secure 点击不会保留为点：没有密码就无法重放它，整个区间升级为 `manual_checkpoint`；只有具名的取消/关闭按钮保留在检查点之后。取消、拒绝、超时或不能证实恢复状态时停在检查点。若在自动步骤中碰到未知 secure 界面，当步阻塞。管理员密码与登录密码一律由操作者在目标界面输入，CueKeeper 无需读 Keychain 或接收密码。报告只记录检查点、触发步、恢复条件类型和结果。

```json
{
  "id": "auth-install",
  "kind": "manual_checkpoint",
  "scope": { "kind": "window", "app": "com.apple.installer", "windowKey": "installer", "windowTitle": "Install Test App" },
  "triggerStepId": "confirm-install",
  "reason": "secure_input",
  "resume": {
    "scope": { "kind": "window", "app": "com.apple.installer", "windowKey": "installer", "windowTitle": "Install Test App" },
    "check": { "kind": "element_enabled", "target": { "kind": "element", "role": "button", "name": "Close" }, "equals": true }
  },
  "timeoutMs": 600000
}
```

**剪贴板。** 同桌面会话串行使用真实剪贴板和变更计数。合规的 `Cmd+C` 必须在已批准的测试作用域执行，核对目标及复制后的变化，建立只在本 run 中有效的 `(stepId, changeCount)`。引用复制的粘贴要求该标记仍对应当前剪贴板。`source: input` 在确认目标后写入本次提供的测试文本，并记录该次写入对应的变更计数。两条路径均聚焦唯一非 secure 控件，在发送 `Cmd+V` 前复查来源与焦点。来源不明、复制未更新、出现外部写入或粘贴结果不可确认时阻塞或按不确定交付停止。启动前告知测试会改变剪贴板。结束时保留用户可见的实际状态，避免自动回写覆盖用户后来复制的数据。计数用于发现变化，所有检查仍受系统事件时序约束。[Apple NSPasteboard changeCount](https://developer.apple.com/documentation/appkit/nspasteboard/changecount)

**IME。** `type` 将已绑定的文本走 Unicode 注入。全局默认回放不查询或切换 TIS，不保存或还原录制时输入法。物理键仍有输入法差异，优先使用可验证的按键语义或 committed text。无法确认 IME 的提交结果时仅产生待填写输入或 `IME_COMMIT_UNVERIFIED` 缺口，禁止把拼音候选串当作最终文字。参见 `docs/ime.md`。

### 语义 intent 准入

用 HAOC-99 的确定性规则按 App、窗口、AX role/label、按键序列和可观察结果识别连续步骤。以用例观察到的窗口、对话框、提示、选项、授权、进度和可验证副作用判定等价。可观察结果与观察顺序都是准入条件。安装或卸载成功等最终结果本身不足以证明等价。

| 类别 | 可观察行为 | 准入 |
| --- | --- | --- |
| `same_ui` | 保留同一目标与用例可观察的窗口、对话框、提示、状态转移和结果。可用稳定动作代替双击、快捷键等手势 | 默认准入，已确认且运行前复验通过的候选可进入默认 `prefer` 计划。工作台可选择原始计划。若用例检查被替代的手势反馈，保留原始步骤 |
| `same_end_state` | 有可验证的同一终态，跳过了菜单、编辑框等可见步骤 | 仅用于准备步骤，或测试员明确接受跳过的非验证步骤。工作台必须逐项展示「将跳过 N 个界面步骤」，由用户对该候选显式确认。覆盖界面断言、授权检查点或流程必需的观察点时拒绝替换 |
| `different_behavior` | 改变被测流程，或绕开授权、许可、安装选项、确认或进度。即使最后文件与进程状态一致，行为仍有差别 | 录制回放拒绝此类别，确认为何种 intent 均不能改变准入。未来如需无界面任务，应由用户单独声明为 headless 动作，使用独立于录制回放的入口 |

类别取自已验证的动作及其适配器路径，由编译器复核。工作台展示参数、类别、可观察副作用和完整原始步骤。未确认、缺少必要证据、包含不相关输入或标为 `different_behavior` 的建议保留原始计划。导入文件若要求执行 `different_behavior`，在任何桌面调用前报告 `INTENT_EQUIVALENCE_REJECTED`。禁止通过改类别绕过校验。

回放以原始 `steps` 为真相源。只有在已证明替代动作尚未送达输入或改变状态、原区间仍能安全执行且与已确认参数一致时，允许按已声明的回退策略重放原始区间。已发生或无法排除副作用时停在当前 intent。

## 4. 系统动作与 HAOC-99

| 动作 | 稳定参数与可验证结果 |
| --- | --- |
| `launch_app` / `activate_app` | bundle ID 与可选 `appPaths`。从系统应用清单解析安装位置，确认进程已启动或指定进程成为前台。Dock 未固定该 App 仍可直接启动或激活 |
| `focus_window` | 窗口 scope，确认原生窗口 owner 和焦点切换结果 |
| `open_system_surface` | 声明 Dock、App 菜单栏、系统状态项或 Spotlight。适配器验证实际可访问且 owner 一致。可见或可按其语义打开时执行，失败即停 |
| `surface_press` | Dock 图标按 bundle ID，App 菜单按唯一菜单路径，系统状态项按经过验证的标识，Spotlight 应用结果按 bundle ID。名称只可作为待确认的唯一匹配。索引与屏幕位置留在临时命中阶段 |

系统导航基础动作属于 `steps`。P3 的 Dock `surface_press` 可提出 `launch_app` intent，前提是通过 `same_ui` 核验。HAOC-99 的 `open_app` 和 `switch_app` 分别映射到 `launch_app` 和 `activate_app`。首批另验证 `open_file` 打开 pkg 与 `rename_file`。`download_file`、`open_url`、`type_text`、`delete_file` 仍是待评估候选，须先定义作用域、输入来源、类别和可观察结果。

本节与 §3 的准入规则是 HAOC-99 共享编译器的前置约束。HAOC-99 现有 `covers` 对应 v2 的 `sourceStepIds`，两种 flow 的执行都保留连续区间与原始计划。实现前须同步 HAOC-99 的语义动作设计、目录和 `rename_file` 纵切，使两种 flow 使用同一准入和报告口径。

### 打开 pkg、安装与卸载

- 用例从双击 pkg 后出现的 Installer 窗口继续时，`open_file` 可用 `open <pkg>` 或 `open -a Installer <pkg>` 替换双击，类别为 `same_ui`。执行前验证同一个 pkg 和实际解析的 Installer 身份，执行后验证前台 Installer 打开了该 pkg，并接上相同的交互步骤。命令退出码不足以通过核验。若用例检查 Finder 双击反馈、文件关联本身或其他入口特有行为，保留该原始步骤。[Apple Launch Services](https://developer.apple.com/documentation/coreservices/launch_services) · [Apple 命令行指南](https://developer.apple.com/library/archive/documentation/OpenSource/Conceptual/ShellScripting/CommandLInePrimer/CommandLine.html)
- 安装路径禁止以 `installer -pkg` 替换 Installer GUI。它属于 `different_behavior`，会绕开用例要观察的许可、安装位置、选项、管理员授权和进度等界面。首轮保留实际出现的安装器步骤、人工授权及条件等待。`install_pkg` 默认不进入 intent 目录。
- 卸载路径禁止以 `rm -rf` 替换 Finder 移到废纸篓或卸载器操作。它属于 `different_behavior`，会跳过确认、授权和应用自身的清理流程。首轮保留 Finder 动作、卸载器 GUI、授权检查点和结果断言。`uninstall_app` 默认不进入 intent 目录。

### `rename_file(path, oldName, newName)` 纵切

1. **识别。** 从下载完成记录与 Finder 实际选中项确认被下载的文件。识别同一 Finder 窗口内「右键文件 → 重命名菜单项 → 同行编辑 → 提交」的连续区间。菜单 role、已支持的本地化 label、编辑框归属和回车提交都要一致。完整保存原区间和 locator，下载是独立的前置步骤。
2. **绑定与确认。** `path` 来自实际下载目录中的受信测试路径。`oldName` 取本次下载项与 Finder 选择共同证明的名称，包括系统分配的 `pkg (1).pkg`。重名靠下载项与文件身份关联，无法关联时保留原始计划。`newName` 来自经确认的重命名输入或运行时参数。将该动作标为 `same_end_state`，列出实际旧、新路径。对上面的四步示例，显示「将跳过 4 个界面步骤」及对应的右键、菜单选择、编辑和提交。用户确认后才采用。若用例验证原重命名界面，保留原始步骤。
3. **执行。** 校验源项仍是该目录中的已验证下载文件，目标名合法且目标未被占用。使用能够绑定该文件且保证不覆盖的直接文件重命名，或经验证满足相同约束的 Finder AX 重命名。拒绝越出指定目录、跟随不可信链接、使用管理员凭据或在源身份不明时继续。
4. **验证与回退。** 验证新路径存在且身份延续、旧路径消失。未执行且原始 steps 仍能唯一作用于同一个下载文件时，允许回退并记录原因。目标冲突、可能已经改名或事后校验失败时停止在该 intent，报告原始区间以及已知状态。自动测试分别用同名副本和占用目标验证有效重命名与零误改。

## 5. 断言、报告与错误码

- 元素/文本断言和 `wait` 从该步窗口的 AX 树读取，secure 或无法安全读取时禁止比较。窗口级 v2 `check.target` 使用 `{ kind: "window" }`，窗口选择完全来自 scope。仅 `exists` 可用 App scope 查询该 App 的普通窗口是否存在。窗口 scope 下 `exists: false` 需要完整、可信清单和不含歧义的身份，已验证消失的绑定窗口可以判为不存在。核对失败或清单不完整时阻塞。标题断言在已绑定窗口上比较实际标题，录制标题只是后续显示标签。
- 截图断言先核对窗口身份与 region，再在内存中裁剪和比较。基线必须是显式提供的测试区域，默认报告只保留比较结论和差异统计。证据需单独开启，只允许可验证为安全的裁剪区域。当前使用临时全帧 PNG 的驱动路径不能用于 v2，缺少内存捕获能力时返回 `ASSERTION_CAPTURE_FAILED`。截图断言只支持普通窗口。
- 按时间顺序写 report。第一个失败的断言为 `failed`，缺少准备条件、隐私拒绝和焦点冲突为 `blocked`，其后步骤标为 `skipped`。入口预检的失败在桌面操作前报告，同时给出涉及的步骤 ID。报告只保留安全的作用域标签、阶段、错误码与比较结果。文本断言的原文、实际内容及未过滤的驱动错误均不随报告输出。
- 采用 intent 时报告实际执行的类别、跳过的界面步骤和副作用核验。走原始计划时记录原始步骤的结果。候选拒绝或回退可附原因，但不能把候选类别计为已采用，也不能把已执行的原始界面步骤记为跳过。

| 码 | 终止点与含义 |
| --- | --- |
| `APP_NOT_FOUND` / `APP_PATH_INVALID` / `APP_AMBIGUOUS` | App 未安装或仅激活时未运行、指定路径无效或 bundle 不符、安装副本或运行实例无法唯一验证。未固定 Dock 单独不产生 App 错误 |
| `LAUNCH_TIMEOUT` / `WINDOW_NOT_FOUND` / `AMBIGUOUS_TARGET` / `WINDOW_CHANGED` | 启动超时、到期仍无目标窗口、同名窗口无法唯一绑定、原窗口身份失效或发生替换 |
| `FOCUS_INTERRUPTED` / `FOCUS_TIMEOUT` / `UNSAFE_TARGET` | 意外切换或操作者介入、预期 owner/窗口未在预算内成为前台、无法保证投递目标 |
| `SURFACE_UNSUPPORTED` / `SYSTEM_ITEM_NOT_FOUND` | surface 无已验证适配器，或已验证的 surface 上找不到指定项。已安装但不在 Dock 的 App 在原始 Dock 路径用后者 |
| `CAPTURE_SCOPE_UNVERIFIED` / `STALE_CAPTURE` / `CROSS_SCOPE_GESTURE` | 捕获归属证据冲突或丢失、快照过期或不可用、手势跨过窗口边界。生成缺口 |
| `SECURE_INPUT` / `PRIVACY_REDACTED` / `INPUT_REQUIRED` | 未计划的 secure 事件或对 secure 控件的自动操作、敏感或未经确认的元数据被遮蔽、缺少运行时测试输入 |
| `MANUAL_CHECKPOINT_REQUIRED` / `MANUAL_CHECKPOINT_CANCELLED` / `MANUAL_CHECKPOINT_TIMEOUT` | 缺少交接能力、操作者取消或拒绝、或到期仍未获得确认且验证恢复条件 |
| `CLIPBOARD_CHANGED` / `CLIPBOARD_SOURCE_UNVERIFIED` | 粘贴所依赖的剪贴板版本已改变，或无法确认有效复制来源 |
| `INTENT_EQUIVALENCE_REJECTED` | 待执行 intent 的类别与适配器、原始区间或可观察效果不符。预检在桌面调用前终止 |
| `SEMANTIC_PRECONDITION_FAILED` / `SEMANTIC_RESULT_UNVERIFIED` | intent 参数或副作用前提不满足，或执行结果无法验证。报告附回退资格与原始区间 |
| `CAPTURE_GAP` / `UNSUPPORTED_FLOW_VERSION` | Flow 有待处理的缺口，或当前入口不支持该版本。均在桌面调用前停止 |
| `ELECTRON_ACCESSIBILITY_REQUIRED` / `ELECTRON_ACCESSIBILITY_UNVERIFIED` | Electron/VS Code 目标的编辑器未开启无障碍：全局录制在进入该 App 前停止并保留 partial（退出码 1），单窗口录制在 helper 启动前拒绝（退出码 2）；只有占位提示才判未开启，Welcome/Settings 等无证据窗口只警告并继续 |
| `WAIT_TIMEOUT` / `ASSERTION_FALSE` / `ASSERTION_CAPTURE_FAILED` | 等待条件超时、可信的观测结果不匹配、截图目标或安全捕获路径不可用 |

## 6. 隐私与运行边界

- `--global` 每次显式开启。首次显示采集范围、数据保存位置、排除应用和敏感输入规则，并在用户确认前保持 tap 停用。HUD 的暂停/继续和停止按钮与 Esc（停止）、⌃⌥P（暂停/继续）两个 Carbon 全局热键是仅有的控制方式；产品只注册这两个组合，不注册其他热键、不做键盘监听。持续显示录制状态，暂停立即切断事件管线并清空待合并内容；暂停/恢复切换当场发出 `boundary`（不压到恢复后的首个事件），暂停时仍未松开的按下/拖拽在暂停当场记一条 `CAPTURE_GAP`（`pause_gesture`，恢复时不重复，恢复后迟到的松开作为未匹配松开丢弃），暂停期间的点击/滚动/悬停在恢复时记一条 `CAPTURE_GAP`（`pause_input`，即使暂停时已发作 `pause_gesture` 也单独记，两条缺口各对应一类输入）；恢复时同步重新读取系统对话框（仅一次读取：用于判定并发出，净可见性变化时才补 `system_dialog`，暂停期间开→关净不变不补检查点）、清除过期的目标前台标志并刷新焦点。回放只注册 Esc。全局录制默认上限 10 分钟，可显式延长到 60 分钟。下载等无输入时段计入总上限，空闲时不提前关闭会话。会话结束即卸载观察器，文件仅当前用户可访问，默认留在本地。
- 在读取 AX value、创建快照或写入剪贴板之前检查系统 secure input、敏感控件、权限面板及排除规则。键盘事件根本不进入 helper，因此不存在可被读取的按键内容。敏感或身份不明时写人工检查点或无内容缺口。回放也拒绝对 secure 控件自动输入或截图，且交接过程无内容日志或临时文件。
- 全局录制把文本输入建模为定位器和参数名：点击可编辑控件只记录一个 `paste` 占位，内容由操作者在工作台或 `--inputs` 提供。录制本身不读取键盘、剪贴板或 AX value，因此不会产生 `<flow>.values.json`。旧 flow 的 `type` 值 sidecar 仍可读取和回放；`--no-input-values` 只影响旧路径。密码与令牌继续走 `SECURE_INPUT` 与人工检查点，不产生 `type` 或 `paste` 步骤。
- 只有明确批准的测试范围可保存原始窗口标题或 AX label，默认优先用结构/稳定标识。隐私数据包含动态标题、通知和菜单项。无法安全产生可重定位信息时记 `PRIVACY_REDACTED`。过滤在调试日志、缓存文件、错误报告、归档与截图写盘之前生效。未经批准的 App 留下缺口，用户可在录制前指定测试范围。
- 支持边界为同一交互 macOS 登录会话里的普通可访问 App。系统授权只承诺在可验证的检查点让操作者接手。锁屏、跨用户/Fast User Switching、远程桌面内层、IME 候选框逐帧、Mission Control/Space 动画、跨 App 拖放、不可访问控件及未知第三方 surface 均超出承诺。

## 7. 实施里程碑与验收

| 阶段 | 可交付行为 | 验收与主要风险 |
| --- | --- | --- |
| P1 · HAOC-107 | 无参数录制倒计时后自动选择窗口，输出 v1 flow | 假清单验证唯一焦点、显式参数和默认输出，缺 App/窗口时给明确错误。切换时 v1 继续遵守原作用域。主要风险是倒计时结束时的焦点竞态 |
| P2 · 全局与 v2 | 录制并重放两个 App、至少三个窗口的顺序输入及断言，支持经验证的键盘切 App 与普通窗口切换。工作台、dry-run、报告可面对同一 v2 flow | 离线测试验证焦点证据、隐私边界和不误投递。批准后用同一会话验证实际切换、文本和剪贴板。主要风险是激活/点击时序、驱动投递边界和含敏感标题的 AX 元数据。任何一项无法验证时，该路径保留缺口或阻塞 |
| P2 · 长等待与授权交接 | 同一 v2 调度器支持只读条件和人工检查点，用安装、登录、卸载回归贯通 | 自动段在操作者完成授权并验证恢复条件后继续。超时、未知授权弹框与错误进程均无后续输入。主要风险是系统授权进程不可见与安装结果误判 |
| P3 · 系统 surface 与 intent | Dock、App 菜单和 Spotlight 通过已验证适配器启动或选定目标，按 OS/驱动版本声明支持。以 `rename_file` 验证 HAOC-99 共享编译与回退 | Dock 换边或重排后仍操作同一 bundle ID。菜单归属和唯一路径可验证。Spotlight 以实际应用结果验证。重命名同名下载时只改目标副本。主要风险是系统组件、菜单本地化与文件身份变化 |

### 离线测试计划

1. **归属顺序。** 输入带时间戳的 A1 → B1 → B2 → A1 事件、晚到通知和同 PID 清单更新。断言 scope、步骤顺序、文本分段和快照 owner。重复 focused 项、遮挡、跨窗口拖拽与队列溢出各落指定缺口。模拟 first-mouse 不可证实，断言没有多出的控件点击。
2. **契约与兼容。** 用 v1 fixture 比较载入、回放目标、报告结果和既有 SHA-256。v2 重排对象键 hash 相同，修改 scope、顺序或 intent 后不同。检查缺 scope、错误 scope、未知 input、跨 App 复用 windowKey、重复 ID 和旧入口行为。包含缺口的 flow 调用过的桌面副作用命令应为零。
3. **窗口与焦点。** 假驱动记录 launch、focus、snapshot、dispatch 调用序列，并检验最终 App/窗口的可见状态。覆盖同名窗口、路径错误、应用缺失、进程重启、标题变更后仍绑定原窗口、同名替换被拒绝。注入启动超时、人工切走和可能已投递的错误，断言停在原步骤、后续未发输入，且不重复投递。
4. **输入与安全。** 验证多作用域使用同一运行时文本参数时仍命中各自控件，Unicode 文本完整，默认 TIS 调用数为零。验证跨 App 复制后只粘贴当前可信数据，模拟外部剪贴板更新后无 `Cmd+V`。检查 secure、Token、私聊标题样本从 flow、报告、快照、标准输出和临时产物中均不可检索。
5. **断言与工作台。** 在两个 App 放入同名控件和同名窗口，验证正负存在断言、文本与窗口 region 始终绑定正确 scope。断言失败后没有下一个 App 的动作。工作台筛选/折叠保留全局序号，过期哈希不能关联报告。截图能力不足时确认没有临时全帧 PNG。
6. **系统语义与准入。** 假 Dock 改变位置与顺序，断言仍选中相同 bundle ID。`same_ui` 打开 pkg 后核对同一包的 Installer 窗口，随后仍经过相同的 GUI 观测和授权。`same_end_state` 重命名前必须展示将跳过的步骤，拒绝后执行原步骤，确认后仅修改目标副本。断言 intent 前后 `steps` 深比较相等，来源区间连续，报告所记类别与实际执行一致。伪标为 `same_ui` 的无界面安装或卸载必须在投递前被拒绝。可能已有副作用时不得再次投递原区间。
7. **安装周期与交接。** 假清单依次出现浏览器下载完成、Installer sheet、secure 边界、安装完成、App 首次出现、卸载器和 App 消失。分别验证等待推进、超时、未知条件和地址正确绑定。向测试夹具混入假密码，断言 raw event、flow、report、日志和截图产物均无该值，确认后只执行原检查点之后的步骤。拒绝或超时后比较每个 App 的投递轨迹，后续为空。

### 实机验收计划

仅在后续实现任务取得本 issue 明确同意和时间窗后执行。验证前列明 Accessibility 和可选截图路径的 Screen Recording 权限提示，按待授予类别报告预计弹框数及占用时间。同一轮只编译并签名一次。操作者手动授权，验证结束即停止所有本轮进程。**不需要 Input Monitoring。**

- P2 用两个测试 App 和三个预置窗口，录制切换、可编辑控件点击生成的 `paste` 占位及负断言。在工作台填写 Unicode 文本后回放，核对各窗口内容与顺序，再人工切走一次，确认未把输入送往新的前台。
- P3 在完成录制后移动 Dock 或重排图标，核对 bundle ID；切换菜单 owner/系统语言时验证匹配或精确阻塞。验证 Spotlight 应用结果和系统授权弹窗拒绝，记录 OS、驱动版本和第一个失败步骤。

### 用户回归用例：下载、安装、登录、验证、卸载

在独立测试会话使用已批准的可卸载测试包。录制或工作台定义每个作用域与等待条件，URL、文件名、安装路径、地址和业务断言均来自该用例数据。再更换 URL 与窗口标题重跑同一套通用动作，验证调度器可以执行不同步骤序列。

| 顺序 | 录制与回放 | 可观察的通过条件 |
| --- | --- | --- |
| 1. 浏览器下载 pkg | 浏览器窗口里的地址栏 `type(input)`、导航、下载和下载完成 `wait` | 下载项完成，预期 pkg 在指定下载目录可唯一定位 |
| 2. 打开 pkg | Finder 或浏览器下载列表双击文件。P3 对照验证 `same_ui` 的 `open_file`，另加测经确认的 `same_end_state` 重命名 | 原始与替换计划打开同一个 pkg 的 Installer UI。重命名仅改所选副本，工作台和报告可展开核对跳过的步骤 |
| 3. 继续并安装 | Installer 主窗口或已验证 sheet 中的点击。遇管理员授权插入人工检查点 | 用户亲自在授权界面完成，敏感区间从捕获和回放输入中隔离。后续安装状态可安全读取 |
| 4. 等待完成 | 等安装完成界面或可点击的完成按钮，再核对预期 App 已安装。若用例关闭 Installer，另等进程退出 | 等待期间只有观察。安装完成与进程退出通过各自条件确认，超时保留已经到达的作用域与步骤 |
| 5. 启动并登录 | 启动已确认的 bundle，等待进程和主页，向指定字段输入测试地址。登录密码沿用人工检查点 | App 窗口和地址字段正确，登录后的主页可见 |
| 6. 验证功能 | 被测 App 窗口内通用输入、等待与断言 | 断言能证明用例中声明的界面或数据变化，首个失败可定位到窗口与步骤 |
| 7. 删除并卸载 | 保留 Finder 对确切测试 App 的移到废纸篓操作和卸载器 GUI。为独立进程或 sheet 按实际归属建 scope。再次请求密码时复用人工检查点 | 确认卸载器 UI 完成、预期 App 移除且活跃进程退出。报告按发生位置列出授权检查点，卸载路径仍覆盖确认和清理流程 |
