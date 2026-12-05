# Obsidian Multi-Agent Writing Copilot

在 Obsidian 桌面端中像编程 IDE 一样使用 **Antigravity (`agy`)**、**DSH（DeepSeek Harness）** 与 **Codex（GPT）** 进行文字协作，支持 **Tab 段落幽灵字续写（L1）**、**选区 Diff 改写（L2）** 与 **多智能体交叉审校（L3）**。

## 核心特性

- **L1 幽灵字段落续写**：基于 CodeMirror 6 原生内联装饰实现灰色 Ghost Text，`Tab` 接收整段、`Ctrl + →` 按中文标点逐分句接收，`Alt + ]` / `Alt + [` 切换多模型候选。
- **中文输入法（IME）保护与句末预取**：拼音组词态自动屏蔽触发；在开启自动续写时，敲下中文句末标点或换行会后台静默预生成，配合**前缀延伸缓存**实现停顿瞬间低延迟弹出。
- **L2 选区红绿 Diff 改写**：选中任意段落即可调用指定引擎改写并高亮展示词级 Diff，支持一键替换原文或插在原文下方（改动前会校验选区内容未漂移，防止误覆盖）。
- **L3 多智能体并行审校**：同时调度 DSH（中文文笔与节奏）、Codex（情节逻辑与漏洞）与 Antigravity（设定一致性）交叉审查并生成折叠 Callout 批注。
- **侧边栏快捷入口与自动上下文**：提供左侧边栏 `✦` 一键动作菜单；支持自动读取当前笔记引用的 `[[双链笔记]]` 与 Vault 根目录 `.writing/` 规范，并在笔记属性（YAML frontmatter）中支持 `ai: off` 一键屏蔽。

## 环境要求与支持平台

- **支持平台**：**Obsidian 桌面版（>= 1.5.0）**，当前脚本与本地引擎适配器主要面向 **Windows 10/11（PowerShell 5.1+）**，不支持移动端 Obsidian。
- **运行时要求**：**Node.js >= 20** 与 **npm**（本地桥接网关零第三方 npm 运行时依赖，构建插件需 `npm install`）。
- **AI 引擎前提**：本机已安装并完成登录授权的以下至少一个 CLI：
  - **DSH（DeepSeek Harness）**：`dsh`
  - **Antigravity**：`agy`
  - **OpenAI Codex CLI**：`codex`

## 目录结构

- `bridge/`：本地 `127.0.0.1:18765` 轻量桥接网关，含按文档与上下文隔离的前缀延伸缓存、in-flight 去重、并发上限保护、令牌鉴权与本地审计日志。
- `plugin/`：Obsidian 桌面端插件源码（TypeScript + CodeMirror 6 + esbuild）。
- `scripts/`：网关启动/停止脚本与一键构建安装脚本。

## 快速开始

### 1. 配置本地引擎路径（可选）

网关默认通过环境变量（`AGY_EXE`、`DSH_EXE`、`DSH_APP_ASAR`、`DSH_CLI_JS`、`CODEX_JS`）或系统 `PATH` 自动发现本机已安装的 CLI。若程序未加入 `PATH`，可复制示例配置并修改为你的本机路径：

```powershell
Copy-Item .\bridge\config.example.json .\bridge\config.local.json
```

> `bridge/config.local.json` 与 `bridge/.bridge-token` 均已加入 `.gitignore`，不会被提交到版本库。

### 2. 启动、检查与停止本地网关

```powershell
# 后台静默启动（自动等待 /v1/health 就绪，默认端口 18765）
powershell -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1 -Background

# 前台启动（查看实时日志）或指定端口
powershell -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1 -Port 18765

# 检查网关与三引擎状态
Invoke-RestMethod http://127.0.0.1:18765/v1/health

# 停止后台网关
powershell -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1 -Stop
```

### 3. 构建并安装到你的 Obsidian Vault

安装脚本会自动构建 `plugin\main.js`、进行临时目录校验与回滚保护，并自动将 `bridge\.bridge-token` 同步写入插件配置：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-to-vault.ps1 -VaultPath "C:\Path\To\Your\Vault"
```

随后在 Obsidian 中按以下 3 步启用：
1. 打开 **设置 → 第三方插件（Community plugins）**，若当前处于安全限制模式，先点击 **启用第三方插件（Turn on community plugins）**。
2. 点击 **刷新已安装插件列表**（若未立即显示，可按 `Ctrl + R` 重载 Obsidian）。
3. 找到并开启 **Multi-Agent Writing Copilot**。

## 快捷键与模式说明

- **`Multi` 模式说明**：在插件设置 **L1 默认续写引擎** 中选择 **Multi**（或点击状态栏 / 左侧 `✦` 图标切换），即可在续写时并行向 **DSH** 与 **Antigravity** 请求候选，并通过 `Alt + ]` / `Alt + [` 切换不同模型结果；**Codex** 可在设置中单独设为 L1 引擎，或用于 L2 改写与 L3 逻辑审校。

| 功能 | 快捷键 / 入口 | 说明 |
| :--- | :--- | :--- |
| **接收整段幽灵字** | `Tab` | 仅在存在幽灵字时生效；平时完全保留原缩进功能 |
| **逐句接收（中文标点切分）** | `Ctrl + →` | 按 `，。！？；：` 逐分句上屏 |
| **切换候选引擎** | `Alt + ]` / `Alt + [` | 当启用 `Multi` 模式时切换 DSH / Antigravity 候选 |
| **手动触发续写** | `Alt + \` 或左侧 `✦` 按钮 | 忽略停顿防抖，立即在光标处补全 |
| **取消幽灵字** | `Esc` | 立即清除当前幽灵字 |
| **L2 选区 Diff 改写** | 命令面板 `改写选中文本` 或左侧 `✦` | 红绿 Diff 对比，支持一键替换原文或插在下方 |
| **L3 多智能体审校** | 命令面板 `多智能体交叉审校` 或左侧 `✦` | 并行调度 DSH（文笔）、Codex（逻辑）、Antigravity（设定） |

## 上下文工程（`[[双链]]` 与 `.writing/`）

1. **自动读取 `[[双链笔记]]`**：当前笔记中引用的 `[[角色卡]]`、`[[世界观设定]]` 等双链笔记会自动作为上下文注入（可在插件设置中调整数量或开关）。
2. **项目规范 `.writing/`（可选）**：在 Vault 根目录新建 `.writing/` 文件夹并放入：
   - `.writing/style.md`：文风、人称视角与禁用词要求
   - `.writing/outline.md`：全篇大纲与当前卷脉络
   - `.writing/glossary.md`：固定专有名词与人物称呼

## 隐私与安全边界

- **真实数据流向说明**：本地网关（`127.0.0.1`）仅负责在 Obsidian 与本机 CLI 之间转发请求；**实际生成时，本机 CLI 会把当前光标上下文、引用的 `[[双链笔记]]` 及 `.writing/` 摘要发送至你已授权的上游模型服务（Google Antigravity / DeepSeek / OpenAI）**。关闭“自动停顿触发续写”后，后台预取与自动请求都会完全停止，仅在手动按键或打开 L2/L3 弹窗时发送。
- **进程参数说明**：Antigravity CLI（`agy`）在各运行平台上均通过进程命令行参数接收提示词（会出现在本机进程命令行视图中，已限制单次上限为 20,000 字符）；DSH 与 Codex 均通过标准输入（stdin）传参。
- **本地访问控制**：网关严格绑定 `127.0.0.1`，校验 `Host` 与 Obsidian `Origin`（拦截外部与其它本地网页的跨源请求）；所有 `POST` 生成与管理接口均采用基于 `bridge/.bridge-token` 的 **HMAC-SHA256 双向挑战应答鉴权**（先验证服务端签名再发送正文，原始令牌永不通过网络明文传输），Obsidian 客户端同时禁止一切 HTTP 重定向（`redirect: "error"`）。
- **`ai: off` 屏蔽范围**：在任意笔记的 YAML Frontmatter 中加入 `ai: off`（或 `ai: false`），将立即拦截 L1 自动续写、后台预取、`Alt + \` 手动补全，并阻止该笔记或 `.writing/` 配置文件被作为双链/规范上下文注入其他文档；L2/L3 弹窗仅在你主动选中或打开命令时作用于显式目标文本。
- **元数据审计日志**：每次调用仅记录时间戳、接口、引擎名、字符数、耗时与允许列表内的状态码（不记录正文内容与原始错误诊断信息），写入本地 `bridge/logs/audit.jsonl`（已加入 `.gitignore`）。

## 开发与测试

```powershell
# 运行本地网关单元测试
cd bridge
npm test

# 运行插件工具函数与 Diff 单元测试、类型检查与打包
cd ..\plugin
npm install
npm test
npm run typecheck
npm run build
```

## License

[MIT](./LICENSE)
