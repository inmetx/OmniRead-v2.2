# OmniRead · AI 网页双语翻译官 v2.2

> 智能网页双语翻译 Chrome 扩展 · 离线优先 · 零依赖 · Manifest V3

## 🌐 功能简介

- **整页翻译**：一键翻译整个网页，支持「替换」和「双语对照」两种显示模式
- **划词翻译**：选中任意文本 → 右键 → 「翻译选中内容」，译文浮窗跟随显示（Shadow DOM 隔离）
- **两种翻译引擎**：
  - 🔒 **离线 Gemini Nano**（默认，完全离线，隐私优先）
  - 🔑 **OpenAI 兼容**（DeepSeek / OpenAI / Ollama / 硅基流动等，需自配 Key）
- **单条翻译模式**（v2.2）：每条文本独立请求，译文与文本一一对应由代码保证，杜绝错位
- **多语言**：源语言自动检测或手动指定，目标语言支持中文 / 英文 / 日文 / 韩文
- **智能缓存**：翻译结果 LRU 缓存 + 7 天 TTL，重复内容零消耗
- **8 路并发**：云端引擎自动并发翻译，支持请求取消（省 token），并发数可调
- **快捷键**：默认 `Ctrl+Shift+T` 一键翻译，可在设置页自定义
- **智能过滤**：自动跳过钱包地址、代币符号、金额、代码标识符等不该翻译的内容

## 📦 安装（开发者模式）

1. 下载并解压本压缩包
2. 打开 Chrome，地址栏输入 `chrome://extensions`
3. 右上角打开「开发者模式」开关
4. 点击「加载已解压的扩展程序」，选择解压后的文件夹
5. 工具栏出现 OmniRead 图标即安装成功

### 默认即可使用

安装后默认使用**离线 Gemini Nano**，无需任何配置。

> 若离线引擎不可用，需在 `chrome://flags` 启用 `prompt-api-for-gemini-nano`，并在 `chrome://components` 下载模型。

### 配置云端引擎（可选，更快更准）

点击扩展图标 → 右上角 ⚙ → 「+ 添加 OpenAI 兼容引擎」：

| 服务 | baseURL | model 示例 |
|------|---------|-----------|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `Qwen/Qwen2.5-7B-Instruct` |
| 本地 Ollama | `http://localhost:11434/v1` | `qwen2.5:7b` |

> baseURL 末尾的 `/v1` 可写可不写，插件会自动补全。
> 本地 Ollama 需先 `ollama serve`，并设置 `OLLAMA_ORIGINS=*` 允许跨域。

## 🔧 引擎对比

| 引擎 | 认证 | 网络 | 速度 | 备注 |
|------|------|------|------|------|
| 离线 Gemini Nano | 无 | ❌ 离线 | 慢 | 默认，隐私优先，完全本地 |
| OpenAI 兼容 | API Key | ✅ | 中-快 | 覆盖 DeepSeek/Ollama/硅基流动等 |

> v2.2 起采用单条翻译模式，由 8 路并发池管理吞吐，彻底消除批量错位问题。

## 🚀 使用

| 操作 | 方式 |
|------|------|
| 整页翻译 | 点击工具栏图标 → 选语言 → 「翻译」，或按 `Ctrl+Shift+T` |
| 划词翻译 | 选中文本 → 右键 → 「翻译选中内容」 |
| 切换显示模式 | 工具栏图标右上角「Aa」按钮（替换 ↔ 双语） |
| 切换引擎 | 工具栏图标 → 「引擎」下拉（自动停止+重译） |
| 调整性能 | 工具栏图标 → 右上角 ⚙ → 设置页「性能」区域调整并发数 |
| 停止/还原 | 翻译中点「显示原文」按钮 |

## 📁 项目结构

```
OmniRead/
├── manifest.json          扩展清单（MV3）
├── background.js          右键菜单 service worker
├── content.js             页面 DOM 操作 + 划词浮窗 + 并发池
├── provider.js            翻译引擎抽象（离线/OpenAI）+ 单条翻译模式
├── cache.js               LRU + TTL 缓存
├── config.js              引擎配置存取
├── utils.js               纯函数工具（可单测）
├── popup.html / .js       工具栏弹窗
├── options.html / .js     设置页
├── icons/                 图标
└── ARCHITECTURE.md        架构文档（面向开发者）
```

## 🧪 测试

零依赖，仅需 Node 18+（内置 `node:test`）：

```bash
node --test test/utils.test.js test/cache.test.js test/provider.test.js
```
覆盖 109 个用例。

## 📋 v2.2 新特性

- **单条翻译模式**：废弃批量 JSON 协议，每条文本独立请求，根治错位 bug
- **并发可配置**：设置页可调并发数（1-16），默认 8 路
- **DOM 扫描增强**：CSS 截断检测 + 失败自动重试
- **文本过滤放宽**：适应社交媒体语境（不再误杀短词/全大写）
- **性能优化**：单条请求更快，缓存命中率更高

## ⚙ 配置技巧

- **设置页**可管理多个 API 引擎、切换默认引擎、清除缓存、自定义快捷键
- 使用**本地模型**（Ollama）可实现免费 + 隐私 + 高速翻译
- **性能设置**：云端引擎并发默认 8，设置页可调；离线引擎始终串行（保护本地算力）
- 遇到 429（限流）时可在设置页**降低并发数**

## 📝 备注

- 离线 Gemini Nano 在未经中文充分训练的版本上，中文输出质量可能不稳定
- 翻译缓存存储在 `chrome.storage.local`，上限 2000 条 / 7 天过期，可在设置页清除
- API Key 存储在 `chrome.storage.local`（未加密），请注意保管
- 本项目为个人自用 / 私下分享，v2.2 更新已移除 Google/Bing 免费引擎
