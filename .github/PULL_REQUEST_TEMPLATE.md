## 改了什么

<!-- 一句话说明改动范围；CI 自动覆盖的项不用手填，下面只勾 CI 跑不了的真机项。 -->

## CI 已覆盖（自动）

- [ ] `CI / build`（tsc + schema 漂移检查）
- [ ] `CI / test-node`（`client/test/*.test.mjs` 全量 + `driver-client.test.mjs` 驱动协议测试）
- [ ] `CI / test-swift`（label / layout / clock / focus / pause / pointer 6 个离线 Swift 脚本）

失败时先看 job 的 Step Summary（`CI 失败摘要（功能 → 用例）`），按「功能域 → 用例 → 文件:行」定位。
`cancelledByParent` / `Promise resolution is still pending` 属测试基建 flake（非功能失败）：先 rerun 一次并在 PR 评论记录原因；`testCodeFailure` / `subtestsFailed` 是真实功能回归，需修代码或断言。

## 真机手动验收（改了对应路径才勾）

- [ ] 改了 `client/native/**`（recorder / driver / recording-*.swift）：本机 `npm run build:recorder` + 5 个 `npm run test:<name>` 通过，并真机 `record --global` 冒烟（点击/输入/暂停/停止）
- [ ] 改了录制/回放 UI、HUD：本机看 HUD 暂停/停止/标签位置与点击穿透
- [ ] 改了权限/授权/checkpoint：本机在 Installer / 授权窗口走一遍自动 checkpoint（HAOC-76）
- [ ] 改了 App 外壳（`client/desktop/**`）：`npm run app:check` + `npm run app:package` 打开 App
- [ ] 改了多屏/坐标 hover：双屏验证坐标与窗口边界（HAOC-87）
- [ ] 改了打包/签名：按 `docs/packaging.md` 走一遍自签名流程
- [ ] 改了真实 AX/CGEvent/IME 交互：本机 `run --dry-run` → `--headed` 对 TextEdit/Finder 跑一次，准中文输入源下验证 ASCII 输入

## 未验证 / 已知风险

<!-- 哪些没跑、为什么；CI flake 的 rerun 记录写这里。 -->
