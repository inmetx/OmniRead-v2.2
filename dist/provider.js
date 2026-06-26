/* =====================================================================
 * provider.js - 翻译 Provider 抽象层 (v2.2)
 *
 * 设计借鉴 vibe-reading："翻译 = 构造 prompt + 调模型"。
 * Provider 差异只在请求构造与响应解析，统一对外接口：
 *
 *   TranslateProvider.checkAvailability(providerConfig) → Promise<bool>
 *   TranslateProvider.translateTexts(texts, providerConfig, signal?) → Promise<string[]>
 *
 * 两种 provider：
 *   offline : Chrome 内置 Gemini Nano（离线，保底）
 *   openai  : OpenAI 兼容接口（覆盖 OpenAI/DeepSeek/Ollama/SiliconFlow 等）
 *
 * v2.2 起采用单条翻译模式：每条文本独立请求，译文与文本一一对应由代码保证。
 * 并发由 content.js 的 worker 池管理，provider 内部 mapWithFatalError 串行执行。
 * ===================================================================== */
(() => {
  'use strict';

  /* ===================================================================
   * 目标语言配置
   * =================================================================== */
  const LANG_INFO = {
    zh: { name: '简体中文', native: '简体中文', bcp47: 'zh-CN', rtl: false },
    en: { name: '英文',     native: 'English',  bcp47: 'en',    rtl: false },
    ja: { name: '日文',     native: '日本語',    bcp47: 'ja',    rtl: false },
    ko: { name: '韩文',     native: '한국어',    bcp47: 'ko',    rtl: false }
  };
  let currentTargetLang = 'zh';   // 当前目标语言（默认中文）
  let currentSourceLang = 'auto'; // 当前源语言（默认自动检测）
  let targetLangDirty = false;   // 语言变更后需重建离线 session
  function setTargetLang(code) {
    if (LANG_INFO[code] && code !== currentTargetLang) {
      currentTargetLang = code;
      targetLangDirty = true;     // 标记：下次 getSession 重建 session
    }
  }
  function getTargetLang() { return currentTargetLang; }
  function getTargetName() { return LANG_INFO[currentTargetLang]?.name || '简体中文'; }
  function isTargetRTL()   { return !!LANG_INFO[currentTargetLang]?.rtl; }
  function setSourceLang(code) {
    if (code !== currentSourceLang) {
      currentSourceLang = code;
      targetLangDirty = true;
    }
  }
  function getSourceLang() { return currentSourceLang; }
  function getSourceName() {
    if (currentSourceLang === 'auto') return '自动检测';
    return LANG_INFO[currentSourceLang]?.name || '自动检测';
  }

  /* ===================================================================
   * 共享：系统提示词（按目标语言生成）
   *
   * 设计原则：
   *   1. 正向表述优先（"输出中文" 优于 "禁止输出英文"）——LLM 对正向指令服从度更高
   *   2. 合并冗余禁令，避免稀释每条规则的权重
   *   3. 明确 UI 文案语境（按钮/标签/提示语），避免过度翻译短词
   *   4. 给专有名词明确的判定边界，防止普通英文被当专名保留
   *   5. 术语对照表覆盖 DeFi + 通用 Web UI 两大场景（仅中文）
   * =================================================================== */
  function buildSystemPrompt(targetLang, sourceLang) {
    const info = LANG_INFO[targetLang] || LANG_INFO.zh;
    const targetName = info.name;
    const srcLang = sourceLang || 'auto';
    const srcDesc = srcLang === 'auto'
      ? '自动判断输入文本的源语言'
      : `源语言为${LANG_INFO[srcLang]?.name || srcLang}`;
    const langRule = targetLang === 'zh'
      ? '2. 输出简体中文。整段译文必须是中文，不夹杂英文（规则 3 的例外除外）。'
      : `2. 输出${targetName}（${info.native}）。整段译文必须是${targetName}，不夹杂其他语言（规则 3 的例外除外）。`;
    const punctuationRule = targetLang === 'zh'
      ? `5. 标点转中文全角（逗号 句号 问号 叹号 冒号 分号 双引号 单引号 括号等），但代码片段内的标点保持原样。`
      : '5. 使用目标语言的标点习惯，但代码片段内的标点保持原样。';
    const terminology = targetLang === 'zh'
      ? [
          '【术语对照表】',
          '- DeFi/加密：smart contract→智能合约，liquidity pool→流动性池，staking→质押，wallet→钱包，swap→兑换，slippage→滑点，yield farming→收益耕作，governance→治理，mint→铸造，burn→销毁，airdrop→空投，bridge→跨链桥，oracle→预言机，gas fee→矿工费/手续费，liquidity→流动性，APY→年化收益率，TVL→总锁仓量。',
          '- Web UI：Sign in→登录，Sign up→注册，Submit→提交，Settings→设置，Dashboard→仪表盘，Learn more→了解更多，Get started→开始使用，Account→账户，Profile→个人资料，Notification→通知，Search→搜索，Close→关闭，Delete→删除，Edit→编辑，Save→保存，Confirm→确认，Cancel→取消。',
          ''
        ]
      : [];

    return [
      `你是专业的网页翻译引擎。${srcDesc}，把输入的网页文本翻译成${targetName}（${info.native}）。`,
      '',
      '【输入类型】',
      '输入多为网页 UI 文案：按钮、菜单、标签、提示语、正文段落。这些文本通常简短、是祈使句、常省略主语——译文应保持同样简洁。',
      targetLang === 'zh'
        ? '示例：Submit→提交（不是"提交申请"）；Sign in→登录；Learn more→了解更多。'
        : '示例：保持译文的简洁，不要增译。Submit→直接译为目标语言对应词，不加修饰。',
      '',
      '【输出规则】',
      '1. 只输出译文。不要解释、注释、引导语、编号、引号或代码块包裹。',
      langRule,
      '3. 仅以下内容保留原文：品牌/产品/项目名（GitHub、React、Ethereum、Uniswap）、人名、代码标识符、URL、邮箱、数字、代币符号（ETH、USDC）。',
      '   判定边界：Connect/Wallet/Submit 等普通英文单词不是专名，必须翻译。',
      '4. 输入中的数字、URL、邮箱、代码标识符、代币符号原样保留。',
      punctuationRule,
      '',
      ...terminology,
      '【风格】',
      '- 自然流畅的目标语言书面语，符合该语言表达习惯，不逐字死译。',
      '- 简洁，不增译、不补主语，除非目标语言语法必需。'
    ].join('\n');
  }
  /* 兼容旧引用（保留 SYSTEM_PROMPT 常量，按当前 targetLang 取） */
  function getSystemPrompt() { return buildSystemPrompt(currentTargetLang, currentSourceLang); }

  /* ===================================================================
   * 共享：单条 prompt 构造与结果清洗（按当前 targetLang）
   *
   * v2.2 起：废弃"一次发 N 条、要求返回等长 JSON 数组"的批量协议——模型偶尔
   * 合并/漏译条目会导致译文按位置错填到错误的 DOM 节点。改为每条文本独立请求，
   * 译文与文本的一一对应由代码保证，不依赖模型守序。并发由 content.js 的 worker 池管理。
   * =================================================================== */
  function stripCodeFence(s) {
    let c = s.trim();
    if (c.startsWith('```json')) c = c.slice(7);
    else if (c.startsWith('```')) c = c.slice(3);
    if (c.endsWith('```')) c = c.slice(0, -3);
    return c.trim();
  }

  /* 单条 prompt 构造与单条结果清洗（去引号包裹）。
   * 单条模式下每条文本独立请求，prompt 简洁直接。 */
  function buildSinglePrompt(t) {
    const targetName = getTargetName();
    const srcName = getSourceName();
    const srcPrefix = currentSourceLang === 'auto'
      ? '请判断下面文本的源语言'
      : `请把下面的${srcName}文本`;
    return `${srcPrefix}翻译成${targetName}。只输出译文，不要任何解释、引号或代码块标记：\n${t}`;
  }
  function cleanSingle(s) {
    return stripCodeFence(s).replace(/^["'“”』「」\s]+|["'“”』」\s]+$/g, '').trim();
  }

  /* 错误分类（逻辑在 utils.js，可单测）：
   *   mapWithFatalError 内部：逐条非致命错 → 该项留空 '' 继续执行
   *   isFatalModelError：鉴权/配置类（401/403/404），遇致命错立即上抛不吞空串 */
  const isFatalModelError = (err) => TranslateUtils.isFatalModelError(err);

  /* 逐条/并发执行 singleCall，遇致命错误（401/403/404）或用户取消（abort）立即上抛，
   * 其余非致命项用 '' 填充。返回与 items 同序的结果数组。
   *
   * concurrency 默认 1（串行）——并发由 content.js 的 worker 池统一管理，避免两层并发
   * 叠加触发 API 限流。传 >1 时走 worker 池并发（保留能力，当前未用）。
   *
   * 单条模式下译文与文本的一一对应由本函数的 index 保持保证，不依赖模型守序，
   * 从根本上消除批量协议的错位 bug。 */
  async function mapWithFatalError(items, singleCall, concurrency = 1) {
    const results = new Array(items.length).fill('');
    if (items.length === 0) return results;

    if (concurrency <= 1) {
      // 串行：逐条执行，遇致命错/取消立即上抛（不填充后续）
      for (let i = 0; i < items.length; i++) {
        try {
          results[i] = await singleCall(items[i]);
        } catch (e) {
          if (e.message === 'TRANSLATION_ABORTED' || isFatalModelError(e)) throw e;
          // 非致命错：该项留空 ''，继续下一条
        }
      }
      return results;
    }

    // 并发（worker 池，保留能力）
    let fatal = null;
    let cursor = 0;
    const worker = async () => {
      while (!fatal) {
        const i = cursor++;
        if (i >= items.length) return;
        try {
          results[i] = await singleCall(items[i]);
        } catch (e) {
          if (e.message === 'TRANSLATION_ABORTED' || isFatalModelError(e)) {
            fatal = e;
            return;
          }
          // 非致命错：该项留空 ''
        }
      }
    };
    const workers = [];
    for (let w = 0; w < Math.min(concurrency, items.length); w++) workers.push(worker());
    await Promise.all(workers);
    if (fatal) throw fatal;
    return results;
  }

  /* ===================================================================
   * 离线 Provider：Chrome 内置 Gemini Nano
   * =================================================================== */
  let offlineSession = null;
  let offlineSessionBatchCount = 0;
  const OFFLINE_MAX_BATCHES = 20;  // 单条模式下每条文本 +1，设 20 让 session 复用更多次再重建

  const OfflineProvider = {
    async checkAvailability() {
      if (!('LanguageModel' in self)) return false;
      try {
        const status = await LanguageModel.availability();
        return status === 'available';
      } catch {
        return false;
      }
    },

    async _getSession() {
      // 语言变更或达到批次上限时重建 session（重建后 prompt 用新语言）
      if (!offlineSession || offlineSessionBatchCount >= OFFLINE_MAX_BATCHES || targetLangDirty) {
        if (offlineSession) { offlineSession.destroy(); offlineSession = null; }
        targetLangDirty = false;
        offlineSession = await LanguageModel.create({
          initialPrompts: [{ role: 'system', content: getSystemPrompt() }],
          temperature: 0.1,
          topK: 1
        });
        offlineSessionBatchCount = 0;
      }
      return offlineSession;
    },

    async _call(prompt) {
      const sess = await this._getSession();
      const result = await sess.prompt(prompt);
      offlineSessionBatchCount++;
      return result;
    },

    async translateTexts(texts) {
      // 单条模式：逐条翻译，译文与文本一一对应由代码保证。
      // 并发由 content.js 的 worker 池管理（离线引擎 concurrency=1），此处串行执行。
      const singleCall = async (t) => cleanSingle(await this._call(buildSinglePrompt(t)));
      return mapWithFatalError(texts, singleCall);
    },

    destroy() {
      if (offlineSession) { offlineSession.destroy(); offlineSession = null; }
      offlineSessionBatchCount = 0;
    }
  };

  /* ===================================================================
   * OpenAI 兼容 Provider
   * 覆盖 OpenAI / DeepSeek / Ollama / SiliconFlow / 智谱 / 火山等
   * =================================================================== */
  /* URL 规范化（逻辑在 utils.js，可单测） */
  const normalizeBaseURL = (baseURL) => TranslateUtils.normalizeBaseURL(baseURL);

  /* 判断异常是否源于"取消"（用户 stop / 页面卸载）。
   * fetch 本身 abort 抛 AbortError；但若 fetch 已返回、在 resp.json()/resp.text()
   * 读取响应体阶段被打断，抛的是 "The user aborted a request"（非 AbortError 类型）。
   * 这类都应转成 TRANSLATION_ABORTED 静默处理，而非当成失败 + 弹错。
   * 注意：不设请求超时——DeepSeek 等模型处理 10 条批次常需 30-50s，设超时会误杀
   * 本会成功的请求并触发重试，反而更慢。取消的正确来源是上层传入的 signal。 */
  function isAbortion(e, signal) {
    if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return true;
    if (signal?.aborted) return true;
    const m = e?.message || '';
    return /abort/i.test(m);   // "The user aborted a request" 等
  }

  async function openaiChat(messages, providerConfig, signal) {
    const baseURL = normalizeBaseURL(providerConfig.baseURL);
    const url = `${baseURL}/chat/completions`;
    /* 单条模式：每次只译一条文本，输入短。max_tokens 用固定值足够
     * （单条译文不会超长，无需按输入规模动态估算）。 */
    const body = {
      model: providerConfig.model,
      messages,
      temperature: typeof providerConfig.temperature === 'number' ? providerConfig.temperature : 0.1,
      max_tokens: 2048,
      stream: false
    };
    const headers = { 'Content-Type': 'application/json' };
    if (providerConfig.apiKey) headers['Authorization'] = `Bearer ${providerConfig.apiKey}`;

    /* 超时控制：60 秒。用 AbortSignal.timeout()（Chrome 116+）与外部 signal 合并。
     * signal 可能为 undefined（如 checkAvailability 探测调用），需防御性处理。 */
    const REQUEST_TIMEOUT_MS = 60000;
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const combinedSignal = signal
      ? (AbortSignal.any ? AbortSignal.any([signal, timeoutSignal]) : signal)
      : timeoutSignal;

    const doFetch = () => fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combinedSignal
    });

    /* 重试策略：429/5xx 用指数退避重试，最多 2 次（800ms → 1600ms）。
     * 每次重试前若上层已 abort 则不再重试。 */
    const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
    const backoff = [800, 1600];
    let resp;
    for (let attempt = 0; ; attempt++) {
      try {
        resp = await doFetch();
      } catch (e) {
        if (isAbortion(e, signal)) throw new Error('TRANSLATION_ABORTED');
        throw new Error(`网络请求失败: ${e.message}`);
      }
      if (resp.ok || !RETRY_STATUSES.has(resp.status)) break;       // 成功或不可重试状态 → 跳出
      if (attempt >= backoff.length) break;                          // 已达重试上限 → 跳出
      if (signal?.aborted) throw new Error('TRANSLATION_ABORTED');   // 已取消，不重试
      console.warn(`[翻译][OpenAI] ${resp.status}，${backoff[attempt]}ms 后重试`);
      await new Promise(r => setTimeout(r, backoff[attempt]));
    }

    if (!resp.ok) {
      let detail = '';
      try { detail = (await resp.text()).slice(0, 300); }
      catch (e) { if (isAbortion(e, signal)) throw new Error('TRANSLATION_ABORTED'); }
      if (detail) console.warn(`[翻译][OpenAI] HTTP ${resp.status}: ${detail}`);
      throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);
    }
    let data;
    try {
      data = await resp.json();
    } catch (e) {
      // 读取响应体阶段被打断（动态页面常见）：转取消，不当"响应非 JSON"失败
      if (isAbortion(e, signal)) throw new Error('TRANSLATION_ABORTED');
      throw new Error(`响应非 JSON: ${e.message}`);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('响应缺少 choices[0].message.content');
    return content;
  }

  const OpenAIProvider = {
    async checkAvailability(providerConfig) {
      // 探测：发一条极短翻译，成功即视为可用
      try {
        const r = await openaiChat(
          [{ role: 'user', content: 'Reply with the single word: OK' }],
          providerConfig
        );
        return typeof r === 'string';
      } catch {
        return false;
      }
    },

    async _call(prompt, providerConfig, signal) {
      return openaiChat(
        [
          { role: 'system', content: getSystemPrompt() },
          { role: 'user', content: prompt }
        ],
        providerConfig,
        signal
      );
    },

    async translateTexts(texts, providerConfig, signal) {
      // 单条模式：逐条翻译，译文与文本一一对应由代码保证（不依赖模型守序）。
      // 并发由 content.js 的 worker 池管理，此处串行执行。
      // 单条请求每条独立 fetch，配合 abort/retry/超时处理在 openaiChat 内完成。
      const singleCall = async (t) =>
        cleanSingle(await this._call(buildSinglePrompt(t), providerConfig, signal));
      return mapWithFatalError(texts, singleCall);
    },

    destroy() { /* 无状态，无需清理 */ }
  };

  /* ===================================================================
   * 统一分发器（对外 API）
   * =================================================================== */
  /* checkAvailability 短缓存：5 秒内同 provider 不重复网络请求（popup 频繁打开优化） */
  const _availabilityCache = new Map();  // providerId → { result, time }
  const AVAIL_CACHE_MS = 5000;

  window.TranslateProvider = {
    /* 语言相关 */
    getSystemPrompt,
    LANG_INFO,
    setTargetLang,
    getTargetLang,
    getTargetName,
    isTargetRTL,
    setSourceLang,
    getSourceLang,
    getSourceName,

    async checkAvailability(providerConfig) {
      if (!providerConfig) return false;
      const pid = providerConfig.id || providerConfig.type;
      const cached = _availabilityCache.get(pid);
      if (cached && (Date.now() - cached.time) < AVAIL_CACHE_MS) return cached.result;

      let result = false;
      if (providerConfig.type === 'offline') result = await OfflineProvider.checkAvailability();
      else if (providerConfig.type === 'openai') result = await OpenAIProvider.checkAvailability(providerConfig);

      _availabilityCache.set(pid, { result, time: Date.now() });
      return result;
    },

    async translateTexts(texts, providerConfig, signal) {
      if (!providerConfig) throw new Error('未配置 provider');
      if (!Array.isArray(texts) || texts.length === 0) return [];

      const pid = providerConfig.id || providerConfig.type;

      /* ---------- 缓存查询 ---------- */
      const hasCache = typeof window.TranslateCache !== 'undefined';
      let hitMap = null, missIdx = null;
      if (hasCache) {
        await window.TranslateCache.ready();
        ({ hit: hitMap, miss: missIdx } = window.TranslateCache.lookup(texts, pid, currentTargetLang, currentSourceLang));
        if (missIdx.length === 0) {
          // 全部命中：直接组装返回，不调模型
          console.log(`[缓存] 全命中 ${texts.length}/${texts.length} 条`);
          return texts.map((_, i) => hitMap.get(i));
        }
        if (hitMap.size > 0) {
          console.log(`[缓存] 命中 ${hitMap.size}/${texts.length} 条，仅翻译未命中的 ${missIdx.length} 条`);
        }
      }

      /* ---------- 内部分发：只翻译未命中的子集 ---------- */
      const missTexts = missIdx ? missIdx.map(i => texts[i]) : texts;
      let missResults;
      try {
        if (providerConfig.type === 'offline') {
          missResults = await OfflineProvider.translateTexts(missTexts);
        } else if (providerConfig.type === 'openai') {
          missResults = await OpenAIProvider.translateTexts(missTexts, providerConfig, signal);
        } else {
          throw new Error('未知 provider 类型: ' + providerConfig.type);
        }
      } catch (e) {
        // 失败时，命中部分仍返回（部分成功优于全失败）
        if (hitMap && hitMap.size > 0) {
          console.warn('[翻译] 批次失败，返回已缓存的 ' + hitMap.size + ' 条');
          const out = new Array(texts.length).fill('');
          hitMap.forEach((v, i) => { out[i] = v; });
          throw e;  // 仍向上抛，让 content.js 计入失败
        }
        throw e;
      }

      /* ---------- 写回缓存 ---------- */
      if (hasCache) {
        window.TranslateCache.put(missTexts, missResults, pid, currentTargetLang, currentSourceLang);
      }

      /* ---------- 合并：命中 + 新译 ---------- */
      if (!hitMap || hitMap.size === 0) return missResults;
      const out = new Array(texts.length);
      for (let i = 0; i < texts.length; i++) {
        out[i] = hitMap.has(i) ? hitMap.get(i) : missResults[missIdx.indexOf(i)];
      }
      return out;
    },

    /* 销毁所有 provider 的内部状态（如离线 session） */
    destroyAll() {
      OfflineProvider.destroy();
      OpenAIProvider.destroy();
    },

    /* 仅用于单元测试：导出内部纯函数，不参与运行时调用链。
     * 让 buildSystemPrompt / mapWithFatalError 等可被直接断言，运行时零影响。 */
    _test: {
      buildSystemPrompt, buildSinglePrompt,
      stripCodeFence, cleanSingle, mapWithFatalError
    }
  };
})();
