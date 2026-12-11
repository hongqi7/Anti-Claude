import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAEMON_URL = pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href;

let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

const daemon = await import(DAEMON_URL);

test('translateConversationTitle: primary google-clients5 succeeds, cleans punctuation, and caches result', async () => {
  daemon.clearTitleTranslateCache();
  let calls = 0;
  const fakeFetch = async (url) => {
    calls++;
    assert.match(String(url), /^https:\/\/clients5\.google\.com\/translate_a\/t\?/);
    return {
      ok: true,
      async text() {
        return JSON.stringify(['"API 更改和 UI 更新。"']);
      }
    };
  };

  const r1 = await daemon.translateConversationTitle(
    { text: 'API Changes And UI Updates', targetLang: 'zh-CN' },
    { fetchImpl: fakeFetch }
  );
  assert.equal(r1.ok, true);
  assert.equal(r1.translated, 'API 更改和 UI 更新');
  assert.equal(r1.provider, 'google-clients5');
  assert.equal(calls, 1);

  const r2 = await daemon.translateConversationTitle(
    { text: 'API Changes And UI Updates', targetLang: 'zh-CN' },
    { fetchImpl: fakeFetch }
  );
  assert.equal(r2.ok, true);
  assert.equal(r2.translated, 'API 更改和 UI 更新');
  assert.equal(r2.cached, true);
  assert.equal(calls, 1);
});

test('translateConversationTitle: falls back from captcha/error to google-gtx and mymemory', async () => {
  daemon.clearTitleTranslateCache();
  const seen = [];
  const fakeFetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('clients5.google.com')) {
      return { ok: true, async text() { return '<html><body>Sorry...</body></html>'; } };
    }
    if (u.includes('translate.googleapis.com')) {
      return { ok: false, status: 429, async text() { return ''; } };
    }
    if (u.includes('api.mymemory.translated.net')) {
      return {
        ok: true,
        async text() {
          return JSON.stringify({
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: '修复登录接口兼容问题' }
          });
        }
      };
    }
    throw new Error(`Unexpected url: ${u}`);
  };

  const res = await daemon.translateConversationTitle(
    { text: 'Fix Login API Compatibility', targetLang: 'zh-CN' },
    { fetchImpl: fakeFetch }
  );
  assert.equal(res.ok, true);
  assert.equal(res.translated, '修复登录接口兼容问题');
  assert.equal(res.provider, 'mymemory');
  assert.equal(seen.length, 3);
});

test('translateConversationTitle: rejects invalid inputs and filters provider warning/non-zh responses', async () => {
  daemon.clearTitleTranslateCache();
  const empty = await daemon.translateConversationTitle({ text: '   ' });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty_text');

  const tooLong = await daemon.translateConversationTitle({ text: 'a'.repeat(201) });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error, 'text_too_long');

  const badLang = await daemon.translateConversationTitle({ text: 'Hello World', targetLang: 'zh-CN&evil=1' });
  assert.equal(badLang.ok, false);
  assert.equal(badLang.error, 'invalid_target_lang');

  const warnFetch = async (url) => {
    const u = String(url);
    if (u.includes('api.mymemory.translated.net')) {
      return {
        ok: true,
        async text() {
          return JSON.stringify({
            responseStatus: 200,
            quotaFinished: false,
            responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS' }
          });
        }
      };
    }
    return { ok: true, async text() { return JSON.stringify(['Unchanged English']); } };
  };
  const failed = await daemon.translateConversationTitle(
    { text: 'Unchanged English', targetLang: 'zh-CN' },
    { fetchImpl: warnFetch }
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'translate_failed');
});

test('user/config.json and user/custom.js register claudeUxAutoZhTitle cleanly', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'user', 'config.json'), 'utf8'));
  assert.equal(cfg.modules.claudeUxAutoZhTitle, false);

  const customJs = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  assert.ok(customJs.includes("'claudeUxAutoZhTitle'"));
  assert.ok(customJs.includes("effectiveModBool('claudeUxAutoZhTitle', false)"));
  assert.ok(customJs.includes("window.__agProjectCall('translateTitle'"));
});

test('claudeUxAutoZhTitle: only translates newly created English titles and respects history & manual renames', { skip: skipDom }, async () => {
  const customSrc = fs
    .readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8')
    .replace(/\}\)\(\);\s*$/, 'window.__t = { syncSidebarEnhancements, dispose }; })();');

  const nowSec = Math.floor(Date.now() / 1000);
  let summariesState = {
    'hist-old': {
      summary: 'Old Historical Chat',
      annotations: { title: 'Old Historical Chat' },
      createdTime: { seconds: nowSec - 3600 },
      lastModifiedTime: { seconds: nowSec - 3600 }
    }
  };
  const listeners = new Set();
  const fakeStore = {
    getState: () => ({
      trajectorySummaries: {
        summaries: summariesState,
        indexes: { sidebar: new Set(Object.keys(summariesState)) }
      }
    }),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
  const renameCalls = [];
  const fakeActionsCtx = {
    async updateConversationAnnotations(id, patch, merge) {
      renameCalls.push({ id, patch, merge });
      if (summariesState[id] && patch && typeof patch.title === 'string') {
        summariesState = {
          ...summariesState,
          [id]: {
            ...summariesState[id],
            annotations: { ...(summariesState[id].annotations || {}), title: patch.title }
          }
        };
      }
    }
  };

  const dom = new JSDOM(
    '<!doctype html><body><div data-testid="conversation-list-sidebar"></div></body>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1:41234/', pretendToBeVisual: true }
  );
  const { window } = dom;
  const sidebarEl = window.document.querySelector('[data-testid="conversation-list-sidebar"]');
  sidebarEl.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore, sidebarActions: fakeActionsCtx },
    return: null
  };

  const rpcCalls = [];
  window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    if (action === 'translateTitle') {
      return { ok: true, translated: `中文:${payload.text}`, provider: 'mock' };
    }
    return { ok: false };
  };
  window.ctx = {
    modules: {
      claudeUxAutoZhTitle: true,
      claudeUxFolderStatus: false,
      claudeUxRecentSection: false,
      claudeUxHideSidebarProjects: false
    },
    onCleanup: () => {}
  };
  window.eval(customSrc);
  const flush = () => new Promise((r) => setTimeout(r, 130));

  /* 1. Initial mount baselines hist-old without translating it */
  window.__t.syncSidebarEnhancements();
  await flush();
  assert.equal(rpcCalls.length, 0);
  assert.equal(renameCalls.length, 0);

  /* 2. New conversation starts empty, then gets an English title -> translated & persisted */
  summariesState = {
    ...summariesState,
    'new-chat-1': {
      summary: '',
      annotations: {},
      createdTime: { seconds: nowSec + 1 },
      lastModifiedTime: { seconds: nowSec + 1 }
    }
  };
  listeners.forEach((fn) => fn());
  await flush();
  assert.equal(rpcCalls.length, 0);

  summariesState = {
    ...summariesState,
    'new-chat-1': {
      summary: 'Refactor Payment Webhook',
      annotations: { title: 'Refactor Payment Webhook' },
      createdTime: { seconds: nowSec + 1 },
      lastModifiedTime: { seconds: nowSec + 2 }
    }
  };
  listeners.forEach((fn) => fn());
  await flush();

  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].action, 'translateTitle');
  assert.equal(rpcCalls[0].payload.text, 'Refactor Payment Webhook');
  assert.equal(renameCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(renameCalls[0])), {
    id: 'new-chat-1',
    patch: { title: '中文:Refactor Payment Webhook' },
    merge: true
  });

  /* 3. If user manually renames it back to English, it must NOT be overwritten again */
  summariesState = {
    ...summariesState,
    'new-chat-1': {
      ...summariesState['new-chat-1'],
      annotations: { title: 'Manual English Title' }
    }
  };
  listeners.forEach((fn) => fn());
  await flush();
  assert.equal(rpcCalls.length, 1);
  assert.equal(renameCalls.length, 1);

  /* 4. Batch-loaded historical chats (3+ unseen already-titled chats at once) are baselined, not translated */
  summariesState = {
    ...summariesState,
    'batch-1': { summary: 'Batch History One', annotations: { title: 'Batch History One' }, createdTime: { seconds: nowSec + 5 } },
    'batch-2': { summary: 'Batch History Two', annotations: { title: 'Batch History Two' }, createdTime: { seconds: nowSec + 5 } },
    'batch-3': { summary: 'Batch History Three', annotations: { title: 'Batch History Three' }, createdTime: { seconds: nowSec + 5 } }
  };
  listeners.forEach((fn) => fn());
  await flush();
  assert.equal(rpcCalls.length, 1);
  assert.equal(renameCalls.length, 1);

  window.__t.dispose();
  window.close();
});

test('claudeUxAutoZhTitle: handles provisional Chinese title, Context.Provider actionsCtx, active/project chat & mid-flight title refinement', { skip: skipDom }, async () => {
  const customSrc = fs
    .readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8')
    .replace(/\}\)\(\);\s*$/, 'window.__t = { syncSidebarEnhancements, dispose }; })();');

  const nowSec = Math.floor(Date.now() / 1000);
  let summariesState = {
    'hist-1': {
      summary: 'Existing English Chat',
      createdTime: { seconds: nowSec - 7200 }
    }
  };
  let sidebarIndex = new Set(['hist-1']);
  let byProjectIndex = {};
  const listeners = new Set();
  const fakeStore = {
    getState: () => ({
      trajectorySummaries: {
        summaries: summariesState,
        indexes: { sidebar: sidebarIndex, byProject: byProjectIndex }
      }
    }),
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
  const renameCalls = [];
  const fakeActionsCtx = {
    async updateConversationAnnotations(id, patch, merge) {
      renameCalls.push({ id, patch, merge });
      if (summariesState[id] && patch && typeof patch.title === 'string') {
        summariesState = {
          ...summariesState,
          [id]: {
            ...summariesState[id],
            annotations: { ...(summariesState[id].annotations || {}), title: patch.title }
          }
        };
      }
    }
  };

  const dom = new JSDOM(
    '<!doctype html><body><div data-testid="conversation-list-sidebar"></div></body>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1:41235/c/new-proj-chat', pretendToBeVisual: true }
  );
  const { window } = dom;
  const sidebarEl = window.document.querySelector('[data-testid="conversation-list-sidebar"]');
  // 模拟 React Context.Provider 把 actionsCtx 挂在父节点 memoizedProps.value 上
  sidebarEl.__reactFiber$test = {
    memoizedProps: { sidebarStore: fakeStore },
    return: {
      memoizedProps: { value: fakeActionsCtx },
      return: null
    }
  };

  const rpcCalls = [];
  let refineOnce = true;
  window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    if (action === 'translateTitle') {
      // 模拟翻译请求飞行期间，系统将临时英文标题自动精炼为最终英文标题（无手动 annotations.title）
      if (refineOnce && payload.text === 'Draft Chat Title') {
        refineOnce = false;
        summariesState = {
          ...summariesState,
          'new-refine-chat': {
            ...summariesState['new-refine-chat'],
            summary: 'Final Generated English Title'
          }
        };
      }
      return { ok: true, translated: `译:${payload.text}`, provider: 'mock' };
    }
    return { ok: false };
  };
  window.ctx = {
    modules: {
      claudeUxAutoZhTitle: true,
      claudeUxFolderStatus: false,
      claudeUxRecentSection: false,
      claudeUxHideSidebarProjects: false
    },
    onCleanup: () => {}
  };
  window.eval(customSrc);
  const flush = (ms = 140) => new Promise((r) => setTimeout(r, ms));

  /* 1. 初始基线快照：跳过历史会话 hist-1 */
  window.__t.syncSidebarEnhancements();
  await flush();
  assert.equal(rpcCalls.length, 0);

  /* 2. 新建项目会话先出现用户首条中文提示词，随后系统改为英文标题（且尚未进入 indexes.sidebar） */
  summariesState = {
    ...summariesState,
    'new-proj-chat': {
      summary: '帮我检查一下为什么标题没翻译',
      createdTime: { seconds: nowSec + 2 }
    }
  };
  byProjectIndex = { 'proj-1': new Set(['new-proj-chat']) };
  listeners.forEach((fn) => fn());
  await flush();
  assert.equal(rpcCalls.length, 0, '中文临时标题不触发翻译，也不应被永久拉黑');

  summariesState = {
    ...summariesState,
    'new-proj-chat': {
      ...summariesState['new-proj-chat'],
      summary: 'Debug Title Auto Translation'
    }
  };
  listeners.forEach((fn) => fn());
  await flush();
  assert.equal(renameCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(renameCalls[0])), {
    id: 'new-proj-chat',
    patch: { title: '译:Debug Title Auto Translation' },
    merge: true
  });

  /* 3. 新会话翻译飞行期间系统精炼了英文标题：不应永久跳过，应自动翻译最终标题 */
  summariesState = {
    ...summariesState,
    'new-refine-chat': {
      summary: '新对话',
      createdTime: { seconds: nowSec + 4 }
    }
  };
  sidebarIndex = new Set(['hist-1', 'new-refine-chat']);
  listeners.forEach((fn) => fn());
  await flush();

  summariesState = {
    ...summariesState,
    'new-refine-chat': {
      ...summariesState['new-refine-chat'],
      summary: 'Draft Chat Title'
    }
  };
  listeners.forEach((fn) => fn());
  await flush(260);
  assert.equal(renameCalls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(renameCalls[1])), {
    id: 'new-refine-chat',
    patch: { title: '译:Final Generated English Title' },
    merge: true
  });

  window.__t.dispose();
  window.close();
});
