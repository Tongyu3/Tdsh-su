# Tdsh—su（Tdsh 免 proot 秒启动测试版）

> **重要定位说明**：本仓库是 [**Tdsh（DSH-Mobile-Android-NO-ROOT）**](https://github.com/Tongyu3/DSH-Mobile-Android-NO-ROOT) 的**独立测试版（`su` 极速分支）**，专门用于测试 **零 Ubuntu / 免 proot 架构的秒级冷启动**。  
> 稳定版主线请前往主仓库：[Tongyu3/DSH-Mobile-Android-NO-ROOT](https://github.com/Tongyu3/DSH-Mobile-Android-NO-ROOT)。

---

## 为什么做免 proot 架构？

传统免 Root 方案通过 `Ubuntu 24.04 rootfs + proot` 运行 DeepSeek Harness（DSH），每次系统调用都要经过 `ptrace` 拦截翻译，冷启动通常需要 13~15 秒，且在高版本 Android（如 Android 16）上更容易出现发热、`SIGBUS` 或 `ENOSYS` 异常。

**`Tdsh—su`** 直接在 APK 内置精简的 **Android 补丁版 arm64 glibc 2.44**（`su-glibc-arm64.tgz`，约 11.3 MB），经 `ld-linux-aarch64.so.1` **原生原速直跑官方 Node 24 与 DSH 0.4.0-rc.1**，彻底去除 Ubuntu rootfs 与 `proot` 拦截层：

- **首次解压精简 glibc 运行时**：~0.4 秒
- **纯 Java 并发安装 DSH 内核**（绕过 npm SIGBUS）：~14 秒
- **彻底冷启动到 `dsh web` 就绪**：**~3 秒秒开**（较原 proot 方案提速 4~5 倍）
- **完全隔离、可与主版 `Tdsh` 同机并存**：不会覆盖安装、不共用目录与端口

---

## 与主版 `Tdsh` 的隔离对照

| 项目 | 主版 `Tdsh` | 极速测试版 `Tdsh—su`（本仓库） |
|---|---|---|
| 应用名 | `Tdsh` | `Tdsh—su` |
| 包名（`applicationId`） | `com.dshmobile.probe` | `com.dshmobile.su` |
| 底层架构 | Ubuntu 24.04 rootfs + `proot` | **零 Ubuntu · 免 `proot` · 补丁版 glibc 直跑** |
| DSH Web 默认端口 | `3080` | `3088` |
| 手机控制桥端口 | `3099` | `3199` |
| 共享辅助目录 | `/sdcard/.dsh-phone` | `/sdcard/.dsh-su` |
| SAF 私有目录 Provider | `com.dshmobile.probe.documents` | `com.dshmobile.su.documents` |
| 开屏动画 | 保留 | 去除（直达界面） |

---

## 核心特性（`v0.1.3-su-r5.6`）

- **零 Ubuntu / 免 proot 极速直跑引擎 & DSH `0.4.0-rc.1`**：支持极速 / 自研加载器（实验）/ 兼容三模式安全切换，`SuRuntime` + `su-preload.cjs` 全模式裸机兼容与纯 Java 668 包零 SIGBUS 安装。
- **透明桌宠与极简原子岛**：新增大肥鱼透明桌宠（呼吸/眨眼/摆尾/庆祝动效、自定义图片与气泡状态记忆）与 36dp 极简原子岛（实时计时与动效、支持切回经典胶囊）。
- **切网自动回收僵尸连接（#1）**：监听 Android 默认网络切换推进网络代次，自动清理失效空闲连接与卡死流，回环地址豁免。
- **双栈 DNS 兼容与实时系统 DNS（#2）**：实时同步 Android DNS，支持 `auto / ipv4 / native` 模式与宿主 `/net/resolve` 兜底（兼容私有 DNS / VPN / DNS64）。
- **私有目录免 Root 直读（#5）**：内置 SAF `DocumentsProvider`，在 MT 管理器或系统「文件」侧边栏直接浏览、备份与编辑「Tdsh—su 数据与会话」。
- **长按悬浮球 & 原子岛语音指令**：支持真硬件 `AudioRecord` 收音、离线 `sherpa-onnx` 中文识别、点按打字与后台静默投递，并实时展示 DSH 思考流。
- **内置全套 9 个插件**：含跨网端到端加密双向遥控、双栏文件互传与历史对话同步插件 [**`dsh-anywhere`**](https://github.com/Tongyu3/dsh-anywhere)（支持原生 Camera2 扫码绑定）。

---

## 下载与体验

前往本仓库 [**Releases**](https://github.com/Tongyu3/Tdsh-su/releases/latest) 下载最新的 `Tdsh-su-0.1.3-su-r5.6.apk` 直接安装即可（arm64-v8a，Android 7.0+，可与正式版 `Tdsh` 共存）。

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
# 构建免 proot 测试版 Debug APK
./gradlew :app:assembleSuDebug

# 构建免 proot 测试版 Release APK（需配置 keystore.properties）
./gradlew :app:assembleSuRelease
```

APK 输出位置：`app/build/outputs/apk/su/`。

更多底层架构细节、真机实测踩坑记录与调试命令，请参阅 [`docs/开发交接-Tdsh-su.md`](docs/开发交接-Tdsh-su.md)。

---

## 致谢与许可证

- 本仓库自有代码采用 [**MIT License**](LICENSE) 开源。
- 切网连接回收、双栈 DNS 兼容与 SAF `DocumentsProvider` 思路借鉴自 [**DSH-APP/DSHA**](https://github.com/DSH-APP/DSHA)（MIT）。
- 第三方二进制与依赖库（`termux-glibc`、`sherpa-onnx`、`zxing-core`、`Shizuku`、`proot` 等）的完整声明与许可证全文见 [`THIRD-PARTY.md`](THIRD-PARTY.md) 与 [`LICENSES/`](LICENSES/)。
