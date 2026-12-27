# Tdsh—su（Tdsh 免 proot 秒启动极速版）

<p>
  <a href="https://github.com/Tongyu3/Tdsh-su/releases">
    <img src="https://img.shields.io/badge/Tdsh—su-v0.1.3--su--r5.6-e2c28b?style=flat-square" alt="Tdsh-su Version" />
  </a>
  <img src="https://img.shields.io/badge/DSH%20Kernel-0.4.0--rc.1-82cba5?style=flat-square" alt="DSH Kernel" />
  <img src="https://img.shields.io/badge/Node.js-v24.22.3-4f8cff?style=flat-square" alt="Node.js" />
  <img src="https://img.shields.io/badge/Android-7.0%2B%20(arm64--v8a)-2b3137?style=flat-square" alt="Android 7.0+" />
  <img src="https://img.shields.io/badge/License-MIT-6e7681?style=flat-square" alt="MIT License" />
</p>

> **定位说明**：本仓库是 [**Tdsh（Tdsh-DSH-Mobile-Android-NO-ROOT）**](https://github.com/Tongyu3/Tdsh-DSH-Mobile-Android-NO-ROOT) 的**独立极速测试版（`su` 分支）**，主打 **零 Ubuntu / 免 proot 架构的秒级冷启动**，并完整同步最新 `r5.6` 全部界面与交互特性。  
> 稳定版主线请前往主仓库：[Tongyu3/Tdsh-DSH-Mobile-Android-NO-ROOT](https://github.com/Tongyu3/Tdsh-DSH-Mobile-Android-NO-ROOT)。

---

## 为什么做免 proot 架构？

传统免 Root 方案通过 `Ubuntu rootfs + proot` 运行 DeepSeek Harness（DSH），系统调用经 `ptrace` 拦截翻译，冷启动通常需要 10~15 秒，且在高版本 Android（如 Android 16）上更容易出现发热、`SIGBUS` 或 `ENOSYS` 异常。

**`Tdsh—su`** 直接在 APK 内置精简的 **Android 补丁版 arm64 glibc 2.44**（`su-glibc-arm64.tgz`），经 `ld-linux-aarch64.so.1` **原生原速直跑官方 Node 24 与 DSH `0.4.0-rc.1`**，彻底去除 Ubuntu rootfs 与 `proot` 拦截层：

- **首次解压精简 glibc 运行时**：~0.4 秒
- **纯 Java 并发安装 DSH `0.4.0-rc.1` 内核**（668 包锁表，绕过 npm `SIGBUS`）：~14 秒
- **彻底冷启动到 `dsh web` 就绪**：**~2~3 秒秒开**（较原 proot 方案提速 4 倍以上）
- **完全隔离、可与主版 `Tdsh` 同机并存**：不会覆盖安装、不共用目录与端口

---

## 与主版 `Tdsh` 的隔离对照

| 项目 | 主版 `Tdsh` | 极速测试版 `Tdsh—su`（本仓库） |
|---|---|---|
| 应用名 | `Tdsh` | `Tdsh—su` |
| 包名（`applicationId`） | `com.dshmobile.probe` | `com.dshmobile.su` |
| 默认底层架构 | Ubuntu rootfs + `proot`（支持切极速模式） | **零 Ubuntu · 免 `proot` · 补丁版 glibc 直跑** |
| DSH Web 默认端口 | `3080` | `3088` |
| 手机控制桥端口 | `3099` | `3199` |
| 共享辅助目录 | `/sdcard/.dsh-phone` | `/sdcard/.dsh-su` |
| SAF 私有目录 Provider | `com.dshmobile.probe.documents` | `com.dshmobile.su.documents` |
| 宇宙双模式 & 自定义 HTML 开屏 | 支持 | **同步支持** |
| 随包跨网互联插件 `dsh-anywhere` | 可选插件市场安装 | **随包内置 + 原生 Camera2 扫码** |

---

## 核心特性（`v0.1.3-su-r5.6`）

- **零 Ubuntu / 免 proot 极速直跑引擎 & DSH `0.4.0-rc.1`**：纯 Java 668 包零 SIGBUS 并发安装（3,053 条依赖边 0 冲突），`SuRuntime` + `su-preload.cjs` 全模式裸机兼容（`os.userInfo` / `os.cpus` / `fs.link` SELinux 兜底 / `child_process` 与纯 JS `pnpm@9.15.9` / 共享日志自动脱敏）。
- **「大肥鱼」透明桌宠（动效 + 气泡记忆）**：无底框透明桌宠支持自由拖动、导入自定义图片与按状态自动换装；内置呼吸、眨眼、摆尾、拖动反馈与完成任务欢呼动效（省电或关闭动画自动停帧）；默认显示任务气泡，轻点桌宠隐藏/恢复、轻点气泡收起，任务变化与重启后均记住选择。
- **极简原子岛（硬件加速动效 + 精准状态同步）**：36dp 深黑灰紧凑胶囊，展示圆形头像、短状态、进行中等宽计时与完成薄荷绿小勾，配合硬件加速轮廓收放与后端 SSE 流权威状态同步（消除空闲误报并联动审批通知）；展开查看任务详情与来源，随时可切回经典胶囊。
- **全新宇宙极简原生 UI & `dsh-mobile-ui@1.0.16`**：精简容器运行模式、外观与浮窗内页，120Hz 动态 `OrbitView` 品牌头、宇宙双模式与自定义 HTML 开屏（支持对话内让智能体编写）、设置页插件搜索与滚动位置保留、35+ 款自适应桌面图标。
- **多模型与中转站扩展**：「模型与中转站」支持 DeepSeek、OpenAI、Gemini 官方 API 配置，以及 ChatGPT 套餐登录实验入口与独立 Antigravity 工具入口。
- **网络、系统通知与免 Root 能力**：切网自动回收僵尸连接、双栈 DNS + 宿主 `/net/resolve` 兜底与「公共 DNS 优先」、页面侧 Service Worker 系统提醒（`dsh-notify-me`）、SAF `DocumentsProvider` 免 Root 直读私有目录、长按静默语音气泡（SenseVoice 离线识别）与四引擎本地离线 TTS（`sherpa-onnx`）。
- **内置全套 9 个插件**：含跨网端到端加密（AES-256-GCM）双向遥控、双栏文件互传与同名工作区历史对话同步插件 [**`dsh-anywhere`**](https://github.com/Tongyu3/dsh-anywhere)（内置原生 Camera2 扫码绑定）。

---

## 下载与体验

前往本仓库 [**Releases**](https://github.com/Tongyu3/Tdsh-su/releases/latest) 下载最新的 `Tdsh-su-0.1.3-su-r5.6.apk` 直接安装即可（arm64-v8a，Android 7.0+，同签名直接覆盖升级不丢数据，可与正式版 `Tdsh` 共存）。

- 如需与电脑端桌面版 DSH 互联，电脑端可安装最新版 [**`dsh-anywhere`**](https://github.com/Tongyu3/dsh-anywhere/releases/latest) 或执行：
  ```bash
  dsh plugin add github:Tongyu3/dsh-anywhere
  ```

---

## 从源码构建

> ⚠️ **关键硬约束**：`app/build.gradle` 中 `targetSdk` **必须停留在 `28`**（用于 Android 10+ W^X 豁免以执行私有目录二进制）；`minifyEnabled` 保持 `false`。

1. 配置 Android SDK 路径（在仓库根目录创建 `local.properties`，写入 `sdk.dir=...`）。
2. 如需 Release 签名，可在根目录创建 `keystore.properties`（含 `storeFile` / `storePassword` / `keyAlias` / `keyPassword`）；未提供时可直接构建 Debug 包：

```bash
# 构建免 proot 极速版 Debug APK
./gradlew :app:assembleSuDebug

# 构建免 proot 极速版 Release APK（需配置 keystore.properties）
./gradlew :app:assembleSuRelease
```

APK 输出位置：`app/build/outputs/apk/su/`。

更多底层架构细节与调试说明，请参阅 [`CHANGELOG.md`](CHANGELOG.md) 与 [`docs/开发交接-Tdsh-su.md`](docs/开发交接-Tdsh-su.md)。

---

## 贡献者 / Contributors

- [**Tongyu3**](https://github.com/Tongyu3) — 项目发起与维护
- [**agui1771**](https://github.com/agui1771) — 核心贡献者 / 协作开发

## 致谢与许可证

- 本仓库自有代码采用 [**MIT License**](LICENSE) 开源（具体许可范围见 `LICENSE` 文件说明）。
- 切网连接回收、双栈 DNS 兼容与 SAF `DocumentsProvider` 思路借鉴自 [**DSH-APP/DSHA**](https://github.com/DSH-APP/DSHA)（MIT）。
- 第三方二进制与依赖库（`termux-glibc`、`sherpa-onnx`、`zxing-core`、`Shizuku`、`proot` 等）的完整声明与许可证全文见 [`THIRD-PARTY.md`](THIRD-PARTY.md) 与 [`LICENSES/`](LICENSES/)。
