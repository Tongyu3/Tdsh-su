# dsh-anywhere

![dsh-anywhere](docs/cover.png)

跨公网端到端加密（**AES-256-GCM**）的 DeepSeek Harness（DSH）跨设备互联插件。支持移动端（Tdsh、DSHA 等安卓移植版）与桌面端 DSH 随时互联，无需同一局域网、无需公网 IP 或内网穿透。

## 核心能力

- **扫码跨网绑定**：任意一端出示配对二维码，另一端扫码（或粘贴口令）即可完成配对；全程使用本地 256-bit 会话密钥进行 AES-256-GCM 端到端加密，中继仅透传密文。
- **自然语言双向遥控**：可为每台设备设置身份（手机 / 电脑）或自定义名称。直接用自然语言向 DSH 下达指令（例如「用电脑检查构建并输出日志」「默认用电脑」），任务自动路由至目标设备执行并实时回传结果，支持手机与电脑双向互控。
- **类 MT 管理器双栏文件互传**：从右侧边栏进入 **`dsh anywhere`**，左侧本机目录、右侧远端设备（可随时切换绑定设备，根目录栏默认折叠保持简洁）；支持单文件与整个文件夹的加密流式分片互传，落盘自动完成 **SHA-256** 完整性校验。
- **工作区历史对话互传**：切换至「对话」视图，按工作区分组同步历史对话（自动过滤已归档与子代理会话）；传输时无损重写 `session.v4.jsonl.zstd` 首帧并在对端自动建立同名工作区、实时挂载至侧边栏，打开即可延续上下文。

## 安装方式

### 方式一：直接从 GitHub 安装（推荐）

```bash
dsh plugin add github:Tongyu3/dsh-anywhere
```

安装完成后重启桌面端 / 移动端 DSH 即可生效。

### 方式二：下载 Release 安装包（`.tgz`）

从本仓库 [Releases](https://github.com/Tongyu3/dsh-anywhere/releases/latest) 下载 `dsh-anywhere-1.3.0.tgz` 后执行：

```bash
dsh plugin add /path/to/dsh-anywhere-1.3.0.tgz
```

> 也可在 DSH 界面内点击「插件 → 安装第三方插件」填入安装包路径，装完重启 DSH 生效。

## 快速使用

1. **配置设备身份**：打开「设置 → Anywhere」，设置当前设备为「电脑」或「手机」，可自定义设备名称（如 `工作室 PC`、`我的手机`）。
2. **扫码绑定**：在另一台设备打开「设置 → Anywhere」，点击「扫码绑定」扫描配对二维码，在线指示灯变绿即完成连接。
3. **远程遥控**：在聊天框直接用自然语言指定目标设备，例如「用电脑查看项目状态」「用手机帮我…」。
4. **文件与对话互传**：在 DSH 右侧边栏「开始」列表点击 **`dsh anywhere`**，顶部可在「文件」与「对话」双栏视图之间一键切换。

## 隐私安全与自建中继

- 所有跨设备指令、文件分片与对话同步内容均在设备本地经 **AES-256-GCM** 加密并带 5 分钟时间戳防重放保护。
- 默认使用公共 MQTT-WSS 中继（`wss://broker.emqx.io:8084/mqtt`）开箱即用，中继侧无法解密任何载荷。
- 如需完全私有化部署，仓库内置两套零依赖自建中继：
  - `relay-server/node-relay.mjs`（纯 Node.js WebSocket 中继）
  - `relay-server/cloudflare-worker.js`（Cloudflare Workers / Durable Objects 中继）
  部署后在「设置 → Anywhere → 中继通道」填入 `wss://` 地址即可。

## 目录结构

```text
├── package.json              # DSH 插件清单（host + web client + sidebarRightTabs）
├── cordis.patch.yml          # Cordis 服务挂载配置
├── lib/
│   ├── index.js              # 宿主服务、HTTP 双通道路由与遥控/文件/对话调度
│   ├── client.js             # 右侧边栏「dsh anywhere」与设置页极简双栏 UI
│   ├── crypto.js             # AES-256-GCM 端到端加密与防重放校验
│   ├── transport.js          # 跨网 MQTT-WSS / 自定义 WSS 传输层
│   ├── executor.js           # 远端指令执行器与自然语言路由
│   ├── files.js              # 双栏文件浏览、递归流式分片与 SHA-256 校验
│   ├── sessions.js           # 对话历史筛选、多帧 zstd Frame-0 重写与工作区实时挂载
│   ├── state.js              # 本地配对状态持久化
│   └── origin.js             # 原创归属与指纹元数据
└── relay-server/             # 可选私有自建中继服务端
```

## 原创归属与分发声明

- 官方仓库：[https://github.com/Tongyu3/dsh-anywhere](https://github.com/Tongyu3/dsh-anywhere)
- 插件内置原创归属指纹（`lib/origin.js`、`window.__dshAnywhereOrigin`、`data-daw-origin` 与握手标识），基于 MIT 协议开源，二次分发或集成请保留原作者（`Tongyu3`）与原始仓库出处声明，勿去署名打包转售。

## License

[MIT](LICENSE) © 2026 Tongyu3
