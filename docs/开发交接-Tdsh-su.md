# Tdsh—su 开发交接文档

> 编写时间：2026-12-01  
> 工作区：`D:\apt phone`（Android 工程根目录：`D:\apt phone\构建以及杂物\DshMobile`）  
> 产物目录：`D:\apt phone\Tdsh—su\`  
> 当前版本：**`0.1.1-su`**（`versionCode: 2`）  
> 适用对象：用于新开独立分会话继续开发 `Tdsh—su`，新会话通读本文即可零上下文损耗直接接手。

---

## 1. 项目定位与隔离红线（必读）

`Tdsh—su` 是基于 `DshMobile` 代码库通过 Gradle `productFlavors`（`flavorDimensions "edition"`）独立出来的**极速测试分支**，核心目标：
- **与主版 `Tdsh` 同机并存、完全隔离**（不覆盖安装、不共用私有目录、不共用端口、不共用 Provider、不共用共享存储辅助目录）；
- **零 Ubuntu / 零 `proot` / 零 `ptrace` 开销**，做到冷启动 ~3 秒秒开；
- 集成借鉴自 `DSH-APP/DSHA`（MIT）的三项关键特性：**#1 切网自动回收僵尸连接**、**#2 双栈 DNS 兼容 + Android 实时 DNS**、**#5 `DocumentsProvider` 免 Root 直读私有目录**；
- 集成**长按悬浮球 & 原子岛进入收音 → 实时流式上屏与意图分析 → 自动/一键命令 DSH**；
- 独立版本号与更新公告，并去除开屏动画。

### 双 Flavor 隔离对照表

| 维度 | 主版 `tdsh`（**严禁破坏**） | 独立测试版 `su`（`Tdsh—su`） |
|---|---|---|
| 应用名（`app_name`） | `Tdsh` | `Tdsh—su` |
| 包名（`applicationId`） | `com.dshmobile.probe` | `com.dshmobile.su` |
| `namespace` | `com.dshmobile.probe` | `com.dshmobile.probe`（共享 Java 包名） |
| `versionName` / `versionCode` | `0.4.10.4` / `111` | `0.1.1-su` / `2` |
| `BuildConfig.IS_SU_EDITION` | `false` | `true` |
| DSH Web 默认端口 | `3080` | `3088` |
| 手机控制桥端口（`PhoneBridge.PORT`） | `3099` | `3199` |
| 共享辅助目录（`Env.SHARED_DIR`） | `/sdcard/.dsh-phone` | `/sdcard/.dsh-su` |
| 广播 Action（悬浮球开关） | `com.dshmobile.probe.BALL_TOGGLE` | `com.dshmobile.su.BALL_TOGGLE` |
| SAF `DocumentsProvider` Authority | `com.dshmobile.probe.documents` | `com.dshmobile.su.documents` |
| `FileProvider` / `ShizukuProvider` | `com.dshmobile.probe.*` | `com.dshmobile.su.*` |
| 运行时 | Ubuntu 24.04 rootfs + `proot` | 内置 Android 补丁版 glibc 2.44 直跑（零 proot） |
| 开屏动画（`TdshSplashView`） | 保留 | **已去除**（`splash = null`） |
| 更新日志列表（`Changelog.java`） | `ALL` | `SU_ALL`（独立序列） |

### 不可触碰的工程硬约束
1. **`targetSdk` 必须停留在 `28`**（Android 10+ W^X 豁免，否则无法执行私有目录二进制）；`minSdk` 为 `24`（新增 API 调用务必做好版本判断，保证 `lintSuRelease` `NewApi=0`）。
2. **严禁修改 `tdsh` flavor 的 `applicationId`、`versionCode`、`versionName` 与默认行为**；每次改动后必须同时跑 `:app:compileTdshReleaseJavaWithJavac` 确认主版无回归。
3. **不开启 R8/混淆**（`minifyEnabled false`，避免 `@JavascriptInterface` 被反射破坏）。
4. **`tools/patch.js` 是前端补丁唯一真源**，`DshMobile/app/src/main/assets/dsh-mobile.js` 由 Gradle 任务 `syncMobilePatch` 在 `preBuild` 时自动复制同步，切勿手改后者。

---

## 2. 当前版本状态与真机实测结果

- **已验证机型**：`vivo V2408A`（Android 16 / API 36 / Linux 6.6.127 / `arm64-v8a`）
- **当前正式包**：`D:\apt phone\Tdsh—su\Tdsh-su-0.1.1-su.apk`（v1+v2+v3 发布签名，版本号保持 `0.1.1-su` / `versionCode: 2`）
- **`0.1.1-su` 增量改动**：
  - 修复测试版随包插件未自动安装与内置插件市场无法安装插件（仅 `Env.IS_SU` 生效，主版 `tdsh` 零改动）：① `Env.installPhonePlugin` 在 `IS_SU` 且 `profiles/web/package.json` 不存在时按官方结构预置初始 `package.json`，确保全部 9 个随包插件（含 `dsh-mobile-ui@1.0.8` 与 `dsh-anywhere@1.2.3`）在首次拉起 DSH 前即完成解包与注册，并将全部随包插件纳入 `IS_SU` 安全名单、在 `DshService` 补齐就绪后一次性兜底重装；② `PhoneBridge.marketAdd/Remove` 在 `IS_SU` 下彻底摆脱 proot，改走 `SuRuntime.buildDirectDshPluginProcess` 零 proot 直跑 `dsh plugin --profile web add/remove`（同步确保纯 JS `pnpm@9.15.9` 就绪、补齐随包 `file:./*.tgz`、配置 `XDG_*`/`npm_config_store_dir`/`npm_config_registry` 并在 404/网络失败时自动回退备用源），同步在 `su-preload.cjs` 修复 `process.execPath === LD_SO` 子进程重写，并完成 `Services.java`、`ContainerRepair.java`、`TerminalActivity.java` 的零 proot 适配。
  - 新增跨网双向远程遥控、类 MT 管理器双栏文件互传与专门历史对话互传插件 `dsh-anywhere@1.2.3`（仅打包于 `Tdsh—su`，主版 `tdsh` 零改动）：独立源码在 `构建以及杂物/plugin/dsh-anywhere/`，`su` 专属资产 `app/src/su/assets/dsh-anywhere-1.2.3.tgz` + `app/src/su/AndroidManifest.xml` + `app/src/su/java/com/dshmobile/probe/QrScanActivity.java`（`suImplementation libs/zxing-core-3.5.3.jar`）。统一收敛到**右侧边栏「dsh anywhere」**（位于「手机文件」下方，清理主界面顶栏按钮）以及「设置 → 远程遥控 / 跨设备文件 / 对话互传」，全屏界面采用极简线条图标风格并自动隐藏悬浮小鲸鱼按钮：① 双栏文件互传默认收起根目录切换栏，支持多选文件与整个文件夹递归流式 E2EE 互传与 SHA-256 校验；② 专门的历史对话互传（`lib/sessions.js`）按工作区分组双向同步，自动过滤已归档会话与子代理（`origin=subagent` / `parentSession`）目录，手机端自动落盘至 `/sdcard/.dsh-su/synced-chats/<工作区名>`、电脑端落盘至 `~/.dsh/synced-chats/<工作区名>`，按 DSH 精确 `scanZstdFrames` 规范无损重写多帧 `session.v4.jsonl.zstd` Frame 0 的 `cwd` 并调用进程内 `workspaceRegistry.create` + `attachSession` 实时挂载到侧边栏且工作区名称完全一致。PC 端插件安装包已同步输出到 `Tdsh—su/dsh-anywhere-1.2.3.tgz`。
  - 修复欢迎页居中输入框点 `+` 仍弹出软键盘（`Env.IS_SU` 隔离）：`MainActivity.injectSuVoiceAndThinkingHooks()` 注入 `__dshSuImeFixV1`，不再依赖底部 240px 坐标判断，而是通过与 `[contenteditable="true"]` 共享祖先容器精准识别 `+`/附件/权限/模型按钮，弹出菜单期间持续锁定 `inputmode="none"` + 原生 `suppressSoftKeyboard()`，点击输入文本区时立即解锁。
  - 修复附件上传 100% 失败（文件与图片）：`su-preload.cjs` 为裸机系统祖先目录（`/data/user/0`、`/data/user`、`/data`、`/` 等）只读 `fs.promises.open/sync` 增加窄范围放行，解决 `@deepseek-ai/dsh-attachment-local` `ensureDurableHome()` 逐级 fsync 触发 `EACCES`；同时将 `fs.link` 的 SELinux `EACCES` 兜底由 `symlink` 改为 `copyFile(..., COPYFILE_EXCL)`，修复 `publishStagedObject` 在 `unlink(tmp)` 后软链失效导致 `chmod(0o400)` 报 `ENOENT` 的第二层致命隐患，并保留 `EEXIST` 去重语义。
  - 修复插件安装与零 proot 命令行工具链：`SuRuntime.ensureSuPnpm()` 纯 Java 后台自动下载解压纯 JS 版 `pnpm@9.15.9` 到 `rootfs/opt/pnpm-9`，`SuRuntime.writeWrappers()` 补齐 `bin/pnpm`、`bin/pnpx`、`bin/npm`、`bin/npx`、`bin/env` 包装脚本，`su-preload.cjs` 新增 `/usr/bin/env` 与 `#!/usr/bin/env node|bash|sh` shebang 重写；`SuRuntime.populateSuEnv()` 补齐 `DSH_PERMISSION_MODE=danger-full-access` 与 `LANG=C`（去掉 `LC_ALL=C.UTF-8` 消除每条命令的 `setlocale` stderr 告警）；`Env` 在 `IS_SU` 下为 `AGENTS.md` 追加零 proot 真实路径说明，`DshService` 周期检测会话数变化并刷新 `surface.json`。
  - 麦克风真实收音与旧接口全链路适配：`CamMic` 多源/多采样率自动回退 + 16kHz 重采样 + 峰值/分贝静音检测 + `op=start|stop|status`；`PhoneBridge` 动态录音超时（最高 75s）与 `/thinking` 推送端点、token 镜像至 `<rootfs>/run/dsh-phone/token`；`SuRuntime` 补齐 `bin/phone` 包装；`phone-cli.js` 新增 `mic/mictest/cam`；`su-preload.cjs` 将 `3099→3199` 扩展到 `globalThis.fetch`、`net.Socket.connect` 与 `child_process.exec/execSync`；主界面与悬浮球 WebView 均补齐麦克风桥与权限放行，同步内置 `dsh-mobile-ui@1.0.4`（含键盘/发送按钮与 `__dshVoiceCommand` 适配）。
  - 同步正式版紧凑底部语音/文本双用气泡：`VoicePermActivity` 以独立任务栈（`taskAffinity=""` + `singleInstance` + `noHistory="true"`、无转场动画与背景变暗）承载 `VoiceCommandOverlay` 底部紧凑胶囊（`maxW = 308dp`），在保留真硬件 `AudioRecord` 3 柱声波与离线 `SherpaAsr` 识别的同时支持点按打字与后台静默投递（不跳回主界面，`MainActivity.onResume` 自动补发暂存指令）。
  - 同步正式版小巧灵动岛样式并保持 DSH 思考流：`su-preload.cjs` Module 4 通过 `Response.body.tee()` 无侵入旁路采集 Anthropic/DeepSeek Messages SSE 与 OpenAI Chat Completions SSE 思考流/工具调用/回复流并推送至 `PhoneBridge /thinking`；`HudOverlayService` 同步缩小为灵动岛尺寸（宽 `min(268dp, 72% 屏宽)`、默认滚动高 `76dp`、底部 32×3dp 极细拖拽条、紧凑「打开」按钮），`Env.IS_SU` 下展示精简 3 行待命说明与毫秒级 DSH 思考过程，文案品牌名统一使用 `BuildConfig.APP_BRAND`；`BallSettingsActivity` 同步「🎙 长按语音指令」设置卡与试音入口。
- **实测数据（彻底 `am force-stop` 后冷启动，含 8 个自带插件全量加载）**：
  - 首次解压精简 glibc 运行时：**383 ms**（热态校验 ~3–25 ms）
  - 纯 Java 并发安装 DSH `0.2.2-rc.5`（674 个包）：**14 秒**
  - 冷启动自检：**89 ms** → 拉起 DSH 进程：**52 ms** → `dsh web`（`127.0.0.1:3088`）就绪：**2.95 秒** → WebView 首屏完全可交互：**3.68 秒**（对比原 proot 方案 13–15 秒提速 4–5 倍）
  - 钩子体检：**11 / 11 全部正常**
  - DNS 解析：Node `dns.promises.lookup('api.deepseek.com')` 与宿主 `PhoneBridge /net/resolve` 均真机实测通过
  - 切网代次：`<rootfs>/run/dsh-network/epoch` 与 `<rootfs>/etc/resolv.conf` 均正常落盘并随网络状态更新
  - `DocumentsProvider`：`com.dshmobile.su.documents` 已注册并暴露「Tdsh—su 数据与会话」「Tdsh—su 运行环境」

---

## 3. 核心架构与文件清单

### A. 新增文件

| 文件路径 | 职责说明 |
|---|---|
| `DshMobile/app/src/su/assets/su-glibc-arm64.tgz` | `su` flavor 专属内置运行时（11.3 MB 压缩）：含 **Termux Android 补丁版 glibc 2.44**（`ld-linux-aarch64.so.1`、`libc.so.6` 等 12 个库）、`gcc-libs-glibc`（`libstdc++.so.6`、`libgcc_s.so.1`、`libatomic.so.1`）、`zlib-glibc`、`libtinfo.so.6`、`libexec/bash.real`（bash 5.2）及 145 份 Mozilla CA 证书 |
| `DshMobile/app/src/su/res/values/strings.xml` | `Tdsh—su` 独立应用名、无障碍说明与通知监听标签 |
| `DshMobile/app/src/tdsh/res/values/strings.xml` | 主版 `Tdsh` 字符串资源（从 `main` 拆出，确保双 flavor 隔离） |
| `DshMobile/app/src/main/assets/su-preload.cjs` | Node 统一预加载脚本（`NODE_OPTIONS=--require=<rootfs>/etc/su-preload.cjs`），内含 3 大模块：① 裸 Android 兼容层（`os.userInfo`、`fs.link` EACCES 兜底、`child_process` 路径与 glibc ELF 重写、容器路径 `/run/dsh-phone/token` & `/sdcard/.dsh-phone` & `/app-data` 及桥端口 `3099→3199` 透明路由）；② 双栈 DNS 兼容（`auto`/`ipv4`/`native` + c-ares + 宿主 `/net/resolve` 兜底）；③ 切网僵尸连接回收（undici `diagnostics_channel` + 2s 代次轮询 + 回环豁免 + 20s 卡死流宽限回收） |
| `DshMobile/app/src/main/java/com/dshmobile/probe/SuRuntime.java` | 零 proot 直跑运行时管理器：`ensureRuntime`（解压 `.tgz`、同步 `su-preload.cjs`、生成 `bin/sh`/`bin/bash`/`bin/node`/`bin/dsh` 包装脚本）、`buildDirectDshProcess`、`buildDirectShellProcess`、`buildDirectNodeProcess`、`populateSuEnv` |
| `DshMobile/app/src/main/java/com/dshmobile/probe/NetworkEpochMonitor.java` | Android 默认网络监听（`ConnectivityManager.NetworkCallback`，API 24+）：切网/验证恢复/解除阻断时推进 `<rootfs>/run/dsh-network/epoch`（纯断网不推进），实时同步系统 DNS 到 `<rootfs>/etc/resolv.conf`，并持久化 DNS 模式与回收开关偏好 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/TdshDocumentsProvider.java` | SAF `DocumentsProvider`（`com.dshmobile.su.documents`）：免 Root 暴露 `rootfs/root` 与 `rootfs`，支持浏览/读写/新建/重命名/删除，含 `getCanonicalPath()` 目录穿越防护 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/VoiceCommandOverlay.java` | 底部紧凑语音/文本双用胶囊气泡（`maxW = 308dp`、无背景变暗）：硬件 `AudioRecord` 真收音 + 3 柱动态声波 + 离线 `SherpaAsr` 中文识别 + 点按打字直发，后台静默发送不跳回主界面 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/VoicePermActivity.java` | 独立任务栈（`taskAffinity=""` + `singleInstance` + `noHistory="true"`）透明前景宿主，负责 `RECORD_AUDIO` 权限请求与承载 `VoiceCommandOverlay` 绕过后台静默限制 |
| `DshMobile/app/src/su/java/com/dshmobile/probe/QrScanActivity.java` | `su` 专属 Camera2 + ZXing Core 实时二维码扫描页（含手电筒与相册选图识别），仅合入 `su` flavor |
| `DshMobile/app/src/su/AndroidManifest.xml` | `su` 专属清单，声明 `CAMERA` 权限与 `QrScanActivity`，主版 `tdsh` 零改动 |
| `DshMobile/app/src/su/assets/dsh-anywhere-1.2.2.tgz` | `su` 专属内置插件包（同时同步输出至 `Tdsh—su/dsh-anywhere-1.2.2.tgz` 供电脑 DSH 安装） |
| `构建以及杂物/plugin/dsh-anywhere/` | `dsh-anywhere` 跨网双向远程遥控插件源码（含 `relay-server/node-relay.mjs` 与 `cloudflare-worker.js`） |

### B. 关键修改文件

| 文件路径 | 改动要点 |
|---|---|
| `DshMobile/app/build.gradle` | 开启 `buildFeatures.buildConfig = true`，新增 `edition` 维度（`tdsh` / `su` flavor 及各自 `BuildConfig` 常量） |
| `DshMobile/app/src/main/AndroidManifest.xml` | 新增 `VIBRATE` 权限、`<queries>` 声明 `RecognitionService`（Android 11+ 可见性）、注册 `VoicePermActivity` 与 `TdshDocumentsProvider`（`${applicationId}.documents`），`BodyNotifListener` 改用 `@string/notif_listener_label` |
| `DshMobile/app/src/main/java/com/dshmobile/probe/Env.java` | 新增 `IS_SU`、`SHARED_DIR`，`DSH_PORT` 改为 `BuildConfig.DEFAULT_DSH_PORT`；`isInstalled`、`execInContainer`、`killStaleDsh` 接入 `SuRuntime` 分支 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/DshService.java` | `ACTION_BALL_TOGGLE` 改为 `BuildConfig.APPLICATION_ID + ".BALL_TOGGLE"`；`onCreate` 启动 `NetworkEpochMonitor.start(this)`；`supervise` 在 `Env.IS_SU` 下跳过 `proot` 与 `pnpm` 后台补齐，改走 `SuRuntime.buildDirectDshProcess` |
| `DshMobile/app/src/main/java/com/dshmobile/probe/MainActivity.java` | ① `runSuProvision`（零 Ubuntu / 零 proot 4 步初始化链）；② `Env.IS_SU` 下跳过 `TdshSplashView` 开屏动画；③ 新增 `dispatchVoiceCommand` / `tryFlushPendingVoiceCmd` 接收语音浮窗指令并投递给 WebView；④ 首次欢迎/更新弹窗标题带上 `BuildConfig.APP_BRAND` |
| `DshMobile/app/src/main/java/com/dshmobile/probe/KernelUpgrade.java` | `probeKernel` 在 `Env.IS_SU` 下改走 `SuRuntime` 直接执行 `dsh --version`（不再找 `/opt/...`） |
| `DshMobile/app/src/main/java/com/dshmobile/probe/PhoneBridge.java` | `PORT` 改为 `BuildConfig.DEFAULT_BRIDGE_PORT`（`3199`）；新增 `/net/resolve?host=...&family=...&token=...` 宿主 Android DNS 解析端点 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/BallWindow.java` | `ball` 手势监听器新增 `onLongPress` → `VoiceCommandOverlay.startFromTrigger(app, "悬浮球")` |
| `DshMobile/app/src/main/java/com/dshmobile/probe/HudOverlayService.java` | 紧凑胶囊与展开头部均支持长按唤起 `VoiceCommandOverlay`；同步正式版小巧灵动岛展开比例（`268dp` 宽 / `76dp` 滚动高 / 底部极细拖拽条），`Env.IS_SU` 下实时展示 DSH SSE 思考流与精简 3 行待命说明，品牌名改用 `BuildConfig.APP_BRAND` |
| `DshMobile/app/src/main/java/com/dshmobile/probe/BallSettingsActivity.java` | 同步正式版「🎙 长按语音指令」设置卡与试音入口，`Env.IS_SU` 下展示底部双用气泡与后台静默投递说明 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/PhonePermActivity.java` | `Env.IS_SU` 下置顶新增「⚡ Tdsh—su 极速版实验室」折叠卡片（试音入口、DNS 模式循环切换、切网回收开关与代次展示、MT 管理器直读提示） |
| `DshMobile/app/src/main/java/com/dshmobile/probe/Changelog.java` | 新增 `SU_ALL`（`0.1.0-su` / `0.1.1-su`），`all()`/`current()`/`since()` 在 `Env.IS_SU` 下走独立序列 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/InitLog.java` | 品牌标题改为 `BuildConfig.APP_BRAND`，标签在 `Env.IS_SU` 下显示「零 proot · glibc 直跑」 |
| `DshMobile/app/src/main/java/com/dshmobile/probe/IconSwitcher.java` | `activity-alias` 类名前缀改为 `IconSwitcher.class.getPackage().getName()`（`com.dshmobile.probe`），修复 `applicationId != namespace` 切图标崩 |
| `DshMobile/app/src/main/assets/phone-cli.js` | 读取 `process.env.DSH_PHONE_PORT` 与 `process.env.DSH_PHONE_TOKEN_FILE` |
| `tools/patch.js` | 新增 `window.__dshVoiceCommand(text, autoSend)`，并在 `imeFocusGuard` 中放行 `W.__dshAllowVoiceFocusUntil` 窗口期 |
| 其他共享路径参数化 | `A11yGuard`、`CamMic`、`ContainerRepair`、`HistoryArchive`、`Perf`、`Screenshot`、`SessionBackup`、`Surface`、`TtsLocal` 中的 `/sdcard/.dsh-phone` 全部替换为 `Env.SHARED_DIR` |

---

## 4. 已踩过的 5 个真机大坑（新会话务必避开）

1. **`aapt2` 会静默解压并剥离 `.gz` 资产后缀**  
   如果把运行时包命名为 `su-glibc-arm64.tar.gz`，Android `aapt2` 会把它解压成 `assets/su-glibc-arm64.tar` 导致运行时 `FileNotFoundException`。**必须使用 `.tgz` 后缀（`su-glibc-arm64.tgz`）**，避免被 `aapt2` 动刀。
2. **原版 Ubuntu glibc 2.39 在 Android App 内会触发 `SIGSYS (exit=159)`**  
   注意：`adb shell run-as` 继承了 `shell` 进程的无 seccomp 环境，所以原版 glibc 在 `run-as` 下能跑通，但一进真正 App 进程（`untrusted_app_27`）就会被 Android seccomp 杀掉（`159 = 128 + 31`）。  
   **解法**：必须保留 `termux-glibc` 的 Android 补丁版 glibc（含 `disable-clone3`、`fakesyscall`、`android_passwd_group`）+ `GLIBC_TUNABLES=glibc.pthread.rseq=0` + `UV_USE_IO_URING=0`。
3. **静态链接未打补丁 glibc 的二进制（如 Ubuntu `busybox-static`）同样会被 `SIGSYS` 杀掉**  
   不要再把 Ubuntu `busybox-static` 当作 shell 执行器。`SuRuntime.buildDirectShellProcess` 目前使用补丁版 glibc `bash.real` 执行脚本，普通 POSIX 命令走 Android 原生 Bionic `/system/bin/sh` + Toybox（零 seccomp 风险）。
4. **`applicationId` 与 `namespace` 不一致时的 `ComponentName` 坑**  
   `Tdsh—su` 的 `applicationId = com.dshmobile.su`，但 `namespace = com.dshmobile.probe`，manifest 中 `.IconWhite` 这类相对类名仍归属 `com.dshmobile.probe.IconWhite`。任何涉及 `ComponentName(context, className)` 的代码，类名前缀都必须用 `com.dshmobile.probe`，包名用 `context.getPackageName()`。
5. **`patch.js` 的 `imeFocusGuard` 会拦掉程序化 `focus()`**  
   向 DSH Lexical 编辑器注入语音文本时，必须先设置 `W.__dshAllowVoiceFocusUntil = Date.now() + 2000` 再调用 `target.focus()`，否则 `imeFocusGuard` 会把输入框立刻 `blur()`，导致 `document.execCommand('insertText')` 失效。
6. **零 proot 下 `dsh-attachment-local` 附件落盘的双重陷阱**  
   ① `ensureDurableHome()` 会把目录 fsync 边界一直走到 `/`（裸机 Android 对 `/data/user/0` 等系统祖先目录仅 `--x` 无 `r`，`open(dir, O_RDONLY)` 必报 `EACCES`）；② `publishStagedObject()` 紧接着执行 `link(tmp, target) → unlink(tmp) → chmod(target, 0o400)`，因此 `su-preload.cjs` 对 `fs.link` 的 SELinux `EACCES` 兜底**严禁使用 `symlink`**（`unlink(tmp)` 后软链立即悬空，`chmod` 报 `ENOENT`），必须使用 `copyFile(..., COPYFILE_EXCL)` 保留 `EEXIST` 去重语义。
7. **零 proot 下禁止安装原生 ELF 版 `pnpm 12` 与设 `LC_ALL=C.UTF-8`**  
   `pnpm 12` 原生二进制写死 `/lib/ld-linux-aarch64.so.1` 且所有 `#!/usr/bin/env node` 在无 `/usr/bin/env` 时不可执行，必须用纯 JS `pnpm@9.15.9` + `rootfs/bin/*` 包装脚本；精简 glibc 不含 `locale-archive`，须用 `LANG=C`（去掉 `LC_ALL`）避免每次命令污染 stderr。

---

## 5. 构建、测试与真机调试速查

### 构建命令（PowerShell 5，注意用 `;` 不要用 `&&`）
```powershell
# 1. 仅编译 Tdsh—su Release APK 并更新到独立文件夹（离线构建）
Set-Location 'D:\apt phone\构建以及杂物\DshMobile'
.\gradlew.bat :app:assembleSuRelease --offline
Copy-Item -Force 'app\build\outputs\apk\su\release\app-su-release.apk' 'D:\apt phone\Tdsh—su\Tdsh-su-0.1.1-su.apk'

# 2. 双 Flavor 回归验证（同时跑 su Lint 和主版 tdsh 编译）
.\gradlew.bat :app:lintSuRelease :app:compileTdshReleaseJavaWithJavac --offline

# 3. 调试版（与 Release 同签名，可直接覆盖安装并启用 adb run-as）
.\gradlew.bat :app:assembleSuDebug --offline
& 'D:\apt phone\构建以及杂物\.android-sdk\platform-tools\adb.exe' install -r 'app\build\outputs\apk\su\debug\app-su-debug.apk'
```

### 真机 ADB 快捷诊断（`adb` 路径：`D:\apt phone\构建以及杂物\.android-sdk\platform-tools\adb.exe`）
```powershell
$adb = 'D:\apt phone\构建以及杂物\.android-sdk\platform-tools\adb.exe'
# 查看实时状态投影（Release / Debug 均可读）
& $adb shell cat /sdcard/.dsh-su/surface.md
# 冷启动测速（强杀 + 拉起）
& $adb shell "am force-stop com.dshmobile.su; am start -n com.dshmobile.su/com.dshmobile.probe.MainActivity"
# Debug 包下查看完整报告 / 网络代次 / DNS
& $adb shell run-as com.dshmobile.su tail -n 80 files/probe/report.txt
& $adb shell run-as com.dshmobile.su cat files/probe/rootfs/run/dsh-network/epoch
& $adb shell run-as com.dshmobile.su cat files/probe/rootfs/etc/resolv.conf
```

> **Windows 沙箱提示**：在 Agent 环境中，`gradlew.bat`、`adb.exe`、`curl.exe` 访问外网/USB/`.gradle` 时会受沙箱限制（外网代理为 `http://127.0.0.1:7890`），按需走放行模式；`node --check` 与纯工作区文件读写都在沙箱内直跑。

---

## 6. 待办事项与建议下一步（Backlog）

按性价比排序，建议新分会话优先推进：

1. **【P0 · APK 瘦身 ~7–8 MB】精简 `su-glibc-arm64.tgz` 中的 `libstdc++.so.6.0.34`**
   - 现状：`termux-glibc` 的 `libstdc++.so.6.0.34` 未做 `strip`，单文件 22.4 MB（占 `.tgz` 11.3 MB 中的约 7.5 MB），导致 APK 从 22.8 MB 涨到了 30.1 MB。
   - 方案：用 `llvm-strip` / `aarch64-linux-gnu-strip` 去掉调试符号，或实测替换为 Ubuntu 24.04 已 strip 的 `libstdc++.so.6.0.33`（2.5 MB，同样是 GCC 14 ABI），APK 可直接回落至 ~23 MB！
   - 打包脚本参考原构建脚本逻辑，重新生成 `DshMobile/app/src/su/assets/su-glibc-arm64.tgz` 并把 `SuRuntime.MARKER_VERSION` 升为 `su-glibc-v3-android`。
2. **【P0 · 语音指令真机闭环打磨】**
   - 在真机实测长按悬浮球 & 原子岛收音，确认：
     - 国产 ROM（vivo OriginOS）默认 `SpeechRecognizer` 是否可用、长按触发灵敏度与防误触；
     - 语音指令直投 `window.__dshVoiceCommand` 在 DSH `0.2.2-rc.5` 页面里发送按钮选择器是否每次稳定命中；
     - 可考虑接入本包已自带的 `sherpa-onnx` 作为**离线中文 ASR 兜底**（彻底摆脱对系统语音识别服务的依赖）。
3. **【P1 · 切网回收（#1）真机实测】**
   - 真机长回复流式中切换 Wi-Fi ↔ 5G，观察 `<rootfs>/run/dsh-network/epoch` 推进与日志 `[tdsh-net] default network changed; closed ...` 输出，验证不再等满 300s 流超时。
4. **【P1 · 终端与插件市场无 proot 完善】**
   - 检查 `PluginMarketActivity` / `ServicesActivity` / `ContainerRepair` 中是否还有直接拼 `proot` 或 `/opt/...` 的路径，补齐 `Env.IS_SU` 分支（确保在 `Tdsh—su` 里装第三方插件与一键修复也完全免 proot）。
   - 修复 `bash.real` 启动时的无害提示 `warning: setlocale: LC_ALL: cannot change locale (C.UTF-8)`（将 `SuRuntime.populateSuEnv` 中的 `LANG`/`LC_ALL` 改为 `C` 或随包附带极简 `C.UTF-8` locale）。
5. **【P2 · 发版规范】**
   - 每次给 `Tdsh—su` 发新测试版时，只需递增 `build.gradle` 中 `su` flavor 的 `versionCode`（`2, 3, ...`）与 `versionName`（`0.1.1-su, ...`），并在 `Changelog.java` 的 `SU_ALL` 顶部追加一条即可，完全不影响主版 `Tdsh`。

---

## 7. 给新分会话的开场提示词（可直接复制）

> 请先阅读 `D:\apt phone\Tdsh—su\开发交接-Tdsh-su.md`，完整掌握 `Tdsh—su`（`com.dshmobile.su`，独立极速测试版）的架构隔离、真机已踩坑记录与构建方式。请严格保持主版 `tdsh` flavor 不受影响。接下来我想在 `Tdsh—su` 上继续做：【在这里写你的下一个需求】。
