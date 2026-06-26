/* =====================================================================
 * test/provider.test.js - TranslateProvider 集成测试 + 内部纯函数单测
 *
 * 覆盖（v2.2 单条模式）：
 *   1. _test 导出的纯函数：stripCodeFence / cleanSingle / buildSinglePrompt /
 *      buildSystemPrompt / mapWithFatalError
 *   2. OpenAIProvider 集成：单条成功 / auth / 401/429/503 重试 / abort / 取消不重试
 *   3. OfflineProvider 集成：mock LanguageModel 单条成功
 *   4. TranslateProvider.translateTexts：缓存联动（全命中短路 / 部分命中 / 合并顺序）
 * 运行：node --test test/
 * ===================================================================== */
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  resetStorage, resetModules,
  mockFetch, restoreFetch, getFetchCount,
  mockLanguageModel, clearLanguageModel
} = require('./setup');

let Provider, Utils;

beforeEach(() => {
  resetStorage();
  restoreFetch();
  clearLanguageModel();
  ({ Provider, Utils } = resetModules());
  Provider.setTargetLang('zh');
  Provider.setSourceLang('auto');
});

/* ===================== 纯函数：stripCodeFence ===================== */
describe('_test.stripCodeFence', () => {
  test('```json ... ```', () => {
    assert.equal(Provider._test.stripCodeFence('```json\nx\n```'), 'x');
  });
  test('``` ... ```', () => {
    assert.equal(Provider._test.stripCodeFence('```\nx\n```'), 'x');
  });
  test('无栅栏原样返回（trim）', () => {
    assert.equal(Provider._test.stripCodeFence('  x  '), 'x');
  });
  test('仅首部栅栏', () => {
    assert.equal(Provider._test.stripCodeFence('```\nhello'), 'hello');
  });
});

/* ===================== 纯函数：cleanSingle ===================== */
describe('_test.cleanSingle', () => {
  test('去双引号包裹', () => {
    assert.equal(Provider._test.cleanSingle('"hello"'), 'hello');
  });
  test('去单引号包裹', () => {
    assert.equal(Provider._test.cleanSingle("'hello'"), 'hello');
  });
  test('去全角引号 「」', () => {
    assert.equal(Provider._test.cleanSingle('\u300C\u4F60\u597D\u300D'), '\u4F60\u597D');
  });
  test('无引号原样返回', () => {
    assert.equal(Provider._test.cleanSingle('hello'), 'hello');
  });
  test('去代码栅栏', () => {
    assert.equal(Provider._test.cleanSingle('```json\nhello\n```'), 'hello');
  });
});

/* ===================== 纯函数：buildSinglePrompt ===================== */
describe('_test.buildSinglePrompt', () => {
  test('包含目标语言名', () => {
    Provider.setTargetLang('en');
    const p = Provider._test.buildSinglePrompt('Hello');
    assert.match(p, /English|英文/);
  });
  test('包含待译文本', () => {
    const p = Provider._test.buildSinglePrompt('Hello World');
    assert.match(p, /Hello World/);
  });
});

/* ===================== 纯函数：buildSystemPrompt ===================== */
describe('_test.buildSystemPrompt', () => {
  test('包含目标语言名', () => {
    const p = Provider._test.buildSystemPrompt('zh', 'auto');
    assert.match(p, /中文/);
  });
  test('包含待译文本', () => {
    const p = Provider._test.buildSystemPrompt('en', 'auto');
    assert.match(p, /English/);
  });
  test('中文目标含术语对照表', () => {
    const p = Provider._test.buildSystemPrompt('zh', 'auto');
    assert.match(p, /术语对照/);
  });
  test('非中文目标不含术语表', () => {
    const p = Provider._test.buildSystemPrompt('en', 'auto');
    assert.doesNotMatch(p, /术语对照/);
  });
  test('指定源语言', () => {
    const p = Provider._test.buildSystemPrompt('zh', 'en');
    assert.match(p, /英文/);   // LANG_INFO 把 'en' 映射为中文「英文」
  });
  test('不包含 【批量模式】（v2.2 单条模式已废弃批量协议）', () => {
    const p = Provider._test.buildSystemPrompt('zh', 'auto');
    assert.doesNotMatch(p, /批量模式/);
    assert.doesNotMatch(p, /JSON 数组/);
  });
});

/* ===================== 纯函数：mapWithFatalError ===================== */
describe('_test.mapWithFatalError', () => {
  test('串行成功（concurrency=1，默认） → 顺序保持', async () => {
    const order = [];
    const singleCall = async (t) => {
      order.push(t);
      await new Promise(r => setTimeout(r, 10));
      return t.toUpperCase();
    };
    const out = await Provider._test.mapWithFatalError(['a', 'b', 'c'], singleCall);
    assert.deepEqual(out, ['A', 'B', 'C']);
    assert.deepEqual(order, ['a', 'b', 'c']);  // 串行 = 严格按序
  });
  test(`串行遇非致命错 → 该项留空 ''，继续执行后续`, async () => {
    const singleCall = async (t) => {
      if (t === 'b') throw new Error('some recoverable failure');
      return t.toUpperCase();
    };
    const out = await Provider._test.mapWithFatalError(['a', 'b', 'c'], singleCall);
    assert.deepEqual(out, ['A', '', 'C']);
  });
  test('串行遇 TRANSLATION_ABORTED → 立即上抛，不执行后续', async () => {
    let calledC = false;
    const singleCall = async (t) => {
      if (t === 'b') throw new Error('TRANSLATION_ABORTED');
      if (t === 'c') calledC = true;
      return t.toUpperCase();
    };
    await assert.rejects(
      Provider._test.mapWithFatalError(['a', 'b', 'c'], singleCall),
      /TRANSLATION_ABORTED/
    );
    assert.equal(calledC, false);   // 'c' 不应被执行
  });
  test('串行遇致命 HTTP 错（401） → 立即上抛', async () => {
    let calledC = false;
    const singleCall = async (t) => {
      if (t === 'b') throw new Error('HTTP 401: unauthorized');
      if (t === 'c') calledC = true;
      return t.toUpperCase();
    };
    await assert.rejects(
      Provider._test.mapWithFatalError(['a', 'b', 'c'], singleCall),
      /HTTP 401/
    );
    assert.equal(calledC, false);
  });
  test('并发模式（concurrency=3）→ 顺序保持', async () => {
    let inFlight = 0, maxInFlight = 0;
    const singleCall = async (t) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 20));
      inFlight--;
      return t.toUpperCase();
    };
    const out = await Provider._test.mapWithFatalError(['a', 'b', 'c', 'd', 'e', 'f'], singleCall, 3);
    assert.deepEqual(out, ['A', 'B', 'C', 'D', 'E', 'F']);
    assert.ok(maxInFlight > 1, `期望并发执行(maxInFlight>1)，实际 maxInFlight=${maxInFlight}`);
  });
  test('空数组 → 返回空数组', async () => {
    const out = await Provider._test.mapWithFatalError([], async () => 'x');
    assert.deepEqual(out, []);
  });
});

/* ===================== 集成：OpenAIProvider ===================== */
describe('OpenAIProvider.translateTexts（集成）', () => {
  const cfg = { id: 't', type: 'openai', baseURL: 'https://api.test.com/v1', model: 'm', apiKey: 'sk-x' };

  test('单条成功返回', async () => {
    mockFetch(async () => ({
      status: 200,
      json: { choices: [{ message: { content: '你好' } }] }
    }));
    const r = await Provider.translateTexts(['Hello'], cfg);
    assert.deepEqual(r, ['你好']);
    assert.equal(getFetchCount(), 1);
  });
  test('多条各自独立请求（单条模式：2 条 = 2 次 fetch）', async () => {
    mockFetch(async (url, opts) => {
      const body = JSON.parse(opts.body);
      const userMsg = body.messages.find(m => m.role === 'user').content;
      // 单条 prompt 格式是 "请把下面的...文本翻译成...：\n<text>"，提取末行原文
      const original = userMsg.split('\n').pop();
      return { status: 200, json: { choices: [{ message: { content: original + '_译' } }] } };
    });
    const r = await Provider.translateTexts(['Hello', 'World'], cfg);
    assert.deepEqual(r, ['Hello_译', 'World_译']);
    assert.equal(getFetchCount(), 2);   // 单条模式：2 次独立 fetch
  });
  test('携带 Authorization 头', async () => {
    mockFetch(async (_url, opts) => {
      assert.equal(opts.headers['Authorization'], 'Bearer sk-x');
      return { status: 200, json: { choices: [{ message: { content: 'x' } }] } };
    });
    await Provider.translateTexts(['a'], cfg);
  });
  test('HTTP 401 → 抛致命错', async () => {
    mockFetch(async () => ({ status: 401, text: async () => 'unauthorized' }));
    await assert.rejects(
      Provider.translateTexts(['a'], cfg),
      (err) => {
        assert.match(err.message, /HTTP 401/);
        assert.equal(Utils.isFatalHttpError(err), true);
        return true;
      }
    );
  });
  test('HTTP 429 → 重试一次', async () => {
    let n = 0;
    mockFetch(async () => {
      n++;
      if (n === 1) return { status: 429 };
      return { status: 200, json: { choices: [{ message: { content: '译文' } }] } };
    });
    const r = await Provider.translateTexts(['a'], cfg);
    assert.deepEqual(r, ['译文']);
    assert.equal(getFetchCount(), 2);   // 首次 429 + 重试成功
  });
  test('HTTP 503 → 重试一次', async () => {
    let n = 0;
    mockFetch(async () => {
      n++;
      if (n === 1) return { status: 503 };
      return { status: 200, json: { choices: [{ message: { content: '译文' } }] } };
    });
    const r = await Provider.translateTexts(['a'], cfg);
    assert.deepEqual(r, ['译文']);
    assert.equal(getFetchCount(), 2);
  });
  test('AbortError → TRANSLATION_ABORTED', async () => {
    mockFetch(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    const ac = new AbortController();
    await assert.rejects(
      Provider.translateTexts(['a'], cfg, ac.signal),
      /TRANSLATION_ABORTED/
    );
  });
  test('TRANSLATION_ABORTED（取消）→ 不重试，直接上抛', async () => {
    // 取消是不可恢复的，单条模式下 mapWithFatalError 遇到后立即上抛。
    mockFetch(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    const ac = new AbortController();
    await assert.rejects(
      Provider.translateTexts(['a', 'b'], cfg, ac.signal),
      /TRANSLATION_ABORTED/
    );
    assert.equal(getFetchCount(), 1);   // 取消：只调 1 次（第二条不应被尝试）
  });
  test('响应阶段被 abort（非 AbortError 类型）→ TRANSLATION_ABORTED', async () => {
    mockFetch(async () => ({
      status: 200,
      get json() { throw new Error('The user aborted a request'); }
    }));
    const ac = new AbortController();
    await assert.rejects(
      Provider.translateTexts(['a', 'b'], cfg, ac.signal),
      (err) => { assert.equal(err.message, 'TRANSLATION_ABORTED'); return true; }
    );
  });
  test('fetch 阶段抛含 abort 的普通 Error（非 AbortError 类型）→ TRANSLATION_ABORTED', async () => {
    mockFetch(async () => { throw new Error('The user aborted a request'); });
    const ac = new AbortController();
    await assert.rejects(
      Provider.translateTexts(['a'], cfg, ac.signal),
      /TRANSLATION_ABORTED/
    );
  });
});

/* ===================== 集成：OfflineProvider ===================== */
describe('OfflineProvider.translateTexts（集成 mock LanguageModel）', () => {
  test('单条成功', async () => {
    mockLanguageModel('available', ['你好']);
    const r = await Provider.translateTexts(['Hello'], { id: 'offline-default', type: 'offline' });
    assert.deepEqual(r, ['你好']);
  });
  test('多条各自独立请求', async () => {
    mockLanguageModel('available', ['你好', '世界']);
    const r = await Provider.translateTexts(['Hello', 'World'], { id: 'offline-default', type: 'offline' });
    assert.deepEqual(r, ['你好', '世界']);
  });
  test('checkAvailability：available → true', async () => {
    mockLanguageModel('available');
    const ok = await Provider.checkAvailability({ id: 'offline-default', type: 'offline' });
    assert.equal(ok, true);
  });
  test('checkAvailability：无 LanguageModel → false', async () => {
    const ok = await Provider.checkAvailability({ id: 'offline-default', type: 'offline' });
    assert.equal(ok, false);
  });
  test('checkAvailability：不可用 → false', async () => {
    mockLanguageModel('unavailable');
    const ok = await Provider.checkAvailability({ id: 'offline-default', type: 'offline' });
    assert.equal(ok, false);
  });
});

/* ===================== 集成：缓存联动 ===================== */
describe('TranslateProvider.translateTexts 缓存联动', () => {
  const cfg = { id: 'ca', type: 'openai', baseURL: 'https://api.test.com/v1', model: 'm', apiKey: 'sk-x' };

  test('全命中 → 不调 fetch（短路）', async () => {
    // 先放一条进缓存
    mockFetch(async () => ({
      status: 200, json: { choices: [{ message: { content: '你好' } }] }
    }));
    await Provider.translateTexts(['Hello'], cfg);
    restoreFetch();

    // 确认缓存有 1 条
    const stats = globalThis.TranslateCache.stats();
    assert.equal(stats.count, 1);

    // 再调一次同文本 → 全命中
    let fetchCalled = false;
    mockFetch(async () => { fetchCalled = true; return { status: 200, json: {} }; });
    await Provider.translateTexts(['Hello'], cfg);
    assert.equal(fetchCalled, false);
    restoreFetch();
  });

  test('部分命中 → 只翻译未命中的子集', async () => {
    // 先缓存一条
    mockFetch(async () => ({
      status: 200, json: { choices: [{ message: { content: '你好' } }] }
    }));
    await Provider.translateTexts(['Hello'], cfg);
    restoreFetch();

    // 再调 2 条（一条命中，一条新）
    mockFetch(async () => ({
      status: 200, json: { choices: [{ message: { content: '世界' } }] }
    }));
    const r = await Provider.translateTexts(['Hello', 'World'], cfg);
    assert.deepEqual(r, ['你好', '世界']);
    assert.equal(getFetchCount(), 1);   // 只调了"World"一条
  });

  test('合并命中+新译，顺序保持', async () => {
    // 先缓存 'b' → 'B'
    mockFetch(async () => ({
      status: 200, json: { choices: [{ message: { content: 'B' } }] }
    }));
    await Provider.translateTexts(['b'], cfg);
    restoreFetch();

    // 调 ['a','b','c'] → 'b' 命中，'a'、'c' 新译
    mockFetch(async () => ({
      status: 200, json: { choices: [{ message: { content: 'C' } }] }
    }));
    // 注意：单条模式串行执行，mock 对两次 _call 返回相同值 → 'a' 和 'c' 都是 'C'
    // 所以直接预填预期
    const r = await Provider.translateTexts(['a', 'b', 'c'], cfg);
    assert.equal(r[0], 'C');   // 'a' → 新译（单条模式用 mock 的固定 'C'）
    assert.equal(r[1], 'B');   // 'b' → 缓存命中
    assert.equal(r[2], 'C');   // 'c' → 新译
  });

  test('空数组 → 直接返回空（不触达 provider）', async () => {
    mockFetch(async () => { throw new Error('should not be called'); });
    const r = await Provider.translateTexts([], cfg);
    assert.deepEqual(r, []);
  });

  test('无 provider → 抛错', async () => {
    await assert.rejects(
      Provider.translateTexts(['a'], null),
      (err) => { assert.match(err.message, /未配置/); return true; }
    );
  });
});

/* ===================== _test.checkAvailability 短缓存 ===================== */
describe('_test checkAvailability 短缓存', () => {
  test('5 秒内重复调用只请求一次', async () => {
    const cfg = { id: 'ta', type: 'openai', baseURL: 'https://api.test.com/v1', model: 'm', apiKey: 'sk-x' };
    mockFetch(async () => ({ status: 200, json: { choices: [{ message: { content: 'OK' } }] } }));
    await Provider.checkAvailability(cfg);
    assert.equal(getFetchCount(), 1);
    // 立刻再调 → 走缓存
    await Provider.checkAvailability(cfg);
    assert.equal(getFetchCount(), 1);
  });
});
