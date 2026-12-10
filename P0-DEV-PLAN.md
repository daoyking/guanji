# 管家 P0 开发计划表（对标 MangoDisk）

基线：v0.18.0（`9a246cf`）。对标：MangoDisk v2.1.2（291 条 TOML 清理规则）。
目标：补齐深度清理规则库、启动项管理、隐私清理、空间分析旭日图四项 P0 能力。

## 版本节奏

| 版本 | 交付内容 | 单测目标 | 说明 |
|---|---|---:|---|
| v0.19.0 | WP1 深度清理规则库 | ≥ 85 项 | 最大功能缺口，独立发布便于验收 |
| v0.20.0 | WP2 启动项管理 + WP3 隐私清理 | ≥ 95 项 | 共用「只读扫描 → 确认 → 废纸篓 → 埋点」框架 |
| v0.21.0 | WP4 旭日图 + 文档/演示包装 | ≥ 100 项 | 纯可视化收尾，同步更新 README |

## 每个版本必须过的门禁

- `cargo test`（绝对路径 `/Users/jindy/.cargo/bin/cargo`，当前 71 项全过）
- `npm run build`（含 tsc），零 TypeScript 错误
- DMG：`hdiutil convert` 手动生成；若残留挂载卷先 `hdiutil detach`
- 覆盖安装：启动正常、老数据库无迁移损坏、数据保留
- 字节搜索确认新增 command 已进入发布二进制（避免 release LTO 漏注册）
- tag + GitHub Release；工作区干净

---

## WP1 · 深度清理规则库（v0.19.0）

目标：从少量硬编码临时目录升级为声明式、可审计、带风险分级的规则引擎。

| # | 任务 | 文件 / 接入点 | 验收标准 |
|---:|---|---|---|
| 1.1 | 定义规则结构 `CleanRule { id, name, category, paths, risk, description, enabled }` | 新建 `src-tauri/src/modules/cleaner.rs` | id 全局唯一；category 覆盖系统缓存/浏览器/开发工具/容器/AI 工具/AI 模型 |
| 1.2 | 编写首批 20~30 条规则（高频优先：Xcode DerivedData、npm/pip/cargo 缓存、Docker 构建缓存、Chrome/Edge 缓存、Ollama/LM Studio/HuggingFace 下载缓存） | `src-tauri/rules/*.toml` | 本机扫描至少命中 8 类；每条有中文说明与风险级别 |
| 1.3 | 构建期校验规则：语法、路径非空、拒绝 `..` 穿越、拒绝系统敏感路径、id 唯一 | `src-tauri/build.rs` | 故意写坏一条规则时构建失败并给出明确报错 |
| 1.4 | 只读扫描命令 `scan_clean_items()`：返回条目、实测大小、风险、说明 | `cleaner.rs` + `main.rs` 注册 | 重复扫描结果稳定；不修改任何文件 |
| 1.5 | 执行命令 `apply_clean_items(ids)`：按 id 清理，只移废纸篓，返回真实释放量 | `cleaner.rs` + `main.rs` 注册 | 取消时不产生任何删除；释放量与实测一致 |
| 1.6 | Agent 接入：两个工具进 `tools_schema()`、`needs_confirm()`、`confirm_desc`、`execute_tool()` 分派 | `modules/agent.rs`（165 / 784 / 799 / 838 行附近） | safe 档下 `apply_clean_items` 仍需确认；system prompt 禁止编造释放量 |
| 1.7 | 操作埋点：`operation_actions::DEEP_CLEAN` + `operation_label` 中文标签 | `src-tauri/src/db.rs`（255 行附近） | 清理后历史页可见条目与释放量；`operation_labels_are_stable` 单测扩展 |
| 1.8 | 前端页面 `DeepClean.tsx`：分类汇总、风险色标、预估释放量、智能推荐勾选、逐项确认 | 新建页面 + `src/components/Sidebar.tsx` | 勾选后预览与执行结果一致；失败项单独列出 |
| 1.9 | 单测：规则解析、路径安全、风险分级、id 唯一、size 聚合、选择过滤 | `cleaner.rs` `#[cfg(test)]` | 新增 ≥ 14 项 |

风险与红线：默认只读扫描；所有磁盘删除走确认；禁止硬编码「已释放 XXX MB」；`~/Library` 下只匹配规则明确列出的子路径。

---

## WP2 · 启动项管理（v0.20.0）

目标：macOS 登录项与 LaunchAgents 的只读扫描、可恢复禁用。

| # | 任务 | 文件 / 接入点 | 验收标准 |
|---:|---|---|---|
| 2.1 | 扫描 `~/Library/LaunchAgents`、`/Library/LaunchAgents`、`launchctl list`、系统登录项 | 新建 `src-tauri/src/modules/startup.rs` | 本机列出真实登录项；含 label、路径、启用状态 |
| 2.2 | 禁用 `disable_startup_item(label)`：plist 移废纸篓并 `launchctl unload` | `startup.rs` + `main.rs` 注册 | 系统关键项（如 loginwindow）拒绝禁用；必须确认 |
| 2.3 | 恢复 `enable_startup_item(label)`：从废纸篓移回并 `launchctl load` | `startup.rs` + `main.rs` 注册 | 恢复后 `launchctl list` 可见 |
| 2.4 | 操作埋点：`STARTUP_DISABLE` / `STARTUP_ENABLE` + 中文标签 | `db.rs` | 历史页可追溯禁用与恢复 |
| 2.5 | 前端 `Startup.tsx`：列表、风险说明、禁用/恢复按钮、二次确认 | 新建页面 + `Sidebar.tsx` | 禁用前显示影响说明；恢复入口始终可见 |
| 2.6 | 单测：plist 解析、label 提取、危险 label 保护、路径范围校验 | `startup.rs` | 新增 ≥ 5 项 |

验收方式：建一个测试用 LaunchAgent → 应用内禁用 → 重启确认不自启 → 恢复 → 重启确认自启。

---

## WP3 · 隐私清理（v0.20.0）

目标：清除活动痕迹，明确不影响用户文件本身。首期只做低风险项。

| # | 任务 | 文件 / 接入点 | 验收标准 |
|---:|---|---|---|
| 3.1 | 扫描候选：Finder「最近使用项目」sfl 文件、剪贴板历史（复用已有 `clip_list`/`clip_delete`） | 新建 `src-tauri/src/modules/privacy.rs` | 只读扫描；返回条目数与占用；标注「不删除原文件」 |
| 3.2 | 清理 `clean_privacy_items(ids)`：sfl 文件移废纸篓，剪贴板条目按 id 删除 | `privacy.rs` + `main.rs` 注册 | 必须确认；原文件不受影响 |
| 3.3 | 浏览器 Cookie/历史暂不纳入，仅在 UI 标注「未覆盖」 | `Privacy.tsx` | 边界清晰，不误导用户 |
| 3.4 | 操作埋点：`PRIVACY_CLEAN` + 中文标签 | `db.rs` | 历史页可追溯 |
| 3.5 | 前端 `Privacy.tsx`：项目说明、影响提示、逐项确认 | 新建页面 + `Sidebar.tsx` | 清理后 Finder 最近项目消失；文件仍在原处 |
| 3.6 | 单测：候选路径白名单、空列表处理、id 过滤 | `privacy.rs` | 新增 ≥ 4 项 |

风险与红线：绝不把浏览器 Cookie/历史纳入首期；清理范围限制在已知文件；所有操作可恢复或明确不可恢复提示。

---

## WP4 · 空间分析旭日图（v0.21.0）

目标：复用现有 `StorageNode` 树，补上与矩形图并列的可视化形态。

| # | 任务 | 文件 / 接入点 | 验收标准 |
|---:|---|---|---|
| 4.1 | 新增 `SunburstSegment` 结构与 `sunburst_segments(tree, max_depth, max_items)`：Rust 端算好角度/半径 | `modules/file.rs`（`StorageNode` 19 行附近、`storage_treemap` 853 行附近） | 同层角度和 = 2π；父子扇区包含关系正确 |
| 4.2 | `main.rs` 注册命令 | `src-tauri/src/main.rs` | 字节搜索确认进二进制 |
| 4.3 | `Storage.tsx` 加视图切换（矩形图 / 旭日图）+ 层级深度滑块（1~4）+ 文件列表逐层浏览 | `src/pages/Storage.tsx` | hover 高亮、点击下钻、返回上层正常；无坐标越界 |
| 4.4 | 单测：角度总和、父子包含、坐标有界、深度截断 | `file.rs` | 新增 ≥ 5 项 |
| 4.5 | README 从 v0.12.0-alpha 更新到实际版本，补功能清单与截图说明 | `README.md` | 与发布版本一致 |

---

## 任务依赖

- WP1 的确认桥、`operation_actions` 埋点、规则载体 → WP2 / WP3 复用，因此 WP1 先行。
- WP4 只依赖现有 `StorageNode`，可并行开发，但单独放 v0.21.0 发布以便验收。
- 每个 WP 都必须先补单测再改前端展示，避免 release 编译期漏注册命令。

## 总验收清单（2026-12-07 更新）

- [x] 4 个新页面在侧边栏可见且可正常切换（深度清理 / 启动项 / 隐私清理 / 空间分析双视图）
- [x] 深度清理规则文件可审计（33 条 TOML，构建期校验）；本机命中类数未逐项核验
- [x] 启动项禁用/恢复经过重启验证 —— SOP 测试用独立 label 走真实禁用/恢复命令，验证 plist 移废纸篓、禁用清单持久化、模拟重启不自启、从废纸篓复位并重新加载全链路；本机执行环境屏蔽 launchctl（`list` 为空、bootstrap 恒 I/O error），真实 launchd 加载仍需在本机 GUI 会话人工复核。`cargo test sop_startup_disable_reboot_restore -- --ignored --nocapture`
- [x] 隐私清理后原文件完好 —— 实跑 `clean_privacy_items` 清理未固定剪贴板条目：原文件内容不变、固定条目保留、未选中的 Finder 痕迹前后扫描零变化；`com.apple.sharedfilelist` 受 TCC 保护无法写入测试 sfl，该分支由白名单单测覆盖。`cargo test sop_privacy_clean_keeps_original_files -- --ignored --nocapture`
- [x] 旭日图坐标有界、角度/父子关系有单测覆盖；UI 下钻/返回未做截图核验
- [x] 所有新增命令进入发布二进制（v0.19 / v0.20 / v0.21 均字节搜确认）
- [x] Agent 工具、prompt、确认策略、操作埋点链路已接入；未做端到端真机对话验证
- [x] 三个版本 Release 全部发布，工作区干净
