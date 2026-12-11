# 第三方组件声明 / Third-Party Notices

本 APK 里打包了下列第三方二进制与库。**它们的许可证不属于本项目的 MIT 许可范围**，
各自归其作者所有。

发布本 APK 时请一并附带本文件与 `LICENSES/` 目录下的许可证全文。

---

## 1. proot —— ⚠️ GPLv2（强 copyleft，必须合规）

| 项目 | 内容 |
|---|---|
| 用途 | 容器核心。用 ptrace 做路径翻译 + uid 伪装，让 Linux rootfs 能在无 root 的安卓上跑 |
| 版本 | proot 5.1.107.95（Termux 构建，含 `--link2symlink`） |
| 许可证 | **GNU General Public License v2** |
| 许可证全文 | [`LICENSES/GPL-2.0.txt`](LICENSES/GPL-2.0.txt) |
| 上游源码 | https://github.com/proot-me/proot |
| 本二进制来源 | Termux 软件源 `proot` 包（aarch64） |
| 修改 | **未修改**，原样分发 |

GPLv2 对"分发二进制"的要求是：**附许可证全文**（已附）+ **提供对应源码**（上表已给出
上游地址与确切版本）。若你重新构建了 proot，则必须同时提供你自己的源码。

> **为什么本项目的代码可以是 MIT？**
> 本 App 与 proot 是**两个独立程序**：App 通过 `ProcessBuilder` 以**子进程**方式
> exec proot，二者之间没有任何链接（不共享地址空间、不调用彼此的函数）。
> 这在 GPL 的语境下属于 **mere aggregation（单纯聚合）**，不会让 App 自身被 copyleft 传染。
> 但**分发**这个 APK 的人（也就是你）仍需为 proot 履行 GPLv2 义务。
> 这是技术性理解，不构成法律意见。

---

## 2. libtalloc

| 项目 | 内容 |
|---|---|
| 用途 | proot 的运行时依赖（内存池） |
| 许可证 | **LGPL-3.0-or-later** |
| 许可证全文 | [`LICENSES/LGPL-3.0.txt`](LICENSES/LGPL-3.0.txt) |
| 上游源码 | https://git.samba.org/?p=talloc.git |

---

## 3. libandroid-shmem

| 项目 | 内容 |
|---|---|
| 用途 | proot 在 Android 上的共享内存依赖 |
| 许可证 | **MIT** |
| 版权 | Copyright (c) 2016-2022 Termux |
| 上游源码 | https://github.com/termux/libandroid-shmem |

MIT 许可证全文见 [`LICENSES/MIT-libandroid-shmem.txt`](LICENSES/MIT-libandroid-shmem.txt)。

---

## 4. Apache Commons Compress

| 项目 | 内容 |
|---|---|
| 用途 | 解压 Ubuntu base 的 `.tar.gz`（Android 没有内置 tar 能力） |
| 版本 | 1.26.2 |
| 许可证 | **Apache License 2.0** |
| 许可证全文 | [`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt) |
| 上游 | https://commons.apache.org/proper/commons-compress/ |
| NOTICE | 本项目未对该库做任何修改；未包含其 NOTICE 文件中要求的额外归属条目 |

---

## 5. Shizuku API

| 项目 | 内容 |
|---|---|
| 用途 | 让**没有电脑**的用户也能完成一次 `pm grant` 授权：Shizuku 以 shell 身份替本 App 执行命令 |
| 版本 | `dev.rikka.shizuku:api:13.1.5` + `dev.rikka.shizuku:provider:13.1.5`（Maven Central） |
| 许可证 | **Apache License 2.0** |
| 许可证全文 | [`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt) |
| 版权 | Copyright Rikka 及 Shizuku 贡献者 |
| 上游 | https://github.com/RikkaApps/Shizuku |
| 修改 | **未修改**，以 Maven 依赖原样编译进 APK |

> 注意区分两件事：
> 1. **上表这两个库是编译进本 APK 的**（Apache-2.0，随包附带许可证全文即可）；
> 2. **Shizuku 应用本身不在本 APK 里**。它由用户自行安装（我们的「分享包」里
>    另外附带了一份官方 APK，同样附带许可证与来源说明，见 `分享/shizuku/`）。
>
> 本 App 只通过 Shizuku 执行一条 `pm grant` 命令，不依赖它的任何其它能力。

---

## 6. 受信任虚拟屏守护（群友「如月雨露」制作）

| 项目 | 内容 |
|---|---|
| 用途 | 后台把应用跑在虚拟屏上（不跳屏）、取画面、按坐标操作；`dsh-vscreen` 插件是它的 DSH 侧客户端 |
| 形态 | 两个 dex（`dsh.VsDaemon` / `dsh.ShellDaemon`）**随 APK 分发**在 `assets/vsd/`，源码在仓库 `tools/vscreen-src/` |
| 作者 / 来源 | 群友 **如月雨露** 制作的方案（v1.1），由本项目整合进安装包 |
| 许可证 | **按作者随附的技术文档原样分发**；作者未在文档中声明具体许可证，如作者另有要求以作者为准 |
| 修改 | **已修改**，且改动都写在源码注释里（[加固 A]~[加固 G]）：① `VsDaemon` 从"绑所有网卡 + 零鉴权"改为**只绑 127.0.0.1 + 每个请求校验 X-Token**；② token 与 dex 从 `/sdcard`（人人可读）挪到 `/data/local/tmp/dsh-vsd` 并 chmod 600；③ `ShellDaemon` 修掉文档 §7 列的三条缺陷（单线程 accept、子进程继承 `CLASSPATH`、看门狗杀不掉孙进程） |

> ⚠️ **它等于给 App 加了一条"以 shell 身份执行命令"的通道**（`:18242`），
> 能跑系统命令。因此本项目的处理是：默认**不启用**，必须在「手机权限 → 虚拟屏自动化」
> 里由用户点「一键安装并启动」才会装（需要 Shizuku 授权或用户自己跑一次 adb）；
> 请求带 X-Token 门控、只绑本机回环；用户也可以随时「停止全部守护」。
> 把这套能力开放给谁、拿它做什么，由用户自己负责 —— 详见 `docs/安装与使用说明.md` 第七节。

---

## 不在 APK 里、但首次运行时会从官方源下载的组件

这些**不随 APK 分发**，是用户设备上的包管理器/下载器从官方地址拉取的，
因此不构成本项目的再分发行为。在此列出仅为说明完整依赖：

| 组件 | 许可证 | 来源 |
|---|---|---|
| Ubuntu Base 24.04（arm64 rootfs） | 各自自由软件许可 | `cdimage.ubuntu.com` / 阿里云镜像 |
| Node.js v22.23.2 | MIT | `nodejs.org` / 淘宝镜像 |
| DeepSeek Harness（`@deepseek-ai/dsh`） | 以官方仓库声明为准 | npm registry |

---

## 「插件」单独一份 —— 见 `docs/第三方插件清单.md`

本文件讲的是**二进制与库**（proot、libtalloc、Shizuku…）。
如果你要的是**插件**（哪些是官方插件、哪些是用户自装的、责任怎么划、
以及可直接粘贴的免责声明措辞），看 **`docs/第三方插件清单.md`**。三句话摘要：

- **打进 APK 的第三方插件：0 个** —— `assets/` 里有两个插件包 `dsh-phone` 与
  `dsh-phone-files`，**都是本项目自研的**（源码在 `plugin/` 下，MIT）；
- 首次运行自动安装的插件**全部来自 DeepSeek 官方**（`@deepseek-ai/*`；装机版本
  `0.2.0-rc.2` 的依赖树里共 223 个官方包，界面上可见可开关的官方插件 8 个）；
- 社区第三方插件**只能由用户**从「插件市场」自行安装，本项目不预置、不审核、不担保。
  装到不兼容的插件会让界面起不来 —— App 会自动把它停掉并恢复界面，可一键恢复。

---

## 商标声明 / Trademark

本项目是**非官方**的第三方封装，与 **DeepSeek 没有任何隶属或背书关系**。
"DeepSeek"、"DeepSeek Harness" 等名称与标识归其各自权利人所有，
本项目仅在**描述兼容对象**的意义上使用这些名称。

如果你要正式发布，建议把应用显示名改成中性的名字（例如 `DSH Mobile`），
只保留一句"用于运行 DeepSeek Harness"。改法见 `README.md` 的「改名」一节 ——
只需要动 `app/src/main/res/values/strings.xml` 一行。


---

## 7. Tdsh—su 免 proot 极速测试版额外组件说明

| 组件 | 用途 | 许可证 | 上游来源 |
|---|---|---|---|
| **termux-glibc**（Android 补丁版 glibc 2.44 + gcc-libs + bash 5.2 + CA） | 零 Ubuntu / 免 proot 直跑官方 arm64 Node 24 与 DSH（`app/src/su/assets/su-glibc-arm64.tgz`） | LGPL-2.1+ / GPL-3.0+（GCC Runtime Exception） | https://github.com/termux-pacman/glibc-packages |
| **DSH-APP / DSHA**（架构设计参考） | 借鉴切网连接回收（#1）、双栈 DNS 兼容（#2）与 SAF `DocumentsProvider`（#5）设计思路 | MIT | https://github.com/DSH-APP/DSHA |
| **sherpa-onnx** | 离线语音识别（ASR）与本地离线 TTS 推理运行时（`app/libs/sherpa-onnx.aar`） | Apache License 2.0 | https://github.com/k2-fsa/sherpa-onnx |
| **ZXing Core** | `su` 变体专属原生二维码扫码解码（`app/libs/zxing-core-3.5.3.jar`） | Apache License 2.0 | https://github.com/zxing/zxing |
| **dsh-anywhere** | 跨网端到端加密（AES-256-GCM）双向遥控、双栏文件与对话互传插件 | MIT | https://github.com/Tongyu3/dsh-anywhere |
