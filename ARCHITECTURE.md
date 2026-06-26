# OmniRead 架构文档 (v2.2)

## 目标读者

面向想理解/维护/扩展本项目的开发者。非 API 文档（代码即文档），回答"为什么这样设计"。

---

## 1. 设计哲学

### 1.1 核心原则

| 原则 | 体现 |
|---|---|
| **离线优先** | 默认使用 Gemini Nano，无需网络/API Key 即可工作 |
| **零依赖** | 纯 JavaScript，无 React/Webpack/CDN，拷贝即用 |
| **缓存第一** | LRU + TTL 缓存，命中即短路，重复内容零消耗 |
| **取消彻底** | AbortController 全链路贯通，取消立即生效、省 token |
| **SPA 友好** | 双定时器防抖 + 虚拟滚动节点复用检测 |
| **单条翻译**(v2.2) | 每条文本独立请求，译文与文本一一对应由代码保证，根治批量错位 |

### 1.2 关键取舍

| 取舍 | 说明 |
|---|---|
| 正确性优先于速度 | v2.2 从批量 JSON 协议改为单条模式，请求数增加但彻底消除错位 bug |
| 请求级重试 vs 全局退避 | 每个 HTTP 请求独立重试(429/5xx)，不跨引擎/批次退避 |
| 离线串行、云端并发 | Gemini Nano 本地推理串行(防 OOM)；云端 API 8 路并发 |
| 缓存按 key 隔离 | key 含 providerId + 语言对 + 文本 hash，引擎/语言切换自动隔离 |

---

## 2. 模块架构

### 2.1 模块拓扑

```
┌─────────────┐     chrome.runtime.sendMessage
│ popup.js    │◄───────────────────────────────┐
│ options.js  │                                │
└──────┬──────┘     tabs.sendMessage           │
       │◄──────────────────────────────────┐   │
       │                                  │   │
┌──────┴──────┐  tabs.sendMessage   ┌────┴───┴──┐
│ background  │◄────────────────────│ content.js│
│ (SW, 无状态)│                     │ (每页一实例)│
└──────┬──────┘                     │            │
       │ runtime.sendMessage        │ ┌────────┐ │
┌──────┴──────┐  tabs.sendMessage   │ │provider│ │
│ popup.js    │◄───────────────────►│ │ (2引擎)│ │
│ options.js  │                     │ └───┬────┘ │
└─────────────┘                     │ ┌───┴────┐ │
                                    │ │ cache  │ │
                                    │ └───┬────┘ │
                                    │ ┌───┴────┐ │
                                    │ │ config │ │
                                    │ └────────┘ │
                                    └────────────┘
```

### 2.2 模块职责

| 文件 | 全局变量 | 职责 | 依赖 |
|---|---|---|---|
| `utils.js` | `TranslateUtils` | 纯函数（Hash/过滤/校验/错误分类） | — |
| `config.js` | `TranslateConfig` | Provider 配置存取 + 迁移 | utils |
| `provider.js` | `TranslateProvider` | 2 引擎抽象 + prompt + 单条调度 + 缓存分发 | utils, config |
| `cache.js` | `TranslateCache` | LRU+TTL 缓存（内存+storage） | utils |
| `content.js` | — | 消息协议、DOM 遍历、并发池、observer、划词浮窗 | provider, cache, config |
| `background.js` | — | 右键菜单 service worker | — |
| `popup.js` | — | 工具栏弹窗 UI | config |
| `options.js` | — | 设置页 UI | config, provider, cache |

### 2.3 数据流（用户点击翻译）

```
popup "翻译" → tabs.sendMessage('start_translation')
  → content.js onMessage (sender.id 验证)
    → startTranslation()
      → TranslateConfig.getActive()          // 取当前引擎
      → TranslateProvider.checkAvailability() // 探测可用性（5s 缓存）
      → abortController = new AbortController()
      → translateAll()
        → collectTextNodes()                 // TreeWalker 全量扫描
        → 切批次（BATCH_SIZE=1，单条模式）    // v2.2
        → 8 路 worker 池
          → TranslateProvider.translateTexts(perNode, cfg, signal)
            → TranslateCache.lookup()         // 缓存查询
            → OpenAIProvider.translateTexts() // 引擎 dispatch
            → TranslateCache.put()            // 缓存写回
        → applyTranslation(node, translation) // DOM 写入
      → startPageRadar()                     // 启动 MutationObserver
```

---

## 3. Provider 抽象层

### 3.1 两引擎差异矩阵

| 引擎 | 认证 | 单条/并发 | 速度 | 备注 |
|---|---|---|---|---|
| **offline** (Gemini Nano) | 无 | ✅ 单条串行 | 慢（本地推理） | session 每 20 条重建（防上下文漂移） |
| **openai** (兼容) | Bearer apiKey | ✅ 单条串行 | 中-快 | 429/5xx 指数退避重试(800ms→1600ms, 最多 2 次) |

单条模式下两个引擎都通过 `mapWithFatalError(texts, singleCall)` 逐条串行执行,并发全部由 content.js 的 worker 池管理(云端 8 路,离线 1 路)。

**共享逻辑**（prompt 构造、文本过滤、缓存分发）在 provider.js 统一定义,各引擎复用。

### 3.2 单条翻译模式 (v2.2)

v2.2 废弃了"一次发 N 条、等待等长 JSON 数组、按位置回填"的批量协议。该协议依赖模型严格守序,DeepSeek 偶尔合并/漏译条目时,译文错位填入错误 DOM 节点（如"显示更多"变成无关内容）。改为每条文本独立请求后：

- 译文与文本的一一对应**由代码保证,不依赖模型**
- 并发归 content.js 的 worker 池管理(BATCH_SIZE=1,每个 worker 一次拿一条)
- Provider 内部 `mapWithFatalError(concurrency=1)` 串行执行,避免两层并发叠加触发限流
- 单条缓存命中率更高(一条缓存命中,cache 直接复用于所有相同文本)
- 单条请求更快(4-8s vs 批量 15-28s),不易被动态页面中途打断

### 3.3 扩展新引擎（指南）

以添加 "Claude" 引擎为例：

1. **在 `provider.js` 新增 `ClaudeProvider` 对象**,实现三方法:
   ```js
   const ClaudeProvider = {
     async checkAvailability(cfg) { /* 探测 */ },
     async translateTexts(texts, cfg, signal) {
       const singleCall = async (t) => cleanSingle(await this._call(buildSinglePrompt(t), cfg, signal));
       return mapWithFatalError(texts, singleCall);
     },
     destroy() {}
   };
   ```
2. **在分发器加 `else if` 分支**（`provider.js` checkAvailability / translateTexts 各一处）
3. **在 `utils.js` `validateProvider` 加类型**（`if (p.type === 'claude') return null;`）
4. **（可选）在 `options.js` `render` 加端点展示分支**

**不需要改**：content.js（不感知引擎）、cache.js（key 已含 providerId 自动隔离）、popup.js（从 config.providers 动态渲染下拉）

---

## 4. 错误处理体系

### 4.1 错误分类

| 类别 | 示例 | 处理策略 |
|---|---|---|
| **致命** (`isFatalHttpError`) | HTTP 401/403/404 | 立即停止所有 worker(`fatal=true`)，弹错误提示 |
| **取消** (`TRANSLATION_ABORTED`) | 用户 stop / 页面卸载 / AbortError | 静默停止，不计失败(String message 区分) |
| **超时** | AbortSignal.timeout (60s) | `isAbortion` 识别,等同取消处理 |
| **可恢复** | 其他所有错误 | 该项留空 `''`，继续翻译其余内容。下次增量扫描重试(最多 2 次) |

### 4.2 重试策略

- **429/5xx**: 指数退避 800ms → 1600ms,最多 2 次(retry loop 在 `openaiChat` 内)
- **取消/超时**: 不重试,立即上抛
- **非致命错误**: 不重试该批次,留空 '',由增量扫描自然触发重试(不超过 `MAX_FAIL_RETRIES=2`)

### 4.3 错误处理位置链

```
openaiChat::retry loop         — 网络/HTTP 级重试
  → mapWithFatalError          — 串行逐条,致命错上抛,非致命错留空
    → translateTexts dispatcher — 捕获后尝试返回部分缓存结果
      → content.js worker      — TRANSLATION_ABORTED 静默停止,其余弹通知
```

---

## 5. DOM 扫描与写入

### 5.1 collectTextNodes 过滤链（顺序即执行顺序）

1. 空文本 / 已翻译同内容 / 失败超限 → 跳过
2. `aria-hidden` 祖先 → 跳过
3. CSS 截断容器（`overflow:hidden/clip` + `text-overflow:ellipsis`/`line-clamp`）→ 跳过
4. `display:none` / `visibility:hidden` 祖先 → 跳过
5. `<button>` 元素内文本 → 跳过
6. X/Twitter 操作栏（like/retweet/reply）→ 跳过
7. SKIP_TAGS / contenteditable → 跳过
8. `shouldTranslate` 文本过滤 → 跳过（纯符号/URL/邮箱/snake_case/camelCase/金额/代币/emoji 等）

### 5.2 虚拟滚动复用检测

React/Vue 虚拟滚动（X/Twitter）复用 DOM 节点跨不同内容。`nodeLastText` WeakMap 记录节点原文,`collectTextNodes` 比对变化：
- **同节点同内容** → 跳过（正常增量）
- **同节点不同内容** → 清除旧译文记录,重新翻译

### 5.3 DOM 写入安全

- `applyTranslation` 在 `isMutatingFromSelf=true` 保护下执行,MutationObserver 回调检查此标志防止自触发
- 所有译文输出使用 `textContent`（非 innerHTML）,模型返回的任意内容均不会被解释为 HTML
- 双语模式插入 `<span data-translation>`,停止时 `stopTranslation` 全局清理
- `translateAll` 期间 observer 断开连接,完成后重连

---

## 6. 消息协议

content.js 与 popup/background 之间的通信契约：

| 方向 | action | 载荷 | 响应 |
|---|---|---|---|
| popup → content | `start_translation` | `{mode, targetLang, sourceLang}` | `{status:'done', stats}` 或 `{status:'error', error}` |
| popup → content | `stop_translation` | — | `{status:'stopped'}` |
| popup → content | `check_status` | — | `{available, provider}` |
| popup → content | `get_state` | — | `{active, mode, targetLang, sourceLang, providerId, providerName}` |
| popup → content | `set_mode` | `{mode}` | `{status:'ok', mode}` |
| popup → content | `set_target_lang` | `{targetLang}` | `{status:'ok', targetLang}` |
| popup → content | `set_source_lang` | `{sourceLang}` | `{status:'ok', sourceLang}` |
| background → content | `translate_selection` | `{text}` | `{status:'received'}`（同步） |
| content → popup | `notify` | `{from:'content', type, message}` | — |

**安全机制（v2.2）：** 所有 `chrome.runtime.onMessage` 以 `if (sender.id !== chrome.runtime.id) return;` 开头,阻断其他扩展的伪造消息。

---

## 7. 常量速查

| 常量 | 值 | 位置 | 说明 |
|---|---|---|---|
| `BATCH_SIZE` | 1 | content.js:30 | v2.2 单条模式,每 worker 一次一条 |
| `DEBOUNCE_MS` | 500 | content.js:31 | Observer 防抖,避免高频 DOM 更新重复触发 |
| `CONCURRENCY` | 8（可配置） | content.js:32 | 云端 Worker 并发数,离线强制为 1 |
| `MAX_FAIL_RETRIES` | 2 | content.js:27 | 单节点最大重试次数 |
| `OFFLINE_MAX_BATCHES` | 20 | provider.js:199 | 离线 session 重建周期（单条模式下 20 条） |
| `AVAIL_CACHE_MS` | 5000 | provider.js:375 | 可用性探测结果缓存 |
| `REQUEST_TIMEOUT_MS` | 60000 | provider.js:284 | 单次请求超时 |
| `MAX_ENTRIES` | 2000 | cache.js:24 | 缓存条目上限 |
| `EVICT_BATCH` | 200 | cache.js:26 | LRU 超限一次淘汰数 |
| `TTL_MS` | 7 天 | cache.js:27 | 缓存过期时间 |
| `WRITE_DEBOUNCE_MS` | 1000 | cache.js:25 | 缓存写回防抖 |
| `observer max-wait` | 2000 | content.js:259 | 防抖最大等待,防止持续突变阻塞翻译 |

---

## 8. 测试体系

```
test/
├── setup.js            测试环境引导（零依赖 mock：chrome.storage / fetch / LanguageModel）
├── utils.test.js       47 用例  纯函数（shouldTranslate/normalizeBaseURL/错误分类/哈希/配置校验）
├── cache.test.js       18 用例  集成（lookup/put/TTL/LRU/clear）
└── provider.test.js    44 用例  纯函数(_test导出) + 集成（OpenAI/Offline/缓存联动/mapWithFatalError）

运行：node --test test/utils.test.js test/cache.test.js test/provider.test.js
要求：Node 18+（内置 node:test + node:assert），零安装
```

**覆盖策略**：
- **纯函数**走 UMD 导出直接 `require`,单测最快的反馈环
- **有状态模块**（provider/cache）通过 `test/setup.js` 注入内存版 `chrome.storage.local`、可编程 `fetch`、mock `LanguageModel`,做集成测试
- `provider.js` `_test` 导出 5 个内部函数（`buildSystemPrompt`/`buildSinglePrompt`/`stripCodeFence`/`cleanSingle`/`mapWithFatalError`）,让内部逻辑可被直接断言
- **content.js 未覆盖**（DOM/observer/并发池依赖真实浏览器,jsdom 投入产出比低）,是已知测试缺口

---

## 9. 已知限制与设计取舍

| 项 | 现状 | 原因 / 取舍 |
|---|---|---|
| API Key 明文存 storage | `chrome.storage.local` 未加密 | 通病；README 已提示用户 |
| content.js 无自动化测试 | ~45% 代码无覆盖 | jsdom 集成测试成本高,优先补了 provider/cache |
| `getSystemPrompt` 未缓存 | 每次 `_call` 重建字符串 | 微优化,离线每 session 用一次影响小 |
| 错误分类依赖 message 前缀 | 字符串约定,非类型安全 | 零依赖约束下权衡；靠测试锁定 |
| 错误去重 Map 不清理 | 长停留页面缓慢增长 | 错误类型有限,规模可忽略 |
| 翻译期间 observer 断连 | 新内容可能稍晚翻译 | `pendingIncremental` + max-wait 2s 兜底 |
| 仅支持 4 种语言(zh/en/ja/ko) | — | 架构支持扩展,待后续添加 LANG_INFO |
| iframe/Shadow DOM 内容不可翻译 | — | TreeWalker 不穿透 iframe/Shadow DOM 边界 |

---

## 10. 扩展点速查

| 想做的事 | 改哪里 |
|---|---|
| 加新翻译引擎 | `provider.js`（见 3.3）+ `utils.js` validateProvider |
| 加目标语言 | `provider.js` LANG_INFO + `popup.html` 两个 select |
| 改并发数 | `content.js` DEFAULTS 或设置页 |
| 改缓存容量/TTL | `cache.js` 顶部常量 |
| 加新显示模式 | `content.js` applyTranslation + stopTranslation 还原逻辑 |
| 改快捷键默认值 | `content.js:50` + `options.js` DEFAULT_SHORTCUT |
| 加 CSS 截断检测模式 | `content.js` collectTextNodes acceptNode(L310-328) |

---

*文档版本：v2.2 · 与代码同步维护。改动架构时请同步更新本文。*
