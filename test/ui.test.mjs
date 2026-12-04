/**
 * DOM behaviour tests for user/custom.js (jsdom). Skipped automatically when jsdom is not installed:
 *   npm i --no-save jsdom && node --test test/
 * or point JSDOM_FROM at any package.json whose node_modules contains jsdom.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let JSDOM = null;
try {
  JSDOM = createRequire(process.env.JSDOM_FROM || import.meta.url)('jsdom').JSDOM;
} catch {}
const skip = JSDOM ? false : 'jsdom not installed';

const SRC = fs
  .readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8')
  .replace(
    /\}\)\(\);\s*$/,
    'window.__t = { scheduleSync, syncStepStream, dispose, parseAndSlimMetricsPayload, cacheTierForRate, detectCompactStatus, triggerConversationCompact, triggerPluginUpdateCheck, initPluginUpdateWatchers }; })();'
  );

function mount(html, { modules = {}, dict = null, config = null, beforeEval = null } = {}) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1/c/abcd-1234',
    pretendToBeVisual: true
  });
  const { window } = dom;
  const queue = new Map();
  let nextId = 1;
  window.requestAnimationFrame = (cb) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  };
  window.cancelAnimationFrame = (id) => queue.delete(id);
  const cleanups = [];
  window.ctx = {
    ...(config ? { config } : {}),
    modules,
    dict: dict || undefined,
    onCleanup: (fn) => cleanups.push(fn)
  };
  if (typeof beforeEval === 'function') beforeEval(window);
  window.eval(SRC);
  const flushFrames = () => {
    for (let i = 0; i < 10 && queue.size; i++) {
      const cbs = [...queue.values()];
      queue.clear();
      cbs.forEach((cb) => cb(0));
    }
  };
  const microtasks = () => new Promise((r) => setTimeout(r, 0));
  return { window, doc: window.document, queue, cleanups, flushFrames, microtasks, close: () => window.close() };
}

const li = (text, status = 'pending') =>
  status === 'completed'
    ? `<li class="task-list-item task-checked"><div></div><span class="task-checked-content">${text}</span></li>`
    : `<li class="task-list-item"><div class="${status === 'in_progress' ? 'bg-primary' : ''}"></div>${text}</li>`;
const ul = (...items) => `<ul class="contains-task-list">${items.join('')}</ul>`;
const pane = (turns, { generating = false } = {}) =>
  `<section>${turns.map((t) => `<div data-testid="agent-response">${t}</div>`).join('')}<div id="antigravity.agentSidePanelInputBox">${
    generating ? '<button data-testid="input-cancel-button"></button>' : ''
  }</div></section>`;

test('markdown task lists stay native and stale legacy TodoWrite DOM is cleaned on mount', { skip }, () => {
  const h = mount(
    pane([
      `<div data-ag-todo-empty-wrap="true"><ul class="contains-task-list" data-ag-todo-merged="true">${li('步骤一', 'in_progress')}${li('步骤二')}</ul></div>` +
        `<div class="ag-claude-todo-card" data-ag-todo-mount="true"></div>` +
        `<div data-ag-todo-dock="true"><div class="ag-claude-todo-card"></div></div>` +
        `<p data-ag-todo-marker-line="true">legacy</p>`
    ], { generating: true })
  );
  const list = h.doc.querySelector('ul');
  assert.equal(list.hasAttribute('data-ag-todo-merged'), false);
  assert.equal(list.hasAttribute('data-ag-todo-primary'), false);
  assert.equal(h.doc.querySelector('[data-ag-todo-empty-wrap]'), null);
  assert.equal(h.doc.querySelector('[data-ag-todo-marker-line]'), null);
  assert.equal(h.doc.querySelectorAll('.ag-claude-todo-card, [data-ag-todo-dock], [data-ag-todo-mount]').length, 0);
  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('dispose cancels queued frames: no indicator is resurrected', { skip }, async () => {
  const row = '<button data-testid="tool-group-collapsible" aria-expanded="false"><span title="Running command">Running command</span><svg></svg></button>';
  const h = mount(pane([row], { generating: true }));
  assert.ok(h.doc.querySelector('.ag-orbit-dots'));
  h.doc.querySelector('section').appendChild(h.doc.createElement('p'));
  await h.microtasks();
  h.window.__t.scheduleSync();
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.querySelector('.ag-orbit-dots'), null);
  h.flushFrames();
  await new Promise((r) => setTimeout(r, 120));
  h.flushFrames();
  assert.equal(h.doc.querySelector('.ag-orbit-dots'), null);
  h.close();
});

test('own DOM writes do not schedule another sync (no self-trigger loop)', { skip }, async () => {
  const row = '<button data-testid="tool-group-collapsible" aria-expanded="false"><span title="Running command">Running command</span><svg></svg></button>';
  const h = mount(pane([row], { generating: true }));
  await h.microtasks();
  await h.microtasks();
  assert.equal(h.queue.size, 0, 'running indicator insertion must not re-trigger syncStepStream');
  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('running timer lights only the generating pane', { skip }, async () => {
  const row = (label) => `<button data-testid="tool-group-collapsible" aria-expanded="false"><span title="${label}">${label}</span><svg></svg></button>`;
  const h = mount(
    `<div>${pane([row('Running command')], { generating: true })}${pane([row('Running command')], { generating: false })}</div>`
  );
  const [a, b] = h.doc.querySelectorAll('button[data-testid="tool-group-collapsible"]');
  assert.ok(a.querySelector('.ag-orbit-dots'), 'generating pane shows the indicator');
  assert.equal(b.querySelector('.ag-orbit-dots'), null, 'idle pane must stay clean');
  h.cleanups.forEach((fn) => fn());
  h.close();
});

function modelTrigger(h) {
  const btn = h.doc.createElement('button');
  btn.setAttribute('data-testid', 'model-selector-trigger');
  btn.textContent = 'Gemini';
  let selected = { label: 'Gemini 4 Carbon (Medium)', value: 'c-m' };
  btn.__reactFiber$test = {
    memoizedProps: {
      modelOptions: [
        { label: 'Gemini 4 Carbon (Medium)', value: 'c-m' },
        { label: 'Gemini 4 Carbon (High)', value: 'c-h' },
        { label: 'Gemini 4 Carbon (XHigh)', value: 'c-xh' },
        { label: 'Gemini 3.8 Flash', value: 'f' }
      ],
      get selectedModel() {
        return selected;
      },
      setSelectedModel(o) {
        selected = o;
      }
    }
  };
  h.doc.body.appendChild(btn);
  return { btn, selected: () => selected };
}

test('keyboard activation (click detail=0) opens the custom menu', { skip }, () => {
  const h = mount('');
  const { btn, selected } = modelTrigger(h);
  btn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
  const pop = h.doc.getElementById('ag-claude-model-popover');
  assert.ok(pop);
  assert.equal(pop.getAttribute('data-open'), 'true');
  assert.equal(pop.getAttribute('role'), 'menu');

  /* Effort flyout displays XHigh as "Extra" while still selecting the underlying XHigh option */
  const effortTrigger = pop.querySelector('[data-ag-cm-subtrigger="effort"]');
  effortTrigger.click();
  const subPop = h.doc.getElementById('ag-claude-model-subpop');
  assert.equal(subPop.getAttribute('data-open'), 'true');
  const xhRow = subPop.querySelector('[data-ag-cm-effort="XHigh"]');
  assert.ok(xhRow, 'XHigh option row exists');
  assert.equal(xhRow.textContent.includes('Extra'), true, 'displays Extra label');
  assert.equal(xhRow.textContent.includes('XHigh'), false, 'hides raw XHigh text');
  xhRow.click();
  assert.equal(selected().value, 'c-xh', 'selecting Extra commits underlying XHigh option');

  /* Re-opening reflects Extra on the main effort row too */
  btn.dispatchEvent(new h.window.Event('pointerdown', { bubbles: true, cancelable: true }));
  assert.match(pop.querySelector('[data-ag-cm-subtrigger="effort"]').textContent, /Extra/);
  assert.equal(h.doc.querySelectorAll('#ag-claude-model-popover').length, 1);
  h.close();
});

test('Enter opens + focuses menu, arrows move, Escape returns focus', { skip }, () => {
  const h = mount('');
  const { btn } = modelTrigger(h);
  btn.focus();
  const key = (target, k) => target.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  key(btn, 'Enter');
  const pop = h.doc.getElementById('ag-claude-model-popover');
  assert.equal(pop.getAttribute('data-open'), 'true');
  assert.ok(pop.contains(h.doc.activeElement), 'focus moved into the menu');
  const first = h.doc.activeElement;
  key(first, 'ArrowDown');
  assert.notEqual(h.doc.activeElement, first);
  key(h.doc.activeElement, 'Escape');
  assert.equal(pop.getAttribute('data-open'), 'false');
  assert.ok(pop.hasAttribute('inert'), 'closed menu leaves the tab order');
  assert.equal(h.doc.activeElement, btn);
  h.close();
});

test('feature switch off: model menu is not intercepted, checklists untouched', { skip }, () => {
  const h = mount(pane([ul(li('读代码', 'in_progress'), li('修复'))]), {
    modules: { claudeUxModelMenu: false }
  });
  const { btn } = modelTrigger(h);
  let native = 0;
  btn.addEventListener('click', () => native++);
  btn.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
  assert.equal(native, 1);
  assert.equal(h.doc.getElementById('ag-claude-model-popover'), null);
  assert.equal(h.doc.querySelectorAll('.ag-claude-todo-card').length, 0);
  h.close();
});

async function settle(h) {
  await h.microtasks();
  await new Promise((r) => setTimeout(r, 100));
  h.flushFrames();
}

test('inline undo & edit: expands in-bubble editor, previews modified files, toggles file revert, and resends via host', { skip }, async () => {
  const h = mount(`
    <div data-testid="user-input-step">
      <div class="max-w-[80%]">
        <div data-testid="user-message-bubble">
          <div data-testid="user-message-content">原始提问内容</div>
        </div>
      </div>
      <button type="button" data-testid="revert-button">撤回</button>
    </div>
    <div data-testid="agent-input-box"><div id="lex-root"></div></div>
  `);
  const revBtn = h.doc.querySelector('button[data-testid="revert-button"]');
  const lexRoot = h.doc.getElementById('lex-root');
  let submitted = false;
  let convOnlyVal = false;
  const stepHandler = {
    getRevertPreviews: async () => [{ fileUri: 'file:///repo/user/custom.js' }, { fileUri: 'file:///repo/user/custom.css' }],
    revertToIndex: async () => true
  };
  const revertPreviewState = {
    get conversationOnly() {
      return convOnlyVal;
    },
    conversationOnlyRevertEnabled: true,
    setConversationOnly(v) {
      convOnlyVal = v;
    },
    revert() {
      stepHandler.revertToIndex('11111111-2222-3333-4444-555555555555', 4);
    }
  };
  revBtn.__reactFiber$r = {
    memoizedProps: {
      revertState: { canRevert: true, revertPreviewState },
      cascadeId: '11111111-2222-3333-4444-555555555555',
      userStepIndex: 5,
      items: [{ chunk: { case: 'text', value: '原始提问内容' } }]
    },
    dependencies: {
      firstContext: {
        memoizedValue: {
          stepHandler,
          inputBoxRef: {
            current: {
              lexicalRef: { current: { getRootElement: () => lexRoot } },
              getMediaAttachments: () => [],
              submit: () => {
                submitted = true;
              }
            }
          }
        }
      }
    }
  };

  revBtn.click();
  await new Promise((r) => setTimeout(r, 30));
  const editor = h.doc.querySelector('.ag-claude-inline-editor');
  assert.ok(editor, 'in-bubble editor mounted');
  assert.equal(h.doc.querySelector('[data-testid="user-message-content"]').hidden, true, 'original bubble content hidden while editing');
  assert.match(editor.textContent, /custom\.js/, 'file revert preview chips rendered');

  const fileSwitch = editor.querySelector('[data-ag-revert-files-switch]');
  assert.equal(fileSwitch.getAttribute('aria-checked'), 'true');
  fileSwitch.click();
  assert.equal(convOnlyVal, true, 'file revert switch updates conversationOnly');

  const ta = editor.querySelector('.ag-claude-inline-textarea');
  ta.value = '修改后的新提问';
  ta.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  editor.querySelector('[data-ag-inline-send]').click();
  await new Promise((r) => setTimeout(r, 430));

  assert.equal(lexRoot.textContent, '修改后的新提问', 'edited prompt written to host composer');
  assert.equal(submitted, true, 'host submit() invoked after revert');
  assert.equal(h.doc.querySelector('.ag-claude-inline-editor'), null, 'inline editor cleaned up');
  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('sidebar folder status badges & top Recents: aggregates collapsed folders, sorts pending > running > recent, and navigates via router', { skip }, async () => {
  const h = mount(
    `
    <div class="sidebar-grand">
      <div class="sidebar-parent">
        <div data-testid="conversation-list-sidebar">
          <div>
            <div data-sidebar-section-drop-id="proj-a">
              <div class="group/header"><button type="button" data-testid="project-header" data-project-label="项目A" aria-expanded="false">项目A</button></div>
              <div data-testid="conversation-row-sidebar" class="agy-sidebar-row"><span class="truncate">排查终端状态栏渲染异常</span></div>
            </div>
            <div data-sidebar-section-drop-id="proj-b">
              <div class="group/header"><button type="button" data-testid="project-header" data-project-label="项目B" aria-expanded="true">项目B</button></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
    { modules: { claudeUxRecentSection: true, claudeUxHideSidebarProjects: false } }
  );
  let navigatedTo = null;
  const nowSec = Math.floor(Date.now() / 1000);
  const storeState = {
    trajectorySummaries: {
      summaries: {
        'conv-idle-unread': {
          annotations: { title: '排查终端状态栏渲染异常', lastUserViewTime: { seconds: nowSec - 600 } },
          lastModifiedTime: { seconds: nowSec - 60 },
          trajectoryMetadata: { projectId: 'proj-a' },
          status: 1
        },
        'conv-running': {
          annotations: { title: '正在后台编译' },
          lastModifiedTime: { seconds: nowSec - 300 },
          trajectoryMetadata: { projectId: 'proj-b' },
          status: 2
        },
        'conv-pending': {
          annotations: { title: '等待终端命令确认' },
          lastModifiedTime: { seconds: nowSec - 900 },
          trajectoryMetadata: { projectId: 'proj-a' },
          waitingSteps: [{ metadata: { toolCall: { name: 'run_command' } } }],
          status: 2
        },
        'conv-hidden-ocr': {
          summary: '你是高精度文档转录器。把这一页扫描件逐字转录为 Markdown：',
          lastModifiedTime: { seconds: nowSec - 180 },
          trajectoryMetadata: { projectId: 'proj-a', sourceMetadata: { hideFromConversationList: true } },
          status: 1
        },
        'conv-hidden-workflow': {
          summary: '后台批处理 workflow',
          lastModifiedTime: { seconds: nowSec - 120 },
          trajectoryMetadata: { projectId: 'proj-b', sourceMetadata: { hideFromConversationList: true } },
          status: 1
        },
        'conv-pinned': {
          annotations: { title: '已置顶高频会话', pinned: true },
          lastModifiedTime: { seconds: nowSec - 10 },
          trajectoryMetadata: { projectId: 'outside-of-project' },
          status: 1
        }
      }
    }
  };
  const sb = h.doc.querySelector('[data-testid="conversation-list-sidebar"]');
  sb.firstElementChild.__reactFiber$sb = {
    memoizedProps: {
      sidebarStore: { getState: () => storeState, subscribe: () => () => {} },
      sidebarRouter: {
        state: { location: { pathname: '/' } },
        navigate: (arg) => {
          navigatedTo = arg;
        }
      },
      sidebarGroups: [
        { id: 'proj-a', label: '项目A', conversationIds: ['conv-idle-unread', 'conv-pending', 'conv-hidden-ocr'] },
        { id: 'proj-b', label: '项目B', conversationIds: ['conv-running', 'conv-hidden-workflow'] }
      ]
    }
  };
  sb.appendChild(h.doc.createElement('span'));
  await settle(h);

  const hdrs = h.doc.querySelectorAll('button[data-testid="project-header"]');
  const badgesA = hdrs[0].parentElement.querySelectorAll('.ag-claude-folder-badge');
  const badgesB = hdrs[1].parentElement.querySelectorAll('.ag-claude-folder-badge');
  assert.equal(badgesA.length, 2, 'collapsed proj-a renders pending + unread badges');
  assert.equal(badgesA[0].getAttribute('data-kind'), 'pending');
  assert.equal(badgesA[1].getAttribute('data-kind'), 'unread');
  assert.equal(badgesA[1].textContent.trim(), '1', 'hidden hideFromConversationList sessions do not count as ghost unread');
  assert.equal(badgesB.length, 0, 'expanded proj-b suppresses folder badges');

  const recentRows = h.doc.querySelectorAll('#ag-claude-recent-section .ag-recent-row');
  assert.equal(recentRows.length, 3);
  assert.deepEqual(
    Array.from(recentRows).map((r) => r.getAttribute('data-ag-recent-id')),
    ['conv-pending', 'conv-running', 'conv-idle-unread'],
    'sorted by pending > running > recent and excludes hidden workflow & already-pinned sessions'
  );
  assert.equal(h.doc.documentElement.getAttribute('lang'), 'zh-CN', 'sets zh-CN root locale for CJK shaping & line-break rules');
  assert.equal(
    h.doc.querySelector('#ag-claude-recent-section .ag-recent-row:nth-child(3) .ag-recent-title').textContent,
    '排查终端状态栏渲染异常',
    'keeps raw title untouched so native CSS text-autospace provides uniform 1/8em spacing'
  );
  assert.equal(h.doc.querySelector('[data-testid="conversation-row-sidebar"] span.truncate').textContent, '排查终端状态栏渲染异常');
  assert.equal(h.doc.querySelectorAll('#ag-claude-recent-section .ag-recent-proj').length, 0, 'Variant A uses pure single-line rows');
  assert.match(recentRows[1].getAttribute('title') || '', /Project: 项目B/, 'hover title exposes project name in default English UI');

  /* Compact mode right-click supports Copy Conversation ID (with execCommand fallback when clipboard API is absent) */
  let fallbackCopied = '';
  h.doc.execCommand = (cmd) => {
    if (cmd === 'copy') {
      const active = h.doc.activeElement;
      fallbackCopied = active && typeof active.value === 'string' ? active.value : '';
      return Boolean(fallbackCopied);
    }
    return false;
  };
  recentRows[1].dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, altKey: true }));
  assert.equal(h.doc.getElementById('ag-recent-row-menu'), null, 'Alt+right-click preserves pass-through without opening custom menu');
  recentRows[1].dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 80 }));
  const compactMenu = h.doc.getElementById('ag-recent-row-menu');
  assert.ok(compactMenu, 'compact recent row right-click opens menu');
  assert.equal(compactMenu.querySelector('[data-ag-rm-act="rename"]'), null, 'compact mode omits inline rename item');
  const compactCopyBtn = compactMenu.querySelector('[data-ag-rm-act="copy-id"]');
  assert.ok(compactCopyBtn && !compactCopyBtn.disabled, 'copy-id stays enabled even without sidebar actionsCtx');
  assert.match(compactCopyBtn.textContent, /Copy Conversation ID/);
  compactCopyBtn.click();
  await h.microtasks();
  assert.equal(fallbackCopied, 'conv-running', 'fallback execCommand copies exact conversation ID');
  assert.equal(h.doc.getElementById('ag-recent-row-menu'), null, 'menu closes after copying ID');
  const compactToast = h.doc.getElementById('ag-projects-float-toast');
  assert.ok(compactToast && /Conversation ID copied/.test(compactToast.textContent), 'shows copied feedback toast');

  recentRows[1].click();
  assert.deepEqual(JSON.parse(JSON.stringify(navigatedTo)), { to: '/c/$cascadeId', params: { cascadeId: 'conv-running' } });
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.documentElement.hasAttribute('lang'), false, 'dispose restores original html lang state');
  h.close();
});

test('native Settings -> UI Enhancements panel: defaults to English and live-toggles Chinese UI localization with localStorage persistence', { skip }, async () => {
  const h = mount(
    `
    <div data-split-root="true">
      <div>
        <div data-testid="settings-sidebar">
          <div class="flex flex-col gap-0.5">
            <div class="group/nav-item"><button type="button" data-testid="settings-nav-item-General" class="bg-sidebar-secondary"><span>General</span></button></div>
            <div class="group/nav-item"><button type="button" data-testid="settings-nav-item-Appearance"><span>Appearance</span></button></div>
          </div>
          <div class="px-4 mt-2"><h2>Projects</h2></div>
          <div class="flex flex-col gap-0.5"><button>Demo Project</button></div>
          <div class="px-4 mt-2"><h2>Not in Project</h2></div>
          <div class="flex flex-col gap-0.5"><button>Conversations</button></div>
        </div>
      </div>
      <div>
        <div id="settings-right-host"><div id="native-general-pane">Native general content</div></div>
      </div>
    </div>
    <div id="step-stream-probe">
      <span id="p-compound">Explored file, edited files</span>
      <span id="p-count">Explored 3 files</span>
      <span id="p-active">Editing custom.js</span>
      <span id="p-runfor">Running for 4s</span>
      <span id="p-working">Working</span>
    </div>
  `,
      { dict: { General: '常规', Appearance: '外观', Working: '正在工作', 'Knowledge Work': '知识工作', 'Software Engineering': '软件工程' } }
  );
  await settle(h);

  const navBtn = h.doc.querySelector('button[data-testid="settings-nav-item-ClaudeUX"]');
  assert.ok(navBtn, 'UI Enhancements nav button injected into settings-sidebar');
  assert.equal(navBtn.textContent.trim(), 'UI Enhancements', 'defaults to English');
  assert.equal(h.doc.documentElement.getAttribute('data-ag-ux-lang'), 'en');
  assert.equal(h.doc.querySelector('button[data-testid="settings-nav-item-General"]').textContent.trim(), 'General');
  assert.equal(h.doc.getElementById('p-compound').textContent, 'Explored file, edited files');
  assert.equal(h.doc.getElementById('p-working').textContent, 'Working');
  navBtn.click();

  const rightHost = h.doc.getElementById('settings-right-host');
  const panel = h.doc.getElementById('ag-claude-ux-settings-panel');
  assert.equal(rightHost.getAttribute('data-ag-claude-settings-open'), 'true');
  assert.ok(panel && !panel.hidden, 'Anti-Claude settings panel visible');

  /* Toggle Chinese UI localization ON -> translates native UI & enhancement panel live */
  const i18nSwitch = panel.querySelector('[data-ag-cux-switch="i18n"]');
  assert.ok(i18nSwitch, 'Chinese UI localization switch rendered');
  assert.equal(i18nSwitch.getAttribute('aria-checked'), 'false', 'i18n switch off by default');
  i18nSwitch.click();
  assert.equal(h.doc.documentElement.getAttribute('data-ag-ux-lang'), 'zh');
  assert.equal(navBtn.textContent.trim(), '界面增强');
  assert.equal(h.doc.querySelector('button[data-testid="settings-nav-item-General"]').textContent.trim(), '常规');
  assert.equal(h.doc.querySelector('button[data-testid="settings-nav-item-Appearance"]').textContent.trim(), '外观');
  assert.equal(h.doc.getElementById('p-compound').textContent, '已探索文件、已编辑文件');
  assert.equal(h.doc.getElementById('p-count').textContent, '已探索 3 个文件');
  assert.equal(h.doc.getElementById('p-active').textContent, '正在编辑 custom.js');
  assert.equal(h.doc.getElementById('p-runfor').textContent, '已运行 4s');
  assert.equal(h.doc.getElementById('p-working').textContent, '正在工作');
  assert.match(panel.textContent, /中文界面汉化/);
  assert.match(h.window.localStorage.getItem('ag_claude_ux_modules_v1') || '', /"i18n":true/);

  /* Newly rendered React nodes (e.g. Knowledge Work / Software Engineering toggle) must translate synchronously in the microtask before Frame 0 paints (zero 40ms English flash) */
  const modeWrap = h.doc.createElement('div');
  modeWrap.innerHTML = '<button id="kw-btn"><span>Knowledge Work</span></button><button id="se-btn"><span>Software Engineering</span></button>';
  h.doc.body.appendChild(modeWrap);
  await Promise.resolve();
  assert.equal(h.doc.getElementById('kw-btn').textContent, '知识工作', 'translates newly mounted node in microtask before first paint');
  assert.equal(h.doc.getElementById('se-btn').textContent, '软件工程', 'translates sibling node in microtask before first paint');
  h.doc.getElementById('kw-btn').firstChild.firstChild.nodeValue = 'Knowledge Work';
  await Promise.resolve();
  assert.equal(h.doc.getElementById('kw-btn').textContent, '知识工作', 'translates characterData update in microtask before first paint');
  modeWrap.remove();

  /* Toggle Chinese UI localization back OFF -> restores native English UI & enhancement panel live */
  panel.querySelector('[data-ag-cux-switch="i18n"]').click();
  assert.equal(h.doc.documentElement.getAttribute('data-ag-ux-lang'), 'en');
  assert.equal(navBtn.textContent.trim(), 'UI Enhancements');
  assert.equal(h.doc.querySelector('button[data-testid="settings-nav-item-General"]').textContent.trim(), 'General');
  assert.equal(h.doc.querySelector('button[data-testid="settings-nav-item-Appearance"]').textContent.trim(), 'Appearance');
  assert.equal(h.doc.getElementById('p-compound').textContent, 'Explored file, edited files');
  assert.equal(h.doc.getElementById('p-count').textContent, 'Explored 3 files');
  assert.equal(h.doc.getElementById('p-active').textContent, 'Editing custom.js');
  assert.equal(h.doc.getElementById('p-runfor').textContent, 'Running for 4s');
  assert.equal(h.doc.getElementById('p-working').textContent, 'Working');
  assert.match(h.window.localStorage.getItem('ag_claude_ux_modules_v1') || '', /"i18n":false/);

  /* Verify Projects and Not in Project are grouped under collapsible "Stats / 统计" (3-level stepped tree) */
  const statsToggle = h.doc.getElementById('ag-settings-stats-toggle');
  const projH2 = [...h.doc.querySelectorAll('[data-testid="settings-sidebar"] h2')].find((el) => el.textContent.trim() === 'Projects');
  const notInProjH2 = [...h.doc.querySelectorAll('[data-testid="settings-sidebar"] h2')].find((el) => el.textContent.trim() === 'Not in Project');
  assert.ok(statsToggle, 'Stats collapsible header mounted in Settings sidebar');
  assert.equal(statsToggle.getAttribute('data-testid'), 'settings-nav-item-Stats', 'inherits native settings-nav-item testid for 1:1 row styling');
  assert.ok(projH2.parentElement.querySelector('.ag-settings-subhdr-chev'), 'Projects subheader mounts unified SVG chevron');
  assert.ok(notInProjH2.parentElement.querySelector('.ag-settings-subhdr-chev'), 'Not in Project subheader mounts unified SVG chevron');
  assert.equal(projH2.querySelector('.ag-settings-subhdr-chev'), null, 'chevron stays sibling of h2 so text walker stays clean');
  assert.equal(projH2.parentElement.getAttribute('data-ag-stats-hidden'), '1', 'Projects hidden while Stats collapsed');
  assert.equal(notInProjH2.parentElement.getAttribute('data-ag-stats-hidden'), '1', 'Not in Project hidden while Stats collapsed');

  statsToggle.click();
  assert.equal(projH2.parentElement.hasAttribute('data-ag-stats-hidden'), false, 'clicking Stats reveals Projects subheader');
  assert.equal(notInProjH2.parentElement.hasAttribute('data-ag-stats-hidden'), false, 'clicking Stats reveals Not in Project subheader');
  assert.equal(projH2.parentElement.nextElementSibling.getAttribute('data-ag-stats-hidden'), '1', 'specific project items remain collapsed until Projects clicked');

  projH2.parentElement.click();
  assert.equal(projH2.parentElement.nextElementSibling.hasAttribute('data-ag-stats-hidden'), false, 'clicking Projects expands specific project items');

  /* Verify 3-tier CJK Optical Font Scale selector (94.5% / 95% / 100%) in UI Enhancements */
  const scale945 = panel.querySelector('[data-ag-cux-cjk-scale="94.5"]');
  const scale95 = panel.querySelector('[data-ag-cux-cjk-scale="95"]');
  const scale100 = panel.querySelector('[data-ag-cux-cjk-scale="100"]');
  assert.ok(scale945 && scale95 && scale100, 'renders 94.5%, 95%, and 100% CJK font scale buttons');
  assert.equal(h.doc.documentElement.getAttribute('data-ag-cjk-scale'), '95', 'defaults to 95% CJK optical scale');
  assert.equal(scale95.getAttribute('aria-checked'), 'true');
  assert.equal(scale945.getAttribute('aria-checked'), 'false');

  scale945.click();
  assert.equal(h.doc.documentElement.getAttribute('data-ag-cjk-scale'), '94.5');
  assert.equal(scale945.getAttribute('aria-checked'), 'true');
  assert.equal(scale95.getAttribute('aria-checked'), 'false');
  assert.match(h.window.localStorage.getItem('ag_claude_ux_modules_v1') || '', /"cjkFontScale":"94\.5"/);

  scale100.click();
  assert.equal(h.doc.documentElement.getAttribute('data-ag-cjk-scale'), '100');
  assert.equal(scale100.getAttribute('aria-checked'), 'true');
  assert.equal(scale945.getAttribute('aria-checked'), 'false');
  assert.match(h.window.localStorage.getItem('ag_claude_ux_modules_v1') || '', /"cjkFontScale":"100"/);

  const projectsSwitch = panel.querySelector('[data-ag-cux-switch="claudeUxProjects"]');
  assert.equal(projectsSwitch.getAttribute('aria-checked'), 'true');
  projectsSwitch.click();
  assert.equal(projectsSwitch.getAttribute('aria-checked'), 'false');
  assert.match(h.window.localStorage.getItem('ag_claude_ux_modules_v1') || '', /"claudeUxProjects":false/);

  const hideProjSwitch = panel.querySelector('[data-ag-cux-switch="claudeUxHideSidebarProjects"]');
  assert.equal(hideProjSwitch.getAttribute('aria-checked'), 'true');
  hideProjSwitch.click();
  assert.equal(hideProjSwitch.getAttribute('aria-checked'), 'false');
  assert.match(h.window.localStorage.getItem('ag_claude_ux_modules_v1') || '', /"claudeUxHideSidebarProjects":false/);

  h.doc.querySelector('button[data-testid="settings-nav-item-General"]').click();
  assert.equal(rightHost.hasAttribute('data-ag-claude-settings-open'), false, 'clicking native nav item restores native settings pane');

  /* Closing and reopening Settings must mount collapsed Stats synchronously in the microtask (0-frame FOUC check) */
  const splitRootEl = h.doc.querySelector('[data-split-root="true"]');
  const savedHtml = splitRootEl.outerHTML;
  splitRootEl.remove();
  await Promise.resolve();
  const reopenHost = h.doc.createElement('div');
  reopenHost.innerHTML = savedHtml;
  const freshSplit = reopenHost.firstElementChild;
  freshSplit.querySelectorAll('#ag-claude-ux-settings-nav, #ag-settings-stats-wrap, .ag-settings-subhdr-chev').forEach((n) => n.remove());
  freshSplit.querySelectorAll('[data-ag-stats-hidden], [data-ag-stats-subhdr], [data-ag-stats-list]').forEach((n) => {
    n.removeAttribute('data-ag-stats-hidden');
    n.removeAttribute('data-ag-stats-subhdr');
    n.removeAttribute('data-ag-stats-list');
  });
  h.doc.body.appendChild(freshSplit);
  await Promise.resolve();
  const reopenedToggle = h.doc.getElementById('ag-settings-stats-toggle');
  const reopenedProj = [...h.doc.querySelectorAll('[data-testid="settings-sidebar"] h2')].find((el) => el.textContent.trim() === 'Projects');
  assert.ok(reopenedToggle, 'Stats button mounted in microtask before first paint');
  assert.equal(reopenedToggle.getAttribute('aria-expanded'), 'false', 'reopening Settings resets Stats to collapsed');
  assert.equal(reopenedProj.parentElement.getAttribute('data-ag-stats-hidden'), '1', 'Projects hidden before Frame 0 paint');
  assert.equal(reopenedProj.parentElement.nextElementSibling.getAttribute('data-ag-stats-hidden'), '1', 'project list hidden before Frame 0 paint');

  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.documentElement.hasAttribute('data-ag-cjk-scale'), false, 'dispose removes data-ag-cjk-scale');
  h.close();
});

test('metrics slimming: keeps outer TTFT pill, renders minimalist two-section popover with TTFT & tiered Cache %, and stays idempotent', { skip }, () => {
  const h = mount(pane([]));
  const { parseAndSlimMetricsPayload, cacheTierForRate } = h.window.__t;

  assert.equal(cacheTierForRate(95.3), 'high');
  assert.equal(cacheTierForRate(87.0), 'mid');
  assert.equal(cacheTierForRate(80.0), 'low');

  const mkPayload = ({ turns, cacheRate, sessCacheRate, hold = false }) => ({
    cascadeId: 'abcd-1234',
    hasData: true,
    inlineHtml:
      `<span>162 tok/s</span><span class="ag-sep">·</span><span>${hold ? 'Hold 1.8s' : 'TTFT 2.5s'}</span>` +
      '<span class="ag-sep">·</span><span>Ctx 45k/512k <span class="">(9%)</span></span>' +
      '<span class="ag-sep">·</span><span>Out 4.6k</span>' +
      '<span class="ag-sep">·</span><span class="ag-sub-badge">+2 sub</span>',
    tooltipHtml:
      `<div class="ag-tt-hdr">本轮最新调用 (Gen #6)</div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">生成速度</span><span class="ag-tt-val">${hold ? '端到端（含等待） 148.8 tok/s' : '流式 162.1 tok/s | 端到端（含等待） 148.8 tok/s'}</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">响应耗时</span><span class="ag-tt-val">${hold ? '等待 1.80s | 刷出 28.24s | 总计 30.04s' : 'TTFT 2.52s | 流式 28.24s | 总计 30.76s'}</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">当前上下文</span><span class="ag-tt-val">45,226 (新增 2,125 + 缓存 43,101, ${cacheRate}%)</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">本步输出量</span><span class="ag-tt-val">4,578 (思考链 3,064 + 正文/工具 1,514)</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">本轮合计 (6步)</span><span class="ag-tt-val">输出 11,365 (思考 5,964 + 响应 5,401) | 耗时 76.8s</span></div>` +
      `<div class="ag-tt-hdr ag-tt-sec">当前会话累计 (${turns} 轮提问 / 6 次有效调用)</div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">压缩水位线</span><span class="ag-tt-val">45k / 512k (9%) · 距压缩余 467k</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输入量</span><span class="ag-tt-val">新增 48k + 缓存读取 186k (命中率 ${sessCacheRate}%)</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">累计输出量</span><span class="ag-tt-val">总计 28k (思考链 12k + 正文/工具 16k)</span></div>`
  });

  const slim1 = parseAndSlimMetricsPayload(mkPayload({ turns: 1, cacheRate: '95.3', sessCacheRate: '79.6' }));
  assert.ok(slim1.inlineHtml.includes('TTFT 2.5s'), 'outer pill keeps TTFT');
  assert.equal(slim1.inlineHtml.includes('Cache'), false, 'outer pill does not replace TTFT with Cache');
  assert.equal(slim1.inlineHtml.includes('Ctx'), false);
  assert.equal(slim1.inlineHtml.includes('Out'), false);
  assert.equal(slim1.inlineHtml.includes('sub'), false);

  assert.ok(slim1.tooltipHtml.includes('class="ag-ux-tt"'));
  assert.ok(slim1.tooltipHtml.includes('This turn'));
  assert.ok(slim1.tooltipHtml.includes('TTFT') && slim1.tooltipHtml.includes('2.5s'));
  assert.ok(slim1.tooltipHtml.includes('1m 17s'));
  assert.ok(slim1.tooltipHtml.includes('11.4k'));
  assert.ok(slim1.tooltipHtml.includes('Session'));
  assert.ok(slim1.tooltipHtml.includes('data-cache-tier="high"'));
  assert.equal(slim1.tooltipHtml.includes('Gen #6'), false);
  assert.equal(slim1.tooltipHtml.includes('距压缩余'), false);
  assert.equal(slim1.tooltipHtml.includes('Total out'), false, 'turn 1 without subagent omits total output');

  const replayed = parseAndSlimMetricsPayload(slim1);
  assert.equal(replayed.inlineHtml, slim1.inlineHtml);
  assert.equal(replayed.tooltipHtml, slim1.tooltipHtml);

  const slimHold = parseAndSlimMetricsPayload(mkPayload({ turns: 3, cacheRate: '87.2', sessCacheRate: '82.1', hold: true }));
  assert.ok(slimHold.inlineHtml.includes('Hold 1.8s'), 'outer pill keeps Hold on buffered run');
  assert.ok(slimHold.tooltipHtml.includes('Hold') && slimHold.tooltipHtml.includes('1.8s'));
  assert.ok(slimHold.tooltipHtml.includes('data-cache-tier="mid"'));
  assert.ok(slimHold.tooltipHtml.includes('Total out') && slimHold.tooltipHtml.includes('28k'));

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('context ring & quota popover: adds inline compact button and immediately clears post-/compact 94% red state', { skip }, async () => {
  const html = `
    <section>
      <div data-testid="autoscroll-viewport" id="vp">
        <div data-testid="user-input-step"><div data-testid="user-message-content">帮我分析代码</div></div>
        <div data-testid="agent-response"><p>分析完毕。</p></div>
      </div>
      <div id="antigravity.agentSidePanelInputBox">
        <div class="flex min-w-0 flex-1 items-center">
          <div><button type="button" data-testid="model-selector-trigger">Gemini 4 Carbon High</button></div>
          <div id="ag-live-metrics-pill"></div>
        </div>
      </div>
      <div id="ag-live-metrics-tooltip"></div>
    </section>
  `;
  const h = mount(html);
  let submittedArgs = null;
  let simRunning = false;
  const ib = h.doc.getElementById('antigravity.agentSidePanelInputBox');
  ib.__reactFiber$t = {
    memoizedProps: {
      get isRunning() {
        return simRunning;
      },
      slashCommandItems: [
        {
          title: 'compact',
          info: {
            $typeName: 'exa.codeium_common_pb.SlashCommandInfo',
            name: 'compact',
            modelFacingText: '',
            type: 1,
            icon: 'collapse_all',
            displayName: '',
            logo: ''
          }
        }
      ],
      handleSubmit: async (items, media, clearEditor) => {
        submittedArgs = { items, media, clearEditor };
        simRunning = true;
      }
    }
  };

  h.window.__ag_render_metrics = function (payload) {
    h.window.__ag_last_metrics = payload;
  };
  h.window.__t.syncStepStream();
  await settle(h);

  const mkHighPayload = (ctxShort, pct, outShort) => ({
    cascadeId: 'abcd-1234',
    hasData: true,
    inlineHtml:
      `<span>49 tok/s</span><span class="ag-sep">·</span><span>TTFT 29.6s</span>` +
      `<span class="ag-sep">·</span><span>Ctx ${ctxShort}/512k <span class="ag-ctx-crit">(${pct}%)</span></span>` +
      `<span class="ag-sep">·</span><span>Out ${outShort}</span>`,
    tooltipHtml:
      `<div class="ag-tt-hdr">本轮最新调用 (Gen #804)</div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">生成速度</span><span class="ag-tt-val">流式 48.7 tok/s | 端到端（含等待） 27.9 tok/s</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">响应耗时</span><span class="ag-tt-val">TTFT 29.59s | 流式 39.61s | 总计 69.20s</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">当前上下文</span><span class="ag-tt-val">482,947 (新增 482,947 + 缓存 0, 0.0%)</span></div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">本步输出量</span><span class="ag-tt-val">1,931 (思考链 1,074 + 正文/工具 857)</span></div>` +
      `<div class="ag-tt-hdr ag-tt-sec">当前会话累计 (28 轮提问 / 804 次有效调用)</div>` +
      `<div class="ag-tt-row"><span class="ag-tt-lbl">压缩水位线</span><span class="ag-tt-val">${ctxShort} / 512k (${pct}%) · 距压缩余 29k</span></div>`
  });

  /* 1. High context before compact -> ring is red (crit), popover shows urgent ready compact button */
  h.window.__ag_render_metrics(mkHighPayload('483k', 94, '1.9k'));
  const ring = h.doc.getElementById('ag-claude-ctx-ring');
  assert.ok(ring, 'context ring mounted');
  assert.equal(ring.getAttribute('data-level'), 'crit');

  ring.click();
  const pop = h.doc.getElementById('ag-claude-quota-popover');
  assert.equal(pop.getAttribute('data-open'), 'true');
  const compactBtn = pop.querySelector('[data-ag-qp-compact]');
  assert.ok(compactBtn, 'compact button rendered next to 当前上下文');
  assert.equal(compactBtn.getAttribute('data-state'), 'ready');
  assert.equal(compactBtn.getAttribute('data-urgent'), 'crit');
  assert.equal(compactBtn.textContent.trim(), 'Compact');

  /* 2. Clicking compact dispatches native slashCommand:compact without clearing draft & enters compacting state */
  compactBtn.click();
  await h.microtasks();
  assert.ok(submittedArgs, 'invoked native handleSubmit');
  assert.equal(submittedArgs.items[0].chunk.value.scopeItem.case, 'slashCommand');
  assert.equal(submittedArgs.items[0].chunk.value.scopeItem.value.info.name, 'compact');
  assert.equal(ring.getAttribute('data-level'), 'normal', 'ring leaves red crit immediately on compacting');
  assert.equal(ring.getAttribute('data-compact-state'), 'compacting');
  assert.equal(pop.querySelector('[data-ag-qp-compact]').getAttribute('data-state'), 'compacting');
  assert.match(pop.textContent, /Compacting…/);

  /* 3a. /compact finishes (checkpoint without hydrated metadata.modelUsage), while daemon still pushes 481k/94% + Out 574 */
  const vp = h.doc.getElementById('vp');
  simRunning = false;
  vp.__reactFiber$t = {
    memoizedProps: {
      trajectorySlice: {
        conversationId: 'abcd-1234',
        stepsInSlice: [
          { type: 14, status: 3, step: { case: 'userInput', value: { userResponse: '帮我分析代码' } } },
          { type: 15, status: 3, step: { case: 'plannerResponse', value: { response: '分析完毕。' } } },
          { type: 14, status: 3, step: { case: 'userInput', value: { userResponse: '/compact ' } } },
          { type: 23, status: 3, step: { case: 'checkpoint', value: { modelSummarizationFailed: false } } }
        ]
      }
    }
  };
  h.window.__ag_render_metrics(mkHighPayload('481k', 94, '574'));
  await settle(h);

  assert.equal(h.window.__t.detectCompactStatus('abcd-1234'), 'compacted');
  assert.equal(ring.getAttribute('data-level'), 'normal', 'ring stays normal instead of stale 94% red');
  assert.equal(ring.getAttribute('data-compact-state'), 'compacted');
  assert.equal(pop.querySelector('[data-ag-qp-compact]').getAttribute('data-state'), 'compacted');
  assert.match(pop.textContent, /Compacted/);
  assert.equal(pop.textContent.includes('574'), false, 'must never misread prior Out 574 as compact summary');
  assert.equal(pop.textContent.includes('→ 摘要'), false);
  assert.match(pop.textContent, /Compacted · refreshes next turn/);

  /* 3b. checkpoint hydrates metadata.modelUsage -> displays real 5.2k / 512k (1%) */
  vp.__reactFiber$t.memoizedProps.trajectorySlice.stepsInSlice[3].metadata = {
    modelUsage: {
      inputTokens: '3531',
      cacheReadTokens: '478996',
      outputTokens: '5443',
      responseOutputTokens: '5178'
    }
  };
  h.window.__ag_render_metrics(mkHighPayload('481k', 94, '574'));
  await settle(h);

  assert.match(pop.textContent, /5\.2k \/ 512k/);
  assert.match(pop.textContent, /1%/);
  assert.equal(pop.textContent.includes('574'), false);
  assert.equal(pop.textContent.includes('~5%'), false);
  assert.match(h.window.__ag_last_metrics.tooltipHtml, /5\.2k \/ 512k/);
  assert.match(h.window.__ag_last_metrics.tooltipHtml, /was 483k/);
  assert.equal(h.window.__ag_last_metrics.tooltipHtml.includes('94%'), false);

  /* 3c. Bottom metrics pill CSS centering & centered tooltip positioning in narrow window mode */
  const customCss = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.match(
    customCss,
    /#ag-live-metrics-pill\[data-ag-row-mode="bottom"\][\s\S]*?justify-content:\s*center\s*!important/,
    'custom.css centers bottom-row metrics pill'
  );
  const pillEl = h.doc.getElementById('ag-live-metrics-pill');
  pillEl.setAttribute('data-ag-row-mode', 'bottom');
  const textEl = h.doc.createElement('span');
  textEl.id = 'ag-live-metrics-text';
  textEl.textContent = '110 tok/s · TTFT 10.9s';
  Object.defineProperty(textEl, 'offsetWidth', { value: 120, configurable: true });
  pillEl.getBoundingClientRect = () => ({ left: 40, top: 500, width: 420, height: 22, right: 460, bottom: 522 });
  textEl.getBoundingClientRect = () => ({ left: 190, top: 502, width: 120, height: 18, right: 310, bottom: 520 });
  pillEl.appendChild(textEl);
  const ttEl = h.doc.getElementById('ag-live-metrics-tooltip');
  ttEl.innerHTML = h.window.__ag_last_metrics.tooltipHtml;
  pillEl.dispatchEvent(new h.window.MouseEvent('mouseenter', { bubbles: true }));
  await h.microtasks();
  assert.equal(ttEl.style.left, '114px', 'tooltip centers horizontally over centered bottom text instead of flush-left pill edge');

  /* 4. Next user turn completes with fresh 35k (7%) metrics -> returns to live idle state & re-enables button */
  vp.__reactFiber$t.memoizedProps.trajectorySlice.stepsInSlice.push(
    { type: 14, status: 3, step: { case: 'userInput', value: { userResponse: '继续下一步' } } },
    { type: 15, status: 3, step: { case: 'plannerResponse', value: { response: '好的。' } } }
  );
  h.window.__ag_render_metrics(mkHighPayload('35k', 7, '1k'));
  await settle(h);

  assert.equal(h.window.__t.detectCompactStatus('abcd-1234'), 'idle');
  assert.equal(ring.hasAttribute('data-compact-state'), false);
  assert.equal(ring.getAttribute('data-level'), 'normal');
  assert.equal(pop.querySelector('[data-ag-qp-compact]').getAttribute('data-state'), 'ready');
  assert.match(pop.textContent, /35k \/ 512k · Out 1k/);

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('inline pill CJK hygiene & fractional sub-1 tok/s metrics formatting', { skip }, async () => {
  const html = `
    <section>
      <div data-testid="autoscroll-viewport" id="vp">
        <div data-testid="agent-response">
          <div data-testid="planner-response-text" class="select-text">
            <p id="p1">第 24、25 张截图（ <bdi class="context-scope-mention"><button class="inline-pill">a.png</button></bdi> 、 <bdi class="context-scope-mention"><button class="inline-pill">b.png</button></bdi> ）：改成 <code>Extra</code> ，发布 <code>v2.3.4</code> 。</p>
            ${ul(li('改成 Extra', 'completed'), li('跑全量单测', 'completed'), li('推送 GitHub', 'completed'))}
          </div>
        </div>
        <div data-testid="agent-response">
          <div data-testid="planner-response-text">
            ${ul(li('普通完成一', 'completed'), li('普通完成二', 'completed'), li('普通完成三', 'completed'))}
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox"></div>
    </section>
  `;
  const h = mount(html);
  const vp = h.doc.getElementById('vp');
  vp.__reactFiber$t = {
    memoizedProps: {
      trajectorySlice: {
        stepsInSlice: [
          { step: { case: 'plannerResponse', value: { response: '推进第二步。<!-- todo:2/3 -->' } } },
          { step: { case: 'plannerResponse', value: { response: '推进第三步。<!-- todo:3/3 -->' } } },
          {
            step: {
              case: 'plannerResponse',
              value: { response: '- [x] 改成 Extra\n- [x] 跑全量单测\n- [x] 推送 GitHub' }
            }
          }
        ]
      }
    }
  };
  h.window.__t.syncStepStream();
  await settle(h);

  /* 1. Inline code & file pill boundary spaces stripped + U+2060 Word Joiner attached to CJK punctuation */
  const p1 = h.doc.getElementById('p1');
  const bdis = p1.querySelectorAll('bdi.context-scope-mention');
  const codes = p1.querySelectorAll('code');
  assert.equal(bdis[0].previousSibling.nodeValue, '第 24、25 张截图（\u2060');
  assert.equal(bdis[0].nextSibling.nodeValue, '\u2060、');
  assert.equal(bdis[1].nextSibling.nodeValue, '\u2060）：改成');
  assert.equal(codes[0].nextSibling.nodeValue, '\u2060，发布');
  assert.equal(codes[1].nextSibling.nodeValue, '\u2060。');

  /* 2. Checklists stay completely native now that TodoWrite card is retired */
  assert.equal(h.doc.querySelectorAll('.ag-claude-todo-card').length, 0);
  for (const listEl of h.doc.querySelectorAll('ul.contains-task-list')) {
    assert.equal(listEl.hasAttribute('data-ag-todo-merged'), false);
  }

  /* 3. Fractional 0.3 tok/s + Hold >= 60s formatted cleanly instead of "0 tok/s · Hold 264.5s" */
  const slim = h.window.__t.parseAndSlimMetricsPayload({
    cascadeId: 'abcd-1234',
    hasData: true,
    inlineHtml:
      '<span>0 tok/s</span><span class="ag-sep">·</span><span>Hold 264.5s</span>' +
      '<span class="ag-sep">·</span><span>Ctx 225k/512k <span>(44%)</span></span><span class="ag-sep">·</span><span>Out 75</span>',
    tooltipHtml:
      '<div class="ag-tt-hdr">本轮最新调用 (Gen #40)</div>' +
      '<div class="ag-tt-row"><span class="ag-tt-lbl">生成速度</span><span class="ag-tt-val">端到端（含等待） 0.3 tok/s</span></div>' +
      '<div class="ag-tt-row"><span class="ag-tt-lbl">响应耗时</span><span class="ag-tt-val">等待 264.51s | 刷出 0.41s | 总计 264.91s</span></div>' +
      '<div class="ag-tt-row"><span class="ag-tt-lbl">压缩水位线</span><span class="ag-tt-val">225k / 512k (44%) · 距压缩余 287k</span></div>'
  });
  assert.match(slim.inlineHtml, /0\.3 tok\/s/);
  assert.match(slim.inlineHtml, /Hold 4m 25s/);
  assert.equal(slim.inlineHtml.includes('>0 tok/s<'), false);
  assert.match(slim.tooltipHtml, /0\.3 tok\/s/);

  /* 4. dispose() restores exact original text nodes */
  h.cleanups.forEach((fn) => fn());
  assert.equal(bdis[0].previousSibling.nodeValue, '第 24、25 张截图（ ');
  assert.equal(bdis[0].nextSibling.nodeValue, ' 、 ');
  assert.equal(codes[0].nextSibling.nodeValue, ' ，发布 ');
  h.close();
});

test('dictation editor isolation, ask-question icon removal & Orchestrator model pass-through', { skip }, async () => {
  const customCss = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  const configJson = JSON.parse(fs.readFileSync(path.join(REPO, 'user', 'config.json'), 'utf8'));
  const i18nOverride = JSON.parse(fs.readFileSync(path.join(REPO, 'user', 'i18n.override.json'), 'utf8'));

  /* 1. Editable Lexical / textarea / input blocks isolate from @font-face size-adjust and force no-autospace + space-all */
  assert.match(customCss, /--font-editor-sans:/);
  assert.match(
    customCss,
    /\[data-lexical-editor="true"\][\s\S]*?font-family:\s*var\(--font-editor-sans\)\s*!important[\s\S]*?text-autospace:\s*no-autospace\s*!important[\s\S]*?text-spacing-trim:\s*space-all\s*!important/
  );
  assert.match(customCss, /\[data-testid="ask-question-header-icon"\]\s*\{\s*display:\s*none\s*!important;\s*\}/);

  /* 2. i18n config & override protect all Orchestrator model names */
  const ex = configJson.selectors && configJson.selectors.excludeI18n;
  for (const sel of [
    '[data-testid="model-selector-trigger"]',
    '[data-ag-i18n-ignore="1"]',
    '#ag-claude-model-popover',
    '#ag-claude-model-subpop'
  ]) {
    assert.ok(ex.includes(sel), `excludeI18n contains ${sel}`);
  }
  assert.equal(i18nOverride['Orchestrator (Neon)'], 'Orchestrator (Neon)');

  /* 3. syncModelTriggerDisplay restores accidentally translated Orchestrator text and maps XHigh -> Extra */
  const html = `
    <section>
      <div id="antigravity.agentSidePanelInputBox">
        <button type="button" data-testid="model-selector-trigger"><span>编排器 (Neon)</span></button>
      </div>
    </section>
  `;
  const h = mount(html);
  h.window.__t.syncStepStream();
  await settle(h);
  const btn = h.doc.querySelector('button[data-testid="model-selector-trigger"]');
  assert.equal(btn.getAttribute('data-ag-i18n-ignore'), '1');
  assert.equal(btn.textContent.trim(), 'Orchestrator (Neon)');

  btn.querySelector('span').textContent = 'Gemini 4 Carbon Extra High';
  h.window.__t.syncStepStream();
  assert.equal(btn.textContent.trim(), 'Gemini 4 Carbon Extra');

  /* 4. Primary list places Gemini 4 Neon above Argon (5 items) and omits Orch abbreviation on 更多模型 */
  btn.__reactFiber$m = {
    memoizedProps: {
      selectedModel: { label: 'Orchestrator (Neon)', value: 'orch-neon' },
      setSelectedModel: () => {},
      modelOptions: [
        { label: 'Gemini 4 Carbon (High)', value: 'c-h' },
        { label: 'Gemini 4 Argon (High)', value: 'a-h' },
        { label: 'Gemini 4 Hydrogen (High)', value: 'h-h' },
        { label: 'Gemini 3.8 Flash', value: 'f' },
        { label: 'Gemini 4 Neon (High)', value: 'n-h' },
        { label: 'Orchestrator (Neon)', value: 'orch-neon' },
        { label: 'Claude Opus 5.5', value: 'opus' }
      ]
    }
  };
  btn.dispatchEvent(new h.window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
  const mainPop = h.doc.getElementById('ag-claude-model-popover');
  const primaryNames = [...mainPop.querySelectorAll('[data-ag-cm-family]')].map((el) =>
    el.getAttribute('data-ag-cm-family')
  );
  assert.deepEqual(primaryNames, [
    'Gemini 4 Carbon',
    'Gemini 4 Neon',
    'Gemini 4 Argon',
    'Gemini 4 Hydrogen',
    'Gemini 3.8 Flash'
  ]);
  const moreRow = mainPop.querySelector('[data-ag-cm-subtrigger="more"]');
  assert.ok(moreRow && moreRow.querySelector('.ag-cm-dot'), 'blue dot marks active model inside 更多模型');
  assert.equal(moreRow.textContent.includes('Orch'), false, 'no abbreviated label shown on 更多模型 row');

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('answered ask_question card hides speech-bubble ? icon and running timer stays live while drafting in composer', { skip }, async () => {
  const css = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.match(css, /\.rounded-xl\.border\s*>\s*div\.border-b\s*>\s*svg:has\(>\s*path\[d\^="M477\.92-295\.77"\]\)/);

  /* Active turn with `<h6>Agent working</h6>` but NO `input-cancel-button` (user drafting a queued message mid-turn) */
  const html = `
    <section>
      <div data-testid="agent-response">
        <h6 class="sr-only">Agent working</h6>
        <button data-testid="tool-group-collapsible" aria-expanded="false"><span title="Running command">Running command</span><svg></svg></button>
      </div>
      <div id="antigravity.agentSidePanelInputBox">
        <button type="button" data-testid="input-send-button">Send</button>
      </div>
    </section>
  `;
  const h = mount(html);
  h.window.__t.syncStepStream();
  await settle(h);

  assert.ok(h.doc.querySelector('.ag-orbit-dots'), 'running indicator stays active when composer swaps cancel button for send button');

  /* Localized Chinese heading (`Agent 正在执行`) also keeps indicator live */
  const h6 = h.doc.querySelector('[data-testid="agent-response"] > h6');
  h6.textContent = 'Agent 正在执行';
  h.window.__t.syncStepStream();
  assert.ok(h.doc.querySelector('.ag-orbit-dots'), 'localized Agent 正在执行 keeps running indicator live');

  /* Once the turn finishes/cancels (`Agent said`), indicator clears */
  h6.textContent = 'Agent said';
  h.window.__t.syncStepStream();
  assert.equal(h.doc.querySelector('.ag-orbit-dots'), null, 'indicator clears once heading switches to Agent said');

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('Home composer with top project/location bar mounts context ring beside model picker, not top row', { skip }, async () => {
  const html = `
    <div id="antigravity.agentSidePanelInputBox">
      <div id="home-top-row" class="flex min-w-0 flex-1 items-center">
        <div><button type="button" data-testid="project-selector-trigger">Project</button></div>
        <div><button type="button" data-testid="location-selector-trigger">Local</button></div>
      </div>
      <div id="home-bottom-row" class="flex min-w-0 flex-1 items-center">
        <button type="button">+</button>
        <div id="model-wrap"><button type="button" data-testid="model-selector-trigger">Gemini 4 Neon High</button></div>
      </div>
    </div>
  `;
  const h = mount(html);
  h.window.__t.syncStepStream();
  await settle(h);
  const ring = h.doc.getElementById('ag-claude-ctx-ring');
  assert.ok(ring, 'context ring mounted on Home composer');
  assert.equal(ring.parentElement.id, 'home-bottom-row', 'ring mounts in bottom toolbar, not top project row');
  assert.equal(ring.previousElementSibling.id, 'model-wrap', 'ring sits immediately after model selector wrapper');
  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('quota popover: refreshes userTier after account switch and preserves specific Gemini model group names', { skip }, async () => {
  const html = `
    <div id="antigravity.agentSidePanelInputBox">
      <div class="flex min-w-0 flex-1 items-center">
        <div><button type="button" data-testid="model-selector-trigger">Gemini 4 Argon High</button></div>
      </div>
    </div>
  `;
  const h = mount(html);
  const ib = h.doc.getElementById('antigravity.agentSidePanelInputBox');
  let activeTier = { id: 'g1-ultra-tier', name: 'Google AI Ultra' };
  let activeEmail = 'ultra@example.com';
  let activeGroups = [
    { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.9 }] },
    { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 1 }] }
  ];
  let fetchCount = 0;
  const fetchArgs = [];
  ib.__reactFiber$q = {
    dependencies: {
      firstContext: {
        memoizedValue: {
          retrieveUserQuotaSummary: async (req, _opts) => {
            fetchCount += 1;
            fetchArgs.push(req);
            return { groups: activeGroups };
          },
          get userStatus() {
            return { email: activeEmail, userTier: activeTier };
          }
        }
      }
    }
  };

  h.window.__t.syncStepStream();
  await settle(h);
  const ring = h.doc.getElementById('ag-claude-ctx-ring');
  ring.click();
  await h.microtasks();

  const pop = h.doc.getElementById('ag-claude-quota-popover');
  assert.match(pop.querySelector('.ag-qp-tier').textContent, /Ultra/, 'shows initial Ultra tier');
  assert.deepEqual(
    [...pop.querySelectorAll('.ag-qp-tab')].map((b) => b.textContent.trim()),
    ['Gemini', 'Claude / GPT']
  );

  /* Switch account in-place from Ultra to Pro with a dedicated Gemini 4 Argon quota group */
  ring.click(); // close
  activeTier = { id: 'g1-pro-tier', name: 'Google AI Pro' };
  activeEmail = 'pro@example.com';
  activeGroups = [
    { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 1 }] },
    { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 1 }] },
    { displayName: 'Gemini 4 Argon', buckets: [{ window: 'weekly', remainingFraction: 0.7 }] }
  ];

  ring.click(); // reopen on new account
  assert.equal(pop.getAttribute('data-loading-hold'), 'true', 'holds visibility until uncached account quota resolves');
  assert.doesNotMatch(pop.textContent, /No plan usage data available|暂无可用套餐限额数据/, 'never flashes empty state before RPC returns');
  await h.microtasks();
  assert.equal(pop.hasAttribute('data-loading-hold'), false, 'releases loading hold immediately when RPC resolves');
  assert.match(pop.querySelector('.ag-qp-tier').textContent, /Pro/, 'updates tier immediately to Pro on account switch');
  assert.doesNotMatch(pop.querySelector('.ag-qp-tier').textContent, /Ultra/, 'no stale Ultra tier');
  assert.ok(fetchCount >= 2, 'account switch invalidates stale quota cache and refetches');
  assert.equal(fetchArgs[fetchArgs.length - 1]?.forceRefresh, true, 'passes protobuf { forceRefresh: true } to raw RPC client');
  assert.deepEqual(
    [...pop.querySelectorAll('.ag-qp-tab')].map((b) => b.textContent.trim()),
    ['Gemini', 'Claude / GPT', 'Gemini 4 Argon'],
    'specific Gemini model group keeps its distinct name instead of duplicating Gemini'
  );
  const activeTab = pop.querySelector('.ag-qp-tab[data-active="true"]');
  assert.equal(activeTab.textContent.trim(), 'Gemini 4 Argon', 'selects dedicated Argon tab when Gemini 4 Argon is active');
  assert.match(h.window.localStorage.getItem('ag_claude_ux_quota_cache_v1') || '', /Gemini 4 Argon/, 'persists SWR quota snapshot for 0ms next-boot open');

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('projects workspace: 3-level Claude Projects flow (grid -> detail page with project chats & right Instructions/Context card -> chat navigation)', { skip }, async () => {
  const html = `
    <div class="bg-sidebar">
      <div class="flex flex-col gap-1.5">
        <a data-testid="new-conversation-button" href="/">New chat</a>
        <button data-testid="automations-button" class="agy-button">Automations</button>
        <a href="/customizations" class="agy-button">Skills &amp; Customizations</a>
      </div>
      <div data-testid="conversation-list-sidebar">
        <div class="w-full relative" style="height: 220px;">
          <div data-index="0" style="position: sticky; top: 0px;"><div data-testid="section-header">Pinned</div></div>
          <div data-index="1" style="position: absolute; transform: translateY(24px);"><div data-testid="conversation-row-sidebar">Pinned chat</div></div>
          <div data-index="2" style="position: absolute; transform: translateY(57px);"></div>
          <div data-index="3" style="position: absolute; transform: translateY(73px);"><div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div></div>
          <div data-index="4" style="position: absolute; transform: translateY(97px);"></div>
          <div data-index="5" style="position: absolute; transform: translateY(113px);"><div data-testid="section-header">Conversations</div></div>
          <div data-index="6" style="position: absolute; transform: translateY(137px);"><div data-testid="conversation-row-sidebar">Regular chat</div></div>
        </div>
      </div>
      <div data-testid="project-header" data-project-label="Quotation">Quotation</div>
    </div>
  `;
  const h = mount(html);
  const navigated = [];
  const storeState = {
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', modelOrAlias: { choice: { case: 'model', value: 1532 } } },
          { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', modelOrAlias: { choice: { case: 'model', value: 1535 } } },
          { label: 'Gemini 4 Argon (High)', modelId: 'gemini-4-argon-high', modelOrAlias: { choice: { case: 'model', value: 1417 } } }
        ]
      }
    },
    modelSelection: {
      default: { model: 1535 }
    },
    sidebarProjects: {
      projects: [
        { id: 'p-1', name: 'Quotation', folderUris: ['file:///Users/demo/Documents/Quotation'] },
        { id: 'p-2', name: 'Legal Notes', folderUris: ['file:///Users/demo/Documents/Legal'] },
        { id: 'default-cli-project', name: 'CLI Project', folderUris: [] }
      ]
    },
    trajectorySummaries: {
      summaries: {
        'c-101': {
          projectId: 'p-1',
          summary: 'Switchgear BOM pricing',
          lastModifiedTime: { seconds: Math.floor(Date.now() / 1000) - 300 },
          annotations: { title: 'Switchgear BOM pricing' }
        },
        'c-102': {
          projectId: 'p-2',
          summary: 'Contract review',
          lastModifiedTime: { seconds: Math.floor(Date.now() / 1000) - 600 },
          annotations: { title: 'Contract review' }
        }
      },
      indexes: {
        byProject: { 'p-1': ['c-101'], 'p-2': ['c-102'] }
      }
    }
  };
  const hdr = h.doc.querySelector('[data-testid="project-header"]');
  const sb = h.doc.querySelector('[data-testid="conversation-list-sidebar"]');
  const dispatched = [];
  const mockStore = {
    getState: () => storeState,
    subscribe: () => () => {},
    dispatch: (act) => dispatched.push(act)
  };
  const mockRouter = {
    state: { location: { pathname: '/c/old-chat', search: { project: 'outside-of-project' } } },
    navigate: (opts) => {
      navigated.push(opts);
      if (opts && opts.to === '/') {
        mockRouter.state.location = { pathname: '/', search: opts.search || {} };
      }
    }
  };
  const fiberNode = {
    memoizedProps: {
      sidebarStore: mockStore,
      sidebarRouter: mockRouter
    },
    dependencies: {
      firstContext: {
        memoizedValue: {
          store: mockStore
        }
      }
    }
  };
  hdr.__reactFiber$p = fiberNode;
  sb.__reactFiber$p = fiberNode;

  let savedPayload = null;
  let savedScheduledPayload = null;
  const mockState = {
    instructions: 'Always output prices in CNY.',
    files: [{ name: 'price.md', relPath: '.anti-claude/files/price.md', size: 512, sizeText: '512 B', inlined: true }],
    extraFolders: [],
    scheduledTasks: []
  };
  h.window.__agProjectCall = async (action, payload) => {
    if (action === 'listContexts') {
      return {
        ok: true,
        contexts: {
          '/Users/demo/Documents/Quotation': {
            ok: true,
            dirPath: '/Users/demo/Documents/Quotation',
            ...mockState,
            hasOtherAgentsMd: false,
            lastModifiedMs: Date.now()
          }
        }
      };
    }
    if (action === 'readContext') {
      return {
        ok: true,
        dirPath: payload.dirPath,
        ...mockState,
        hasOtherAgentsMd: false,
        lastModifiedMs: Date.now()
      };
    }
    if (action === 'pickFolder') {
      return { ok: true, canceled: false, folderPath: '/Volumes/Docs/Reference/Guide', name: 'Guide' };
    }
    if (action === 'saveContext') {
      savedPayload = payload;
      mockState.instructions = payload.instructions;
      mockState.extraFolders = payload.extraFolders || [];
      return {
        ok: true,
        dirPath: payload.dirPath,
        ...mockState,
        hasOtherAgentsMd: false,
        lastModifiedMs: Date.now()
      };
    }
    if (action === 'saveScheduledTask') {
      savedScheduledPayload = payload;
      const t = { ...payload.task, id: 'ac-daily-briefing-1', sidecarId: payload.task.frequency !== 'manual' ? 'ac-daily-briefing-1' : '', syncedSidecar: payload.task.frequency !== 'manual' };
      mockState.scheduledTasks = [t];
      return {
        ok: true,
        dirPath: payload.dirPath,
        ...mockState,
        hasOtherAgentsMd: false,
        lastModifiedMs: Date.now()
      };
    }
    return { ok: false };
  };

  h.window.__t.syncStepStream();
  await settle(h);

  /* 1. Verify placement directly below Skills & Customizations */
  const skillsLink = h.doc.querySelector('a[href="/customizations"]');
  const projBtn = h.doc.getElementById('ag-claude-projects-nav-btn');
  assert.ok(projBtn, 'Projects nav button mounted');
  assert.equal(skillsLink.nextElementSibling, projBtn, 'Projects nav sits directly after Skills & Customizations');
  assert.ok(projBtn.querySelector('svg path[d*="M5.25 2.75"]'), 'renders Claude stacked-box SVG icon');

  /* 1b. Verify unified Claude-style sidebar: native Projects & standalone Conversations hidden, Pinned kept to exact height, unified Recents mixes all project & standalone chats below */
  const sbList = h.doc.querySelector('[data-testid="conversation-list-sidebar"] > div');
  assert.equal(sb.getAttribute('data-ag-sb-unified'), 'pinned', 'keeps Pinned slice visible with exact height');
  assert.equal(sb.style.getPropertyValue('--ag-sb-pinned-height'), '73px', 'measures exact 73px Pinned height');
  assert.equal(sbList.querySelector('[data-index="0"]').hasAttribute('data-ag-sb-hide-proj'), false, 'Pinned header stays visible');
  assert.equal(sbList.querySelector('[data-index="1"]').hasAttribute('data-ag-sb-hide-proj'), false, 'Pinned row stays visible');
  assert.equal(sbList.querySelector('[data-index="3"]').getAttribute('data-ag-sb-hide-proj'), '1', 'native sidebar Projects header hidden');
  assert.equal(sbList.querySelector('[data-index="4"]').getAttribute('data-ag-sb-hide-proj'), '1', 'native sidebar Projects spacer hidden');
  assert.equal(sbList.querySelector('[data-index="5"]').getAttribute('data-ag-sb-hide-proj'), '1', 'native standalone Conversations header hidden');
  assert.equal(sbList.querySelector('[data-index="6"]').getAttribute('data-ag-sb-hide-proj'), '1', 'native standalone Conversations rows hidden');
  const unifiedSec = h.doc.getElementById('ag-claude-recent-section');
  assert.ok(unifiedSec, 'unified Recents section mounted below Pinned');
  assert.equal(unifiedSec.getAttribute('data-mode'), 'unified');
  assert.equal(sb.nextElementSibling, unifiedSec, 'unified Recents sits directly after Pinned container');
  const unifiedRows = [...unifiedSec.querySelectorAll('.ag-recent-row')];
  assert.equal(unifiedRows.length, 2, 'unified Recents surfaces project conversations directly in sidebar');
  assert.deepEqual(
    unifiedRows.map((r) => r.getAttribute('data-ag-recent-id')),
    ['c-101', 'c-102'],
    'sorted newest-first across projects'
  );
  assert.match(unifiedRows[0].getAttribute('title') || '', /Project: Quotation/, 'row tooltip exposes owning project name');

  /* 2. Level 1: Clicking opens Projects card grid (including CLI Project) */
  projBtn.click();
  await h.microtasks();
  const view = h.doc.getElementById('ag-claude-projects-view');
  assert.equal(view.getAttribute('data-open'), 'true');
  const cards = [...view.querySelectorAll('.ag-proj-card')];
  assert.equal(cards.length, 3, 'renders the 2 local projects plus CLI Project');
  assert.match(cards[0].textContent, /Quotation/);
  assert.ok(cards.some((c) => /CLI Project/.test(c.textContent)), 'CLI Project included in Projects workspace');

  /* 3. Level 2: Clicking a card navigates into the Project Detail Page with composer, Recents & Instructions/Context card */
  cards[0].click();
  await h.microtasks();
  assert.equal(view.querySelector('.ag-pd-crumb-cur').textContent.trim(), 'Quotation');
  assert.ok(view.querySelector('#ag-pd-composer-input'), 'project quick-start composer rendered');
  const chatRows = [...view.querySelectorAll('.ag-pd-chat-row')];
  assert.equal(chatRows.length, 1, 'lists only conversations belonging to Quotation');
  assert.match(chatRows[0].textContent, /Switchgear BOM pricing/);
  assert.match(view.querySelector('.ag-pd-sidecard').textContent, /Always output prices in CNY/);
  assert.match(view.querySelector('.ag-pd-sidecard').textContent, /price\.md/);

  /* 4. Editing Instructions from the right-hand card saves via local RPC bridge */
  view.querySelector('[data-ag-pd-edit-inst]').click();
  await h.microtasks();
  const modal = h.doc.getElementById('ag-claude-project-modal');
  assert.ok(modal, 'instructions editor modal opened');
  const ta = modal.querySelector('#ag-pm-instructions');
  ta.value = 'Always output prices in CNY with tax breakdown.';
  ta.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  modal.querySelector('[data-ag-pm-save]').click();
  await h.microtasks();
  assert.ok(savedPayload, 'saveContext RPC invoked');
  assert.equal(savedPayload.instructions, 'Always output prices in CNY with tax breakdown.');
  assert.equal(h.doc.getElementById('ag-claude-project-modal'), null, 'modal closes cleanly after save');

  /* 4b. Adding an extra local folder from the composer dropdown persists it in extraFolders & switches active folder */
  view.querySelector('[data-ag-pd-folder-toggle]').click();
  const folderMenu = view.querySelector('[data-ag-pd-folder-menu]');
  assert.ok(folderMenu, 'folder picker dropdown opened');
  folderMenu.querySelector('[data-ag-pd-add-folder]').click();
  await h.microtasks();
  await h.microtasks();
  assert.equal(savedPayload.extraFolders.length, 1, 'extra folder persisted via saveContext');
  assert.equal(savedPayload.extraFolders[0].absPath, '/Volumes/Docs/Reference/Guide');
  assert.match(view.querySelector('[data-ag-pd-folder-toggle]').textContent, /Guide/, 'active folder trigger reflects newly added folder');

  /* 4c. Right-hand Scheduled section opens Claude-style Create scheduled task modal and saves recurring task */
  const schedAddBtn = view.querySelector('[data-ag-pd-add-sched]');
  assert.ok(schedAddBtn, 'Scheduled + button mounted in right card');
  schedAddBtn.click();
  await h.microtasks();
  const schedModal = h.doc.getElementById('ag-claude-project-modal');
  assert.ok(schedModal, 'Create scheduled task modal opened');
  assert.equal(schedModal.querySelector('[data-ag-sched-save]').disabled, true, 'Save disabled until required fields filled');
  const setVal = (sel, val, ev = 'input') => {
    const el = schedModal.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new h.window.Event(ev, { bubbles: true }));
  };
  setVal('#ag-sched-name', 'daily-briefing');
  setVal('#ag-sched-desc', 'Summarize quote updates');
  setVal('#ag-sched-instructions', 'Check latest BOM prices and produce daily report.');
  setVal('#ag-sched-freq', 'daily', 'change');
  await h.microtasks();
  const saveSchedBtn = h.doc.getElementById('ag-claude-project-modal').querySelector('[data-ag-sched-save]');
  assert.equal(saveSchedBtn.disabled, false, 'Save enabled once required fields are filled');
  saveSchedBtn.click();
  await h.microtasks();
  await h.microtasks();
  assert.ok(savedScheduledPayload, 'saveScheduledTask RPC invoked');
  assert.equal(savedScheduledPayload.task.name, 'daily-briefing');
  assert.equal(savedScheduledPayload.task.frequency, 'daily');
  assert.equal(h.doc.getElementById('ag-claude-project-modal'), null, 'scheduled modal closes cleanly after save');
  assert.match(view.querySelector('[data-ag-pd-sched-sec]').textContent, /daily-briefing/, 'saved scheduled task rendered in right Scheduled section');
  assert.ok(view.querySelector('[data-ag-pd-run-sched]'), 'Run now button rendered for scheduled task');

  /* 4d. Submitting a prompt from Project Detail composer dispatches official project-binding actions & navigates with search.project */
  const compInput = view.querySelector('#ag-pd-composer-input');
  const pdModelBtn = view.querySelector('#ag-pd-model-btn');
  assert.ok(pdModelBtn, 'interactive model selector button rendered in project composer');
  assert.match(pdModelBtn.textContent, /Gemini 4 Neon/, 'model label resolves from Redux even without a native model-selector-trigger in DOM');
  assert.match(pdModelBtn.textContent, /Extra/, 'effort label resolves from Redux default model');
  pdModelBtn.dispatchEvent(new h.window.Event('pointerdown', { bubbles: true }));
  const modelPop = h.doc.getElementById('ag-claude-model-popover');
  assert.equal(modelPop && modelPop.getAttribute('data-open'), 'true', 'clicking project model button opens real Claude model popover purely via Redux fallback');
  modelPop.querySelector('[data-ag-cm-family="Gemini 4 Argon"]').click();
  assert.ok(
    dispatched.some((a) => a && a.type === 'modelSelection/modelPicked' && a.payload && a.payload.model === 1417),
    'selecting a model from project composer dispatches modelSelection/modelPicked'
  );
  assert.ok(view.querySelector('[data-ag-pd-composer-add]'), 'composer + add-file button rendered');
  compInput.value = 'Draft quotation summary';
  compInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  view.querySelector('[data-ag-pd-send]').click();
  await h.microtasks();
  assert.ok(
    dispatched.some((a) => a && a.type === 'newConvoResourceSelector/setLastSelectedProject' && a.payload === 'p-1'),
    'dispatches setLastSelectedProject(p-1)'
  );
  assert.ok(
    dispatched.some((a) => a && a.type === 'newConvoResourceSelector/setMagicWorkspaceSelected' && a.payload === false),
    'dispatches setMagicWorkspaceSelected(false)'
  );
  assert.ok(
    navigated.some((n) => n && n.to === '/' && n.search && n.search.project === 'p-1'),
    'navigates to / with search.project = p-1 so the new conversation belongs to the project'
  );

  /* Re-open project detail to verify Level 3 direct chat navigation */
  projBtn.click();
  await h.microtasks();
  view.querySelectorAll('.ag-proj-card')[0].click();
  await h.microtasks();

  /* 5. Level 3: Clicking a conversation in Recents closes Projects view and navigates straight into that conversation */
  view.querySelector('.ag-pd-chat-row').click();
  assert.equal(view.getAttribute('data-open'), 'false', 'Projects overlay closes when opening a chat');
  assert.ok(navigated.some((n) => JSON.stringify(n).includes('c-101')), 'navigated directly to project conversation c-101');

  /* 6. Clean disposal */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.getElementById('ag-claude-projects-nav-btn'), null, 'nav button removed on dispose');
  assert.equal(h.doc.getElementById('ag-claude-projects-view'), null, 'projects view removed on dispose');
  h.close();
});

test('unified sidebar Recents: mixes project & standalone chats without 8-item cap, supports pin/rename/archive/delete & direct project jump', { skip }, async () => {
  const html = `
    <div class="bg-sidebar">
      <div class="flex flex-col gap-1.5">
        <a data-testid="new-conversation-button" href="/">New chat</a>
        <button data-testid="automations-button" class="agy-button">Automations</button>
        <a href="/customizations" class="agy-button">Skills &amp; Customizations</a>
      </div>
      <div class="sb-grand flex-1 min-h-0 overflow-y-auto flex flex-col">
        <div class="sb-parent w-full relative flex-1">
          <div data-testid="conversation-list-sidebar">
            <div class="w-full relative" style="height: 200px;">
              <div data-index="0" style="position: absolute; transform: translateY(0px);"><div data-testid="section-header"><span>Projects</span><button data-testid="sidebar-add-project-button"></button></div></div>
              <div data-index="1" style="position: absolute; transform: translateY(40px);"><div data-testid="section-header">Conversations</div></div>
              <div data-index="2" style="position: absolute; transform: translateY(64px);"><div data-testid="conversation-row-sidebar">Standalone 1</div></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
  const h = mount(html);
  const nowSec = Math.floor(Date.now() / 1000);
  const summaries = {};
  for (let i = 1; i <= 10; i++) {
    summaries[`c-${i}`] = {
      annotations: { title: i === 1 ? 'Project Test Chat' : `Chat ${i}` },
      lastModifiedTime: { seconds: nowSec - i * 60 },
      trajectoryMetadata: { projectId: i % 2 === 1 ? 'p-web' : 'outside-of-project' },
      status: 1
    };
  }
  const storeState = {
    sidebarProjects: {
      projects: [{ id: 'p-web', name: '前端工程重构', folderUris: ['file:///Users/demo/WebApp'] }]
    },
    trajectorySummaries: { summaries }
  };
  const mutations = [];
  const deleted = [];
  const navigated = [];
  const sb = h.doc.querySelector('[data-testid="conversation-list-sidebar"]');
  const sbParent = h.doc.querySelector('.sb-parent');
  sb.firstElementChild.__reactFiber$sb = {
    memoizedProps: {
      sidebarStore: { getState: () => storeState, subscribe: () => () => {} },
      sidebarRouter: {
        state: { location: { pathname: '/c/c-1' } },
        navigate: (arg) => navigated.push(arg)
      },
      sidebarActions: {
        updateConversationAnnotations: async (id, patch, merge) => {
          mutations.push({ id, patch, merge });
        },
        deleteCascadeTrajectory: async (id) => {
          deleted.push(id);
        }
      }
    }
  };

  h.window.__t.syncStepStream();
  await settle(h);

  /* Empty pinned section collapses wrapper cleanly */
  assert.equal(sbParent.getAttribute('data-ag-sb-unified'), 'empty', 'collapses empty native wrapper when no Pinned chats exist');
  const sec = h.doc.getElementById('ag-claude-recent-section');
  assert.ok(sec, 'unified Recents mounted');
  assert.equal(sec.getAttribute('data-mode'), 'unified');
  assert.equal(sbParent.nextElementSibling, sec, 'unified Recents sits right after native wrapper inside sbGrand');

  /* Shows all 10 mixed chats without 4/8 cap */
  const rows = [...sec.querySelectorAll('.ag-recent-row')];
  assert.equal(rows.length, 10, 'renders all 10 mixed project + standalone chats without old 4/8 cap');
  assert.equal(rows[0].getAttribute('data-ag-recent-id'), 'c-1');
  assert.match(rows[0].getAttribute('title') || '', /Project: 前端工程重构/, 'shows owning project name in tooltip');

  /* Inline hover Pin button */
  rows[0].querySelector('[data-ag-recent-pin="c-1"]').click();
  await h.microtasks();
  assert.deepEqual(
    JSON.parse(JSON.stringify(mutations[0])),
    { id: 'c-1', patch: { pinned: true }, merge: true },
    'hover pin calls updateConversationAnnotations'
  );

  /* More menu: copy conversation ID + jump straight to owning project detail */
  const copiedTexts = [];
  Object.defineProperty(h.window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (txt) => {
        copiedTexts.push(txt);
      }
    }
  });
  rows[0].querySelector('[data-ag-recent-menu="c-1"]').click();
  const menu = h.doc.getElementById('ag-recent-row-menu');
  assert.ok(menu, 'more menu opened');
  const copyIdItem = menu.querySelector('[data-ag-rm-act="copy-id"]');
  assert.ok(copyIdItem && !copyIdItem.disabled, 'more menu exposes enabled Copy Conversation ID entry');
  assert.match(copyIdItem.textContent, /Copy Conversation ID/);
  copyIdItem.click();
  await h.microtasks();
  assert.deepEqual(copiedTexts, ['c-1'], 'clicking Copy Conversation ID writes cascade ID to clipboard');
  assert.equal(h.doc.getElementById('ag-recent-row-menu'), null, 'more menu closes after copying ID');
  const copyToast = h.doc.getElementById('ag-projects-float-toast');
  assert.ok(copyToast && /Conversation ID copied/.test(copyToast.textContent), 'shows floating toast after copying ID');

  rows[0].querySelector('[data-ag-recent-menu="c-1"]').click();
  const menu2 = h.doc.getElementById('ag-recent-row-menu');
  assert.ok(menu2, 'more menu reopened');
  const projItem = menu2.querySelector('[data-ag-rm-act="open-project"]');
  assert.ok(projItem, 'menu exposes owning project entry');
  assert.match(projItem.textContent, /前端工程重构/);
  projItem.click();
  await h.microtasks();
  const view = h.doc.getElementById('ag-claude-projects-view');
  assert.ok(view && view.getAttribute('data-open') === 'true', 'clicking project entry opens project detail view');
  assert.match(view.querySelector('.ag-pd-crumb-cur').textContent, /前端工程重构/);

  /* Right-click conversation row inside Projects Workspace also exposes Copy Conversation ID */
  const pdChatRow = view.querySelector('[data-ag-pd-chat="c-1"]');
  assert.ok(pdChatRow, 'project detail view lists conversation c-1');
  pdChatRow.dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }));
  const pdMenu = h.doc.getElementById('ag-recent-row-menu');
  assert.ok(pdMenu, 'right-clicking project chat row opens action menu');
  assert.equal(pdMenu.querySelector('[data-ag-rm-act="rename"]'), null, 'project detail menu omits sidebar inline rename');
  pdMenu.querySelector('[data-ag-rm-act="copy-id"]').click();
  await h.microtasks();
  assert.deepEqual(copiedTexts, ['c-1', 'c-1'], 'project detail right-click copies conversation ID');

  /* Inline rename via menu */
  rows[0].querySelector('[data-ag-recent-menu="c-1"]').click();
  h.doc.querySelector('#ag-recent-row-menu [data-ag-rm-act="rename"]').click();
  await settle(h);
  const renameInput = sec.querySelector('[data-ag-recent-rename-input="c-1"]');
  assert.ok(renameInput, 'inline rename input mounted');
  renameInput.value = 'Renamed Web Chat';
  renameInput.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await h.microtasks();
  assert.deepEqual(
    JSON.parse(JSON.stringify(mutations[1])),
    { id: 'c-1', patch: { title: 'Renamed Web Chat' }, merge: true },
    'Enter commits rename'
  );

  /* Archive via menu */
  sec.querySelector('[data-ag-recent-menu="c-2"]').click();
  h.doc.querySelector('#ag-recent-row-menu [data-ag-rm-act="archive"]').click();
  await h.microtasks();
  assert.deepEqual(
    JSON.parse(JSON.stringify(mutations[2])),
    { id: 'c-2', patch: { archived: true }, merge: true },
    'archive updates annotations'
  );

  /* Two-step confirm delete via menu */
  sec.querySelector('[data-ag-recent-menu="c-2"]').click();
  const delBtn1 = h.doc.querySelector('#ag-recent-row-menu [data-ag-rm-act="delete"]');
  delBtn1.click();
  assert.equal(deleted.length, 0, 'first delete click arms confirmation instead of deleting immediately');
  const delBtn2 = h.doc.querySelector('#ag-recent-row-menu [data-ag-rm-act="delete"]');
  assert.equal(delBtn2.getAttribute('data-confirm'), '1');
  delBtn2.click();
  await h.microtasks();
  assert.deepEqual(deleted, ['c-2'], 'second delete click calls deleteCascadeTrajectory');

  /* Clean disposal */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.getElementById('ag-claude-recent-section'), null);
  assert.equal(h.doc.getElementById('ag-recent-row-menu'), null);
  assert.equal(sbParent.hasAttribute('data-ag-sb-unified'), false);
  h.close();
});

test('customizations layout enhancement: mounts category tabs, frames skills list, supports search bypass & + Add skill modal', { skip }, async () => {
  const html = `
    <div class="flex-1 overflow-y-auto">
      <div class="sticky top-0 z-20 bg-background">
        <div class="w-full max-w-4xl mx-auto">
          <div class="flex items-center justify-between">
            <h1>Customizations</h1>
            <nav data-testid="plugins-tabs">
              <a data-testid="plugins-tab-browse" href="/customizations/browse">Marketplace</a>
              <a data-testid="plugins-tab-installed" href="/customizations/installed" aria-current="page">Installed</a>
            </nav>
          </div>
          <input data-testid="customizations-search" type="search" value="" placeholder="Search customizations..." />
        </div>
      </div>
      <div class="max-w-4xl w-full mx-auto">
        <section data-testid="customizations-installed-plugins">
          <div><h3><button>Installed Plugins <span data-testid="customization-section-count">4</span></button></h3></div>
          <div class="grid"><div>gdocs-plugin</div></div>
        </section>
        <section>
          <div>
            <h3><button>Skills &amp; Rules <span data-testid="customization-section-count">64</span></button></h3>
            <div><button data-testid="skills-rules-filter">All</button></div>
          </div>
          <div><div class="flex flex-col"><div class="group">/code-review</div></div></div>
        </section>
        <section>
          <div><h3><button>Custom Agents <span data-testid="customization-section-count">0</span></button></h3></div>
          <p>No custom agents yet.</p>
        </section>
        <section>
          <div>
            <h3><button>MCP Servers <span data-testid="customization-section-count">4</span></button></h3>
            <div><button data-testid="add-mcp-button">+</button></div>
          </div>
          <div>atlassian</div>
        </section>
      </div>
    </div>
  `;
  const h = mount(html);
  const rpcCalls = [];
  h.window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    if (action === 'createLocalSkill') {
      return { ok: true, folderName: 'lint-check', dirPath: '/Users/demo/.gemini/config/skills/lint-check' };
    }
    if (action === 'createLocalAgent') {
      return { ok: true, name: 'code-reviewer', filePath: '/Users/demo/.gemini/config/agents/code-reviewer.md' };
    }
    if (action === 'openSkillsDir' || action === 'openAgentsDir') return { ok: true };
    return { ok: false };
  };

  h.window.__t.syncStepStream();
  await settle(h);

  const catBar = h.doc.getElementById('ag-cust-cat-bar');
  assert.ok(catBar, 'category tabs bar mounted inside sticky header');
  const tabs = [...catBar.querySelectorAll('[data-ag-cust-cat]')].map((b) => b.getAttribute('data-ag-cust-cat'));
  assert.deepEqual(tabs, ['skills', 'plugins', 'mcp', 'agents', 'all'], 'renders ordered category tabs plus All');

  const secSkills = h.doc.querySelector('section[data-ag-cust-sec="skills"]');
  const secPlugins = h.doc.querySelector('section[data-ag-cust-sec="plugins"]');
  const secMcp = h.doc.querySelector('section[data-ag-cust-sec="mcp"]');
  assert.equal(secSkills.hasAttribute('data-ag-cust-hidden'), false, 'Skills section visible by default');
  assert.equal(secPlugins.getAttribute('data-ag-cust-hidden'), '1', 'Plugins hidden while Skills tab active');
  assert.equal(secMcp.getAttribute('data-ag-cust-hidden'), '1', 'MCP hidden while Skills tab active');

  /* Switching to MCP isolates MCP section */
  catBar.querySelector('[data-ag-cust-cat="mcp"]').click();
  assert.equal(secMcp.hasAttribute('data-ag-cust-hidden'), false, 'MCP section visible after clicking MCP tab');
  assert.equal(secSkills.getAttribute('data-ag-cust-hidden'), '1', 'Skills hidden when MCP tab active');

  /* Typing in search reveals all sections via searching mode */
  const search = h.doc.querySelector('[data-testid="customizations-search"]');
  search.value = 'review';
  search.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  assert.equal(h.doc.querySelector('[data-ag-cust-page="1"]').getAttribute('data-ag-cust-searching'), '1');
  assert.equal(secSkills.hasAttribute('data-ag-cust-hidden'), false, 'search un-hides all sections');

  /* Clicking + Add skill opens modal and calls createLocalSkill RPC */
  const addBtn = h.doc.getElementById('ag-cust-add-skill-btn');
  assert.ok(addBtn, '+ Add skill button injected in Skills & Rules header');
  assert.ok(h.doc.getElementById('ag-cust-open-skills-dir-btn'), 'Open skills folder button injected');
  addBtn.click();
  const modal = h.doc.getElementById('ag-claude-project-modal');
  assert.ok(modal, 'Add skill modal opened');
  assert.equal(modal.querySelector('[data-ag-skill-save]').disabled, true, 'Create skill disabled until required fields filled');
  for (const [sel, val] of [
    ['#ag-skill-name', 'lint-check'],
    ['#ag-skill-desc', 'Run repository lint checks'],
    ['#ag-skill-body', '# Steps\n1. Check syntax.']
  ]) {
    const el = modal.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  }
  const saveBtn = modal.querySelector('[data-ag-skill-save]');
  assert.equal(saveBtn.disabled, false);
  saveBtn.click();
  await h.microtasks();
  await h.microtasks();
  assert.ok(
    rpcCalls.some((c) => c.action === 'createLocalSkill' && c.payload.name === 'lint-check'),
    'invokes createLocalSkill RPC'
  );
  assert.match(h.doc.getElementById('ag-claude-project-modal').textContent, /lint-check/);
  h.doc.querySelector('#ag-claude-project-modal [data-ag-pm-close]').click();

  /* Clicking + New subagent opens Custom Subagent modal, switches tool preset, and calls createLocalAgent */
  const addAgentBtn = h.doc.getElementById('ag-cust-add-agent-btn');
  assert.ok(addAgentBtn, '+ New subagent button injected in Custom Agents header');
  assert.ok(h.doc.getElementById('ag-cust-open-agents-dir-btn'), 'Open agents folder button injected');
  addAgentBtn.click();
  const agentModal = h.doc.getElementById('ag-claude-project-modal');
  assert.ok(agentModal, 'New subagent modal opened');
  agentModal.querySelector('[data-ag-agent-preset="editor"]').click();
  const agentModal2 = h.doc.getElementById('ag-claude-project-modal');
  for (const [sel, val] of [
    ['#ag-agent-name', 'code-reviewer'],
    ['#ag-agent-desc', 'Reviews pull requests and flags issues'],
    ['#ag-agent-prompt', 'Always cite exact line numbers.']
  ]) {
    const el = agentModal2.querySelector(sel);
    el.value = val;
    el.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  }
  agentModal2.querySelector('[data-ag-agent-save]').click();
  await h.microtasks();
  await h.microtasks();
  const agentCall = rpcCalls.find((c) => c.action === 'createLocalAgent');
  assert.ok(agentCall, 'invokes createLocalAgent RPC');
  assert.equal(agentCall.payload.name, 'code-reviewer');
  assert.deepEqual(Array.from(agentCall.payload.tools), ['read_file', 'edit_file', 'write_file', 'search_web']);

  /* Clean disposal */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.getElementById('ag-cust-cat-bar'), null);
  assert.equal(h.doc.getElementById('ag-cust-skill-actions'), null);
  assert.equal(h.doc.getElementById('ag-cust-agent-actions'), null);
  h.close();
});

test('turnEndFold: keeps live work unfolded, folds preceding process blocks at turn end, and respects mutual exclusion', { skip }, () => {
  const mkFinishedTurn = (workedLabel, finalText) => `
    <h6 class="sr-only">Agent responded</h6>
    <div>
      <div class="flex flex-row"><div data-testid="thinking-collapsible-trigger">Thought for 4s</div><p>Checking files first...</p></div>
      <div class="relative"><button data-testid="worked-for-collapsible" aria-expanded="false">${workedLabel}</button><div><span>Tool step</span></div></div>
      <div class="px-2 py-1"><p>Almost done, wrapping up.</p></div>
      <div class="px-2 py-1"><div class="prose">${finalText}</div></div>
    </div>
    <div data-testid="turn-cards-container">1 file changed</div>
  `;
  const mkQaTurn = (answerText) => `
    <h6 class="sr-only">Agent responded</h6>
    <div>
      <div class="flex flex-row"><div data-testid="thinking-collapsible-trigger">Thought for 2s</div><div class="prose">${answerText}</div></div>
    </div>
  `;
  const mkToolOnlyTurn = () => `
    <h6 class="sr-only">Agent responded</h6>
    <div>
      <div class="flex flex-row"><div data-testid="thinking-collapsible-trigger">Thought for 1s</div></div>
      <div class="relative"><button data-testid="worked-for-collapsible" aria-expanded="false">Worked for 12s</button><div><span>Tool step</span></div></div>
    </div>
  `;
  const mkRunningTurn = () => `
    <h6 class="sr-only">Agent working</h6>
    <div>
      <div class="flex flex-row"><div data-testid="thinking-collapsible-trigger">Thinking</div><p>Inspecting logs now...</p></div>
      <div class="relative"><button data-testid="worked-for-collapsible" aria-expanded="true">Working for 5s</button><div><span>Running</span></div></div>
    </div>
  `;

  const html = pane(
    [
      mkFinishedTurn('Worked for 1m', 'All checks passed.'),
      mkQaTurn('Pure Q&A answer stays visible.'),
      mkToolOnlyTurn(),
      mkRunningTurn()
    ],
    { generating: true }
  );

  const h = mount(html, { modules: { claudeUxStepUnfold: false, claudeUxTurnEndFold: true } });
  const turns = h.doc.querySelectorAll('[data-testid="agent-response"]');

  /* Turn 0: finished with tools + final answer -> folds 3 preceding blocks into .ag-turn-proc-bar */
  const t0Bar = turns[0].querySelector('.ag-turn-proc-bar');
  assert.ok(t0Bar, 'mounts process toggle bar on finished tool turn');
  assert.equal(t0Bar.getAttribute('aria-expanded'), 'false');
  assert.match(t0Bar.textContent, /Worked for 1m · Show process/);
  assert.equal(turns[0].querySelectorAll('[data-ag-proc-hidden="true"]').length, 3, 'hides thinking/narration, worked-for, and transition blocks');
  assert.equal(turns[0].querySelector('.prose').closest('[data-ag-proc-hidden="true"]'), null, 'final answer stays visible');

  /* Clicking toggle bar expands all 3 process blocks and expands inner worked-for-collapsible */
  let workedClicks = 0;
  const workedBtn0 = turns[0].querySelector('button[data-testid="worked-for-collapsible"]');
  workedBtn0.addEventListener('click', () => {
    workedClicks += 1;
    const cur = workedBtn0.getAttribute('aria-expanded') === 'true';
    workedBtn0.setAttribute('aria-expanded', cur ? 'false' : 'true');
  });
  t0Bar.click();
  assert.equal(t0Bar.getAttribute('aria-expanded'), 'true');
  assert.match(t0Bar.textContent, /Worked for 1m · Hide process/);
  assert.equal(turns[0].querySelectorAll('[data-ag-proc-hidden="true"]').length, 0);
  assert.equal(turns[0].querySelectorAll('[data-ag-proc-hidden="false"]').length, 3);
  assert.equal(workedClicks, 1);

  /* Clicking again collapses everything back */
  t0Bar.click();
  assert.equal(t0Bar.getAttribute('aria-expanded'), 'false');
  assert.equal(turns[0].querySelectorAll('[data-ag-proc-hidden="true"]').length, 3);
  assert.equal(workedClicks, 2);

  /* Turn 1: pure Q&A without tools -> untouched */
  assert.equal(turns[1].querySelector('.ag-turn-proc-bar'), null, 'pure Q&A turn gets no process fold bar');
  assert.equal(turns[1].querySelectorAll('[data-ag-proc-hidden="true"]').length, 0);

  /* Turn 2: tool-only turn with no trailing answer -> not hidden */
  assert.equal(turns[2].querySelector('.ag-turn-proc-bar'), null, 'tool-only turn without trailing answer stays visible');
  assert.equal(turns[2].querySelectorAll('[data-ag-proc-hidden="true"]').length, 0);

  /* Turn 3: actively working turn -> stays unfolded during execution */
  assert.equal(turns[3].querySelector('.ag-turn-proc-bar'), null, 'working turn must not collapse while running');
  assert.equal(turns[3].querySelectorAll('[data-ag-proc-hidden="true"]').length, 0);

  /* Once Turn 3 finishes and gains a final answer, syncStepStream folds its process */
  turns[3].querySelector('h6').textContent = 'Agent responded';
  const cancelBtn = h.doc.querySelector('button[data-testid="input-cancel-button"]');
  if (cancelBtn) cancelBtn.remove();
  const ansWrap = h.doc.createElement('div');
  ansWrap.className = 'px-2 py-1';
  ansWrap.innerHTML = '<div class="prose">Done!</div>';
  turns[3].querySelector('h6').nextElementSibling.appendChild(ansWrap);
  h.window.__t.syncStepStream();
  assert.ok(turns[3].querySelector('.ag-turn-proc-bar'), 'folds turn as soon as final answer completes');
  assert.equal(turns[3].querySelectorAll('[data-ag-proc-hidden="true"]').length, 2);

  /* Clean disposal removes all fold bars and hidden attributes */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.querySelectorAll('.ag-turn-proc-bar, [data-ag-proc-hidden]').length, 0);
  h.close();

  /* Mutual exclusion: when both claudeUxStepUnfold and claudeUxTurnEndFold are true, stepUnfold wins */
  const h2 = mount(pane([mkFinishedTurn('Worked for 1m', 'Done.')]), {
    modules: { claudeUxStepUnfold: true, claudeUxTurnEndFold: true }
  });
  assert.equal(h2.doc.querySelector('.ag-turn-proc-bar'), null, 'stepUnfold overrides turnEndFold when both are enabled');
  assert.equal(h2.doc.querySelectorAll('[data-ag-proc-hidden="true"]').length, 0);
  h2.cleanups.forEach((fn) => fn());
  h2.close();
});

test('turnEndFold: Settings UI toggles claudeUxTurnEndFold and claudeUxStepUnfold mutually exclusively', { skip }, () => {
  const settingsHtml = `
    <div data-testid="settings-dialog">
      <div data-testid="settings-sidebar">
        <button data-testid="settings-nav-item-Appearance">Appearance</button>
      </div>
      <div data-testid="settings-content"><div>Panel</div></div>
    </div>
  `;
  const h = mount(settingsHtml, { modules: { claudeUxStepUnfold: true, claudeUxTurnEndFold: false } });
  const navBtn = h.doc.getElementById('ag-claude-ux-settings-nav')?.querySelector('button');
  assert.ok(navBtn, 'UI Enhancements settings nav mounted');
  navBtn.click();
  const panel = h.doc.getElementById('ag-claude-ux-settings-panel');
  const stepUnfoldSw = panel.querySelector('[data-ag-cux-switch="claudeUxStepUnfold"]');
  const turnEndFoldSw = panel.querySelector('[data-ag-cux-switch="claudeUxTurnEndFold"]');
  assert.ok(stepUnfoldSw && turnEndFoldSw, 'both switches rendered');
  assert.equal(stepUnfoldSw.getAttribute('aria-checked'), 'true');
  assert.equal(turnEndFoldSw.getAttribute('aria-checked'), 'false');

  /* Enabling turnEndFold automatically disables stepUnfold */
  turnEndFoldSw.click();
  assert.equal(turnEndFoldSw.getAttribute('aria-checked'), 'true');
  assert.equal(stepUnfoldSw.getAttribute('aria-checked'), 'false');

  /* Re-enabling stepUnfold automatically disables turnEndFold */
  stepUnfoldSw.click();
  assert.equal(stepUnfoldSw.getAttribute('aria-checked'), 'true');
  assert.equal(turnEndFoldSw.getAttribute('aria-checked'), 'false');

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('turnEndFold: toolbar copy button copies only final answer while folded and full content when expanded', { skip }, () => {
  const html = `
    <div class="chat-pane">
      <div class="flex flex-col">
        <div data-testid="user-message">Question</div>
        <div data-testid="agent-response">
          <h6 class="sr-only">Agent responded</h6>
          <div class="flex flex-col">
            <div class="px-2 py-1"><div class="prose">Intermediate narration</div></div>
            <div class="px-2 py-1"><button data-testid="worked-for-collapsible" aria-expanded="false">Worked for 12s</button></div>
            <div class="px-2 py-1"><div class="prose" data-markdown-root="1">Final DOM Answer</div></div>
          </div>
        </div>
        <fieldset>
          <div data-testid="cascade-system-message-toolbar">
            <button type="button" data-tooltip-id="copy-turn-1" aria-label="Copy">Copy</button>
          </div>
        </fieldset>
      </div>
    </div>
  `;
  const h = mount(html, { modules: { claudeUxStepUnfold: false, claudeUxTurnEndFold: true } });

  const copied = [];
  const origWriteText = async (text) => {
    copied.push(text);
  };
  Object.defineProperty(h.window.navigator, 'clipboard', {
    value: { writeText: origWriteText },
    configurable: true,
    writable: true
  });

  const copyBtn = h.doc.querySelector('[data-tooltip-id="copy-turn-1"]');
  copyBtn.addEventListener('click', () => {
    h.window.navigator.clipboard.writeText('Intermediate narration\n\nFinal DOM Answer');
  });

  const bar = h.doc.querySelector('.ag-turn-proc-bar');
  assert.ok(bar, 'turn fold bar rendered');
  assert.equal(bar.getAttribute('aria-expanded'), 'false', 'starts folded');

  /* 1. Folded without Fiber markdown -> falls back to final answer DOM text */
  copyBtn.click();
  assert.equal(copied[copied.length - 1], 'Final DOM Answer', 'folded copy strips hidden process narration');

  /* 2. Folded with React Fiber markdown prop -> copies exact raw Markdown */
  const mdRoot = h.doc.querySelector('[data-markdown-root="1"]');
  mdRoot.__reactFiber$test = {
    memoizedProps: { markdown: '**Final** `Markdown` Answer' },
    return: null
  };
  copyBtn.click();
  assert.equal(copied[copied.length - 1], '**Final** `Markdown` Answer', 'folded copy extracts raw Fiber markdown');

  /* 3. Expanded -> native full copy passes through untouched */
  bar.click();
  assert.equal(bar.getAttribute('aria-expanded'), 'true');
  copyBtn.click();
  assert.equal(
    copied[copied.length - 1],
    'Intermediate narration\n\nFinal DOM Answer',
    'expanded copy preserves full native clipboard payload'
  );

  /* 4. Re-folded -> smart final-answer copy resumes */
  bar.click();
  assert.equal(bar.getAttribute('aria-expanded'), 'false');
  copyBtn.click();
  assert.equal(copied[copied.length - 1], '**Final** `Markdown` Answer', 're-folded copy resumes final-answer-only override');

  /* 5. Disposal restores original clipboard.writeText cleanly */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.window.navigator.clipboard.writeText, origWriteText, 'dispose restores original clipboard.writeText');
  h.close();
});

test('fileReveal: macOS native context menu on edited step rows, inline pills, Files Changed card & Fiber artifact cards (EN & ZH)', { skip }, async () => {
  const html = `
    <div data-testid="conversation-view">
      <div data-testid="agent-response">
        <div class="step-row">
          <span id="edited-prefix">Edited</span>
          <span id="edited-pill" role="button" data-uri="file:///Users/dev/proj/src/app.ts#L12-L30">app.ts</span>
          <span id="edited-diff">+5 -2</span>
        </div>
        <div data-testid="changed-files-card-file" data-file-uri="file:///Users/dev/proj/README.md">
          <span data-testid="file-title-name">README.md</span>
        </div>
        <div class="prose">
          <p>Updated <bdi class="context-scope-mention"><span id="md-pill" role="button" data-uri="file:///Users/dev/proj/notes.md#L3">notes.md</span></bdi> done.</p>
        </div>
        <div data-testid="bubble-artifact-cards">
          <div id="art-card"><span id="art-title">Implementation Plan</span></div>
        </div>
      </div>
    </div>
  `;

  /* 1. English mode (i18n: false, default) on macOS */
  const hEn = mount(html, { modules: { i18n: false, claudeUxFileReveal: true, claudeUxFileCards: false } });
  Object.defineProperty(hEn.window.navigator, 'platform', { value: 'MacIntel', configurable: true });
  const shownEn = [];
  const revealedEn = [];
  hEn.window.electronNative = {
    showContextMenu: async (items) => {
      shownEn.push(items);
      return 'ag-reveal-in-file-manager';
    },
    revealInFilePicker: async (uri) => {
      revealedEn.push(uri);
    }
  };
  hEn.doc.getElementById('art-card').__reactFiber$test = {
    memoizedProps: { uri: 'file:///Users/dev/.gemini/antigravity/brain/conv-1/plan.md' },
    return: null
  };

  try {
    /* Right-clicking "Edited" prefix next to pill resolves the single-file step row */
    const ev1 = new hEn.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 });
    hEn.doc.getElementById('edited-prefix').dispatchEvent(ev1);
    await hEn.microtasks();
    assert.equal(ev1.defaultPrevented, true, 'intercepts right-click on Edited prefix');
    assert.equal(shownEn[0][0].label, 'Reveal in Finder');
    assert.equal(shownEn[0][1].label, 'Copy Path');
    assert.equal(revealedEn[0], 'file:///Users/dev/proj/src/app.ts', 'strips #L12-L30 fragment for revealInFilePicker');

    /* Right-clicking Files Changed card row */
    const ev2 = new hEn.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 90 });
    hEn.doc.querySelector('[data-testid="file-title-name"]').dispatchEvent(ev2);
    await hEn.microtasks();
    assert.equal(ev2.defaultPrevented, true, 'intercepts right-click on changed-files-card-file');
    assert.equal(revealedEn[1], 'file:///Users/dev/proj/README.md');

    /* Right-clicking Artifact card resolved via React Fiber */
    const ev3 = new hEn.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 });
    hEn.doc.getElementById('art-title').dispatchEvent(ev3);
    await hEn.microtasks();
    assert.equal(ev3.defaultPrevented, true, 'intercepts right-click on Fiber artifact card');
    assert.equal(revealedEn[2], 'file:///Users/dev/.gemini/antigravity/brain/conv-1/plan.md');
  } finally {
    hEn.cleanups.forEach((fn) => fn());
    hEn.close();
  }

  /* 2. Chinese mode (i18n: true) on macOS */
  const hZh = mount(html, { modules: { i18n: true, claudeUxFileReveal: true, claudeUxFileCards: false } });
  Object.defineProperty(hZh.window.navigator, 'platform', { value: 'MacIntel', configurable: true });
  const shownZh = [];
  const revealedZh = [];
  hZh.window.electronNative = {
    showContextMenu: async (items) => {
      shownZh.push(items);
      return 'ag-reveal-in-file-manager';
    },
    revealInFilePicker: async (uri) => {
      revealedZh.push(uri);
    }
  };
  try {
    const ev = new hZh.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 50 });
    hZh.doc.getElementById('md-pill').dispatchEvent(ev);
    await hZh.microtasks();
    assert.equal(ev.defaultPrevented, true);
    assert.equal(shownZh[0][0].label, '在 Finder 中打开');
    assert.equal(shownZh[0][1].label, '复制路径');
    assert.equal(revealedZh[0], 'file:///Users/dev/proj/notes.md');
  } finally {
    hZh.cleanups.forEach((fn) => fn());
    hZh.close();
  }
});

test('fileReveal: Windows %3A drive URI & WSL UNC URI labels, clean reveal URI, and Copy Path', { skip }, async () => {
  const html = `
    <div data-testid="conversation-view">
      <div data-testid="agent-response">
        <span id="win-pill" role="button" data-uri="file:///c%3A/Users/dev/my%20app/index.ts#L8">index.ts</span>
        <span id="wsl-pill" role="button" data-uri="file://wsl.localhost/Ubuntu/home/dev/main.rs#L1">main.rs</span>
      </div>
    </div>
  `;

  for (const [isZh, expectedRevealLabel] of [
    [false, 'Show in File Explorer'],
    [true, '在文件管理器中打开']
  ]) {
    const h = mount(html, { modules: { i18n: isZh, claudeUxFileReveal: true, claudeUxFileCards: false } });
    Object.defineProperty(h.window.navigator, 'platform', { value: 'Win32', configurable: true });
    const copied = [];
    Object.defineProperty(h.window.navigator, 'clipboard', {
      value: { writeText: async (txt) => copied.push(txt) },
      configurable: true
    });
    const shown = [];
    const revealed = [];
    let choice = 'ag-reveal-in-file-manager';
    h.window.electronNative = {
      showContextMenu: async (items) => {
        shown.push(items);
        return choice;
      },
      revealInFilePicker: async (uri) => {
        revealed.push(uri);
      }
    };

    try {
      h.doc.getElementById('win-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await h.microtasks();
      assert.equal(shown[0][0].label, expectedRevealLabel);
      assert.equal(revealed[0], 'file:///C:/Users/dev/my%20app/index.ts');

      choice = 'ag-copy-file-path';
      h.doc.getElementById('win-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await h.microtasks();
      assert.equal(copied[0], 'C:\\Users\\dev\\my app\\index.ts');

      choice = 'ag-reveal-in-file-manager';
      h.doc.getElementById('wsl-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await h.microtasks();
      assert.equal(revealed[1], 'file://wsl.localhost/Ubuntu/home/dev/main.rs');

      choice = 'ag-copy-file-path';
      h.doc.getElementById('wsl-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await h.microtasks();
      assert.equal(copied[1], '\\\\wsl.localhost\\Ubuntu\\home\\dev\\main.rs');
    } finally {
      h.cleanups.forEach((fn) => fn());
      h.close();
    }
  }
});

test('fileReveal: Deleted step parent fallback, DOM fallback menu, daemon RPC fallback & negative safety guards', { skip }, async () => {
  const html = `
    <aside class="bg-sidebar">
      <a id="spa-link" href="/c/12345678-aaaa-bbbb">Chat Link</a>
    </aside>
    <div data-testid="conversation-view">
      <div data-testid="agent-response">
        <div class="del-row">
          <span>Deleted</span>
          <span id="del-pill" role="button" data-uri="file:///Users/dev/proj/src/old.ts">old.ts</span>
        </div>
        <div class="prose">
          <p id="prose-p">See <span id="ext-pill" role="button" data-uri="https://example.com">Web</span> and <span id="cmd-pill" role="button" data-uri="slashCommand:compact">/compact</span> and <span id="ok-pill" role="button" data-uri="file:///Users/dev/proj/src/ok.ts">ok.ts</span></p>
        </div>
      </div>
      <div class="code-line" data-file-uri="file:///Users/dev/proj/src/app.ts" data-diff-type="1" data-line-start="10">
        <span id="diff-code-span">const x = 1;</span>
      </div>
    </div>
  `;

  /* 1. Fallback DOM menu + daemon RPC fallback when electronNative is absent */
  const h = mount(html, { modules: { i18n: true, claudeUxFileReveal: true, claudeUxFileCards: false } });
  Object.defineProperty(h.window.navigator, 'platform', { value: 'MacIntel', configurable: true });
  const rpcCalls = [];
  h.window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    return { ok: true, openedParent: true };
  };

  try {
    const ev = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 });
    h.doc.getElementById('del-pill').dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true, 'opens fallback DOM menu when electronNative.showContextMenu is absent');
    const menu = h.doc.getElementById('ag-file-context-menu');
    assert.ok(menu, '#ag-file-context-menu mounted');
    const btns = menu.querySelectorAll('button.ag-rm-item');
    assert.equal(btns.length, 2);
    assert.equal(btns[0].textContent.trim(), '在 Finder 中打开');
    assert.equal(btns[1].textContent.trim(), '复制路径');

    /* Escape closes fallback menu */
    h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(h.doc.getElementById('ag-file-context-menu'), null, 'Escape dismisses fallback menu');

    /* Reopen and click Reveal -> calls daemon revealFile with openFolder + fallbackToParent for Deleted step */
    h.doc.getElementById('del-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 140 }));
    h.doc.querySelector('#ag-file-context-menu [data-ag-fcm-id="ag-reveal-in-file-manager"]').click();
    await h.microtasks();
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].action, 'revealFile');
    assert.equal(rpcCalls[0].payload.targetPath, '/Users/dev/proj/src/old.ts');
    assert.equal(rpcCalls[0].payload.openFolder, true);
    assert.equal(rpcCalls[0].payload.fallbackToParent, true);

    /* When electronNative.revealInFilePicker IS present on Deleted step, reveals parent folder URI */
    const nativeRevealed = [];
    h.window.electronNative = { revealInFilePicker: async (u) => nativeRevealed.push(u) };
    h.doc.getElementById('del-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    h.doc.querySelector('#ag-file-context-menu [data-ag-fcm-id="ag-reveal-in-file-manager"]').click();
    await h.microtasks();
    assert.equal(nativeRevealed[0], 'file:///Users/dev/proj/src', 'Deleted step reveals parent folder URI');

    /* Negative guards: diff code line, external URL, slashCommand, SPA link, altKey, non-empty selection, dispose */
    for (const id of ['diff-code-span', 'ext-pill', 'cmd-pill', 'spa-link']) {
      const negEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      h.doc.getElementById(id).dispatchEvent(negEv);
      assert.equal(negEv.defaultPrevented, false, `must not intercept #${id}`);
    }
    const altEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, altKey: true });
    h.doc.getElementById('ok-pill').dispatchEvent(altEv);
    assert.equal(altEv.defaultPrevented, false, 'Option/Alt + right-click passes through');

    const origGetSel = h.window.getSelection;
    h.window.getSelection = () => ({ isCollapsed: false, toString: () => 'selected text' });
    const selEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    h.doc.getElementById('ok-pill').dispatchEvent(selEv);
    assert.equal(selEv.defaultPrevented, false, 'non-collapsed selection preserves Copy menu');
    h.window.getSelection = origGetSel;

    /* Dispose detaches listener and cleans menu */
    h.doc.getElementById('ok-pill').dispatchEvent(new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    assert.ok(h.doc.getElementById('ag-file-context-menu'));
    h.cleanups.forEach((fn) => fn());
    assert.equal(h.doc.getElementById('ag-file-context-menu'), null, 'dispose removes fallback menu');
    const afterEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    h.doc.getElementById('ok-pill').dispatchEvent(afterEv);
    assert.equal(afterEv.defaultPrevented, false, 'dispose detaches contextmenu listener');
  } finally {
    h.close();
  }

  /* 2. Feature switch claudeUxFileReveal: false passes through untouched */
  const hOff = mount(html, { modules: { i18n: false, claudeUxFileReveal: false, claudeUxFileCards: false } });
  try {
    const offEv = new hOff.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    hOff.doc.getElementById('ok-pill').dispatchEvent(offEv);
    assert.equal(offEv.defaultPrevented, false, 'disabled claudeUxFileReveal does not intercept');
  } finally {
    hOff.cleanups.forEach((fn) => fn());
    hOff.close();
  }
});

test('longPasteAttach: default OFF, progressive Settings slider updates threshold (1,000–8,000), and CSS hides [hidden] subrow', { skip }, () => {
  const customCssSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.match(
    customCssSrc,
    /\.ag-cux-settings-row\[hidden\]\s*\{\s*display:\s*none\s*!important;/,
    'custom.css declares .ag-cux-settings-row[hidden] { display: none !important; } to override display: flex !important'
  );

  const settingsHtml = `
    <div data-testid="settings-dialog">
      <div data-testid="settings-sidebar">
        <button data-testid="settings-nav-item-Appearance">Appearance</button>
      </div>
      <div data-testid="settings-content"><div>Panel</div></div>
    </div>
  `;
  const h = mount(settingsHtml, { modules: { i18n: true } });
  const rpcCalls = [];
  h.window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    return { ok: true };
  };

  try {
    const navBtn = h.doc.getElementById('ag-claude-ux-settings-nav')?.querySelector('button');
    assert.ok(navBtn, 'UI Enhancements nav mounted');
    navBtn.click();

    const panel = h.doc.getElementById('ag-claude-ux-settings-panel');
    const sw = panel.querySelector('[data-ag-cux-switch="claudeUxLongPasteAttach"]');
    const subRow = panel.querySelector('[data-ag-cux-paste-threshold-row]');
    const range = panel.querySelector('[data-ag-cux-paste-range]');
    const valBadge = panel.querySelector('[data-ag-cux-paste-val]');

    assert.ok(sw && subRow && range && valBadge, 'switch, progressive subrow, range slider, and badge rendered');
    assert.equal(sw.getAttribute('aria-checked'), 'false', 'defaults to OFF');
    assert.equal(subRow.hidden, true, 'threshold subrow hidden while switch is OFF');
    assert.equal(range.value, '2000', 'default threshold is 2000');
    assert.equal(valBadge.textContent.trim(), '2,000 字符');

    /* Toggle ON reveals threshold slider and persists module */
    sw.click();
    assert.equal(sw.getAttribute('aria-checked'), 'true');
    assert.equal(subRow.hidden, false, 'threshold subrow expands when enabled');
    const lastEnableCall = rpcCalls[rpcCalls.length - 1];
    assert.equal(lastEnableCall.action, 'saveUiPrefs');
    assert.equal(lastEnableCall.payload.modules.claudeUxLongPasteAttach, true);
    assert.equal(lastEnableCall.payload.longPasteThreshold, 2000);

    /* Drag slider to 4500 updates live badge on input and persists on change */
    range.value = '4500';
    range.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    assert.equal(valBadge.textContent.trim(), '4,500 字符');
    range.dispatchEvent(new h.window.Event('change', { bubbles: true }));
    const lastSliderCall = rpcCalls[rpcCalls.length - 1];
    assert.equal(lastSliderCall.action, 'saveUiPrefs');
    assert.equal(lastSliderCall.payload.longPasteThreshold, 4500);

    /* Toggle OFF collapses threshold subrow again */
    sw.click();
    assert.equal(sw.getAttribute('aria-checked'), 'false');
    assert.equal(subRow.hidden, true, 'threshold subrow collapses when disabled');
  } finally {
    h.cleanups.forEach((fn) => fn());
    h.close();
  }
});

test('longPasteAttach: semantic .txt naming, dedup, Paste Inline undo pill (preserves draft), and clean disposal', { skip }, async () => {
  const html = `
    <div data-testid="conversation-view" data-cascade-id="conv-1">
      <div id="antigravity.agentSidePanelInputBox" data-testid="agent-input-box">
        <div id="lex-root" contenteditable="true">Existing draft: </div>
        <button type="button" data-testid="send-button">Send</button>
      </div>
    </div>
  `;
  const h = mount(html, {
    modules: { i18n: true, claudeUxLongPasteAttach: true },
    config: { longPasteThreshold: 1000 }
  });

  let attachments = [];
  const attachedFiles = [];
  const inputBoxEl = h.doc.getElementById('antigravity.agentSidePanelInputBox');
  const lexRoot = h.doc.getElementById('lex-root');
  const mockRef = {
    current: {
      attachFiles: async (files) => {
        for (const f of files) {
          attachedFiles.push(f);
          attachments.push({
            mimeType: f.type,
            description: f.name,
            uri: `file:///brain/conv-1/.user_uploaded/${f.name}`
          });
        }
      },
      getMediaAttachments: () => attachments.slice(),
      setMediaAttachments: (next) => {
        attachments = Array.isArray(next) ? next.slice() : [];
      }
    }
  };
  inputBoxEl.__reactFiber$test = {
    memoizedProps: { value: { inputBoxRef: mockRef } },
    return: null
  };

  const dispatchPaste = (target, text, opts = {}) => {
    const ev = new h.window.Event('paste', { bubbles: true, cancelable: true });
    if (opts.altKey) Object.defineProperty(ev, 'altKey', { value: true });
    Object.defineProperty(ev, 'clipboardData', {
      value: {
        files: opts.files || [],
        items: opts.items || [],
        getData: (type) => (type === 'text/plain' ? text : '')
      }
    });
    target.dispatchEvent(ev);
    return ev;
  };

  try {
    /* 1. Error stack trace -> error-log-1.txt */
    const errLog = `TypeError: Cannot read properties of undefined\n    at foo (app.js:10:5)\n    at bar (app.js:22:3)\n${'x'.repeat(1000)}`;
    const ev1 = dispatchPaste(lexRoot, errLog);
    await h.microtasks();
    assert.equal(ev1.defaultPrevented, true);
    assert.equal(attachedFiles.length, 1);
    assert.equal(attachedFiles[0].name, 'error-log-1.txt');
    assert.equal(attachedFiles[0].type, 'text/plain');

    /* Verify undo pill appears and clicking "展开为正文" removes ONLY that attachment & preserves existing draft */
    const pill = h.doc.getElementById('ag-paste-attach-pill');
    assert.ok(pill, 'ephemeral undo pill shown');
    assert.match(pill.textContent, /error-log-1\.txt/);
    const inlineBtn = pill.querySelector('[data-ag-paste-inline="1"]');
    assert.ok(inlineBtn, 'Paste inline button present');
    inlineBtn.click();
    assert.equal(h.doc.getElementById('ag-paste-attach-pill'), null, 'pill dismissed after clicking Paste inline');
    assert.equal(attachments.length, 0, 'attachment removed via setMediaAttachments');
    assert.ok(lexRoot.textContent.startsWith('Existing draft: '), 'preserves pre-existing draft text');
    assert.ok(lexRoot.textContent.includes('TypeError: Cannot read properties of undefined'), 'restores pasted text inline');

    /* 2. Git diff -> git-diff-1.txt */
    const diffText = `diff --git a/foo.js b/foo.js\n--- a/foo.js\n+++ b/foo.js\n@@ -1,2 +1,2 @@\n+${'a'.repeat(1020)}`;
    dispatchPaste(lexRoot, diffText);
    await h.microtasks();
    assert.equal(attachedFiles[1].name, 'git-diff-1.txt');

    /* 3. JSON data -> json-data-1.txt */
    const jsonText = JSON.stringify({ payload: 'j'.repeat(1050), ok: true }, null, 2);
    dispatchPaste(lexRoot, jsonText);
    await h.microtasks();
    assert.equal(attachedFiles[2].name, 'json-data-1.txt');

    /* 4. General code snippet -> snippet-1.txt, then dedup -> snippet-2.txt */
    const codeText = `export function demo() {\n  return "${'k'.repeat(1020)}";\n}`;
    dispatchPaste(lexRoot, codeText);
    await h.microtasks();
    assert.equal(attachedFiles[3].name, 'snippet-1.txt');

    dispatchPaste(lexRoot, codeText);
    await h.microtasks();
    assert.equal(attachedFiles[4].name, 'snippet-2.txt', 'deduplicates colliding semantic filename');

    /* 5. Dispose removes capture paste listener and active undo pill */
    assert.ok(h.doc.getElementById('ag-paste-attach-pill'), 'pill active before dispose');
    h.cleanups.forEach((fn) => fn());
    assert.equal(h.doc.getElementById('ag-paste-attach-pill'), null, 'dispose removes active undo pill');
    attachments = [];
    const evAfterDispose = dispatchPaste(lexRoot, codeText);
    assert.equal(evAfterDispose.defaultPrevented, false, 'disposed listener no longer intercepts paste');
  } finally {
    h.close();
  }
});

test('longPasteAttach: full auto-fallback matrix (disabled, below threshold, altKey, files, >1MB, >=5 attachments, MIME blocked, SSH, excluded editors, silent/reject recovery)', { skip }, async () => {
  const html = `
    <div class="monaco-editor"><div id="monaco-ed" contenteditable="true"></div></div>
    <div class="xterm"><div id="xterm-ed" contenteditable="true"></div></div>
    <div id="antigravity.agentSidePanelInputBox" data-testid="agent-input-box">
      <div id="lex-root" contenteditable="true">Draft: </div>
      <button type="button" data-testid="model-selector-trigger">Model</button>
    </div>
  `;
  const h = mount(html, {
    modules: { claudeUxLongPasteAttach: true },
    config: { longPasteThreshold: 1000 }
  });

  let attachments = [];
  let attachBehavior = 'ok';
  const inputBoxEl = h.doc.getElementById('antigravity.agentSidePanelInputBox');
  const lexRoot = h.doc.getElementById('lex-root');
  const triggerBtn = h.doc.querySelector('button[data-testid="model-selector-trigger"]');
  const mockRef = {
    current: {
      supportedMimeTypes: { 'text/plain': true },
      attachFiles: async (files) => {
        if (attachBehavior === 'reject') throw new Error('disk_full');
        if (attachBehavior === 'silent_noop') return;
        for (const f of files) {
          attachments.push({ description: f.name, mimeType: f.type });
        }
      },
      getMediaAttachments: () => attachments.slice(),
      setMediaAttachments: (next) => {
        attachments = next.slice();
      }
    }
  };
  inputBoxEl.__reactFiber$test = { memoizedProps: { value: { inputBoxRef: mockRef } }, return: null };
  triggerBtn.__reactFiber$test = {
    memoizedProps: { value: { selectedModel: { supportedMimeTypes: { 'text/plain': true } } } },
    return: null
  };

  const firePaste = (target, text, opts = {}) => {
    const ev = new h.window.Event('paste', { bubbles: true, cancelable: true });
    if (opts.altKey) Object.defineProperty(ev, 'altKey', { value: true });
    Object.defineProperty(ev, 'clipboardData', {
      value: {
        files: opts.files || [],
        items: opts.items || [],
        getData: (type) => (type === 'text/plain' ? text : '')
      }
    });
    target.dispatchEvent(ev);
    return ev;
  };

  const longStr = 'a'.repeat(1000);
  try {
    /* 1. Below threshold (999 chars) -> native fallback */
    assert.equal(firePaste(lexRoot, 'a'.repeat(999)).defaultPrevented, false, '< threshold passes through');

    /* 2. Option/Alt held -> native fallback */
    assert.equal(firePaste(lexRoot, longStr, { altKey: true }).defaultPrevented, false, 'altKey bypasses conversion');

    /* 3. Clipboard contains image/file -> native fallback */
    const fakeImg = new h.window.File(['x'], 'shot.png', { type: 'image/png' });
    assert.equal(
      firePaste(lexRoot, longStr, { files: [fakeImg], items: [{ kind: 'file', type: 'image/png' }] }).defaultPrevented,
      false,
      'file clipboard yields to native handler'
    );

    /* 4. Excluded editors (Monaco / xterm) -> native fallback */
    assert.equal(firePaste(h.doc.getElementById('monaco-ed'), longStr).defaultPrevented, false, 'ignores Monaco editor');
    assert.equal(firePaste(h.doc.getElementById('xterm-ed'), longStr).defaultPrevented, false, 'ignores xterm');

    /* 5. > 1 MB UTF-8 payload -> native fallback */
    assert.equal(firePaste(lexRoot, 'z'.repeat(1024 * 1024 + 1)).defaultPrevented, false, '> 1 MB falls back natively');

    /* 6. >= 5 existing attachments -> native fallback */
    attachments = Array.from({ length: 5 }, (_, i) => ({ description: `f-${i}.txt` }));
    assert.equal(firePaste(lexRoot, longStr).defaultPrevented, false, '5 existing attachments falls back natively');
    attachments = [];

    /* 7. Composer or model supportedMimeTypes rejects text/plain -> native fallback */
    mockRef.current.supportedMimeTypes = { 'text/plain': false };
    assert.equal(firePaste(lexRoot, longStr).defaultPrevented, false, 'composer MIME disallow falls back natively');
    mockRef.current.supportedMimeTypes = { 'text/plain': true };

    triggerBtn.__reactFiber$test.memoizedProps.value.selectedModel.supportedMimeTypes = new Map([['text/plain', false]]);
    assert.equal(firePaste(lexRoot, longStr).defaultPrevented, false, 'model MIME disallow falls back natively');
    triggerBtn.__reactFiber$test.memoizedProps.value.selectedModel.supportedMimeTypes = new Map([['text/plain', true]]);

    /* 8. SSH remote window -> native fallback */
    h.doc.title = 'Antigravity [SSH: prod-box]';
    assert.equal(firePaste(lexRoot, longStr).defaultPrevented, false, 'SSH remote window falls back natively');
    h.doc.title = 'Antigravity';

    /* 9. Async attachFiles rejection -> lossless text recovery preserving existing draft */
    attachBehavior = 'reject';
    lexRoot.textContent = 'Keep: ';
    const evRej = firePaste(lexRoot, `ERR_${'b'.repeat(1000)}`);
    assert.equal(evRej.defaultPrevented, true);
    await h.microtasks();
    assert.equal(lexRoot.textContent, `Keep: ERR_${'b'.repeat(1000)}`, 'async rejection restores text losslessly');

    /* 10. Silent no-op resolution (attachment count unchanged) -> lossless text recovery */
    attachBehavior = 'silent_noop';
    lexRoot.textContent = 'Silent: ';
    const rEnd = h.doc.createRange();
    rEnd.selectNodeContents(lexRoot);
    rEnd.collapse(false);
    const sel = h.window.getSelection();
    sel.removeAllRanges();
    sel.addRange(rEnd);
    const evNoop = firePaste(lexRoot, `NOOP_${'c'.repeat(1000)}`);
    assert.equal(evNoop.defaultPrevented, true);
    await h.microtasks();
    assert.equal(lexRoot.textContent, `Silent: NOOP_${'c'.repeat(1000)}`, 'silent no-op restores text losslessly');
    assert.equal(h.doc.getElementById('ag-paste-attach-pill'), null, 'no undo pill on silent failure');
  } finally {
    h.cleanups.forEach((fn) => fn());
    h.close();
  }
});

test('turnEndFold: animates live turn-end collapse, user expand/collapse toggles, and mid-flight reversal cleanly', { skip }, () => {
  const html = `
    <div class="chat-pane">
      <div class="flex flex-col">
        <div data-testid="agent-response">
          <h6 class="sr-only">Agent working</h6>
          <div class="flex flex-col" style="row-gap: 8px">
            <div class="px-2 py-1 proc-a"><div class="prose">Working step</div></div>
            <div class="px-2 py-1 proc-b"><button data-testid="worked-for-collapsible" aria-expanded="false">Worked for 9s</button></div>
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox"></div>
    </div>
  `;
  const h = mount(html, { modules: { claudeUxStepUnfold: false, claudeUxTurnEndFold: true, claudeUxCollapseAnimation: true } });

  const turn = h.doc.querySelector('[data-testid="agent-response"]');
  const body = turn.querySelector('h6').nextElementSibling;
  const procA = body.querySelector('.proc-a');
  const procB = body.querySelector('.proc-b');

  /* Stub layout dimensions so animation branch activates deterministically in jsdom */
  body.getBoundingClientRect = () => ({ width: 520, height: 220, top: 0, left: 0, right: 520, bottom: 220 });
  procA.getBoundingClientRect = () => ({ width: 520, height: 96, top: 0, left: 0, right: 520, bottom: 96 });
  procB.getBoundingClientRect = () => ({ width: 520, height: 42, top: 104, left: 0, right: 520, bottom: 146 });

  /* Transition live working turn -> Agent responded with final answer */
  turn.querySelector('h6').textContent = 'Agent responded';
  const ans = h.doc.createElement('div');
  ans.className = 'px-2 py-1';
  ans.innerHTML = '<div class="prose">Final reply</div>';
  body.appendChild(ans);
  h.window.__t.syncStepStream();

  const bar = turn.querySelector('.ag-turn-proc-bar');
  assert.ok(bar, 'fold bar inserted');
  assert.equal(bar.getAttribute('data-ag-proc-bar-enter'), '1', 'live completion animates fold bar entry');
  assert.equal(procA.getAttribute('data-ag-proc-hidden'), 'true');
  assert.equal(procA.getAttribute('data-ag-proc-anim'), 'collapsing', 'starts height collapse animation');
  assert.equal(procA.style.height, '0px', 'targets 0px height on collapse');
  assert.equal(procB.getAttribute('data-ag-proc-anim'), 'collapsing');

  /* Fire transitionend -> cleans up animation marker and inline styles */
  const endA = Object.assign(new h.window.Event('transitionend'), { propertyName: 'height' });
  const endB = Object.assign(new h.window.Event('transitionend'), { propertyName: 'height' });
  procA.dispatchEvent(endA);
  procB.dispatchEvent(endB);
  assert.equal(procA.getAttribute('data-ag-proc-anim'), null, 'clears collapsing marker after transitionend');
  assert.equal(procA.style.height, '', 'clears inline height after collapse');

  /* Click bar to expand -> starts expanding from 0px, then animates to natural height on frame */
  bar.click();
  assert.equal(procA.getAttribute('data-ag-proc-hidden'), 'false');
  assert.equal(procA.getAttribute('data-ag-proc-anim'), 'expanding');
  assert.equal(procA.style.height, '0px', 'locks starting frame at 0px before paint');
  h.flushFrames();
  assert.equal(procA.style.height, '96px', 'animates smoothly to natural measured height');
  assert.equal(procB.style.height, '42px');

  /* Click bar mid-flight while expanding -> reverses cleanly back to collapsing */
  bar.click();
  assert.equal(procA.getAttribute('data-ag-proc-hidden'), 'true');
  assert.equal(procA.getAttribute('data-ag-proc-anim'), 'collapsing');
  assert.equal(procA.style.height, '0px');

  /* Clean disposal cancels mid-flight animations and removes fold UI */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.querySelectorAll('.ag-turn-proc-bar, [data-ag-proc-anim], [data-ag-proc-hidden]').length, 0);
  h.close();
});

test('fileCards: merges edited turnDiff + final-answer file links, keeps native review card, and powers Open/context menus', { skip }, async () => {
  const html = `
    <section>
      <div>
        <div data-testid="agent-response">
          <h6 class="sr-only">Agent responded</h6>
          <div>
            <div class="flex flex-row"><div data-testid="thinking-collapsible-trigger">Thought for 2s</div></div>
            <div class="relative"><button data-testid="worked-for-collapsible" aria-expanded="false">Worked for 15s</button><div><span>Edited</span></div></div>
            <div class="px-2 py-1">
              <div data-markdown-root="" class="prose">
                Updated <bdi class="context-scope-mention">app.css</bdi> and generated <a href="file:///tmp/demo/report.pdf">report.pdf</a> and inline <code>app.css</code>.
              </div>
            </div>
          </div>
          <div data-testid="turn-cards-container">
            <div data-testid="changed-files-card">1 file changed</div>
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox"></div>
    </section>
  `;
  const h = mount(html, { modules: { claudeUxStepUnfold: false, claudeUxTurnEndFold: true, claudeUxFileCards: true } });

  /* Attach React fiber props on changed-files-card and bdi mention */
  const diffCard = h.doc.querySelector('[data-testid="changed-files-card"]');
  diffCard.__reactFiber$test = {
    memoizedProps: {
      turnDiff: {
        fileDiffs: {
          'file:///tmp/demo/app.css': { additions: 12, deletions: 3 }
        }
      }
    },
    return: null
  };
  const bdi = h.doc.querySelector('bdi.context-scope-mention');
  bdi.__reactFiber$test = {
    memoizedProps: { href: 'file:///tmp/demo/app.css#L10-L20' },
    return: null
  };

  const rpcCalls = [];
  const copied = [];
  Object.defineProperty(h.window.navigator, 'clipboard', {
    value: {
      writeText: async (t) => {
        copied.push(t);
      }
    },
    configurable: true,
    writable: true
  });
  h.window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    if (action === 'statPaths') {
      const stats = {};
      for (const p of payload.paths || []) {
        stats[p] = { exists: true, isDir: false, isFile: true, size: 128 };
      }
      return { ok: true, platform: 'win32', hasVsCode: true, stats };
    }
    if (action === 'fileMenuAction' && payload.op === 'listOpenWith') {
      return {
        ok: true,
        supportsSystemChooser: true,
        apps: [
          { id: 'default', labelZh: '系统默认程序', labelEn: 'Default App' },
          { id: 'vscode', labelZh: 'Visual Studio Code', labelEn: 'Visual Studio Code' }
        ]
      };
    }
    if (action === 'fileMenuAction' && payload.op === 'readContent') {
      return { ok: true, content: 'body { color: #191918; }' };
    }
    return { ok: true };
  };

  h.window.__t.syncStepStream();
  await h.microtasks();
  await h.microtasks();
  h.flushFrames();

  const filesCard = h.doc.querySelector('.ag-turn-files-card');
  assert.ok(filesCard, 'bottom file cards container mounted');
  assert.ok(h.doc.querySelector('[data-testid="changed-files-card"]'), 'native changed-files review card preserved');
  const rows = [...filesCard.querySelectorAll('.ag-tf-row')];
  assert.equal(rows.length, 2, 'deduplicates app.css (#L10-L20 vs turnDiff) and includes report.pdf');
  assert.equal(rows[0].querySelector('.ag-tf-name').textContent, 'app.css');
  assert.match(rows[0].querySelector('.ag-tf-sub').textContent, /\+12.*-3/);
  assert.equal(rows[1].querySelector('.ag-tf-name').textContent, 'report.pdf');
  assert.equal(rows[1].querySelector('.ag-tf-icon').getAttribute('data-kind'), 'pdf');

  /* Clicking Open triggers default open action */
  rows[1].querySelector('[data-ag-tf-open]').click();
  assert.ok(rpcCalls.some((c) => c.action === 'fileMenuAction' && c.payload.op === 'open' && /report\.pdf$/.test(c.payload.targetPath)));

  /* Clicking chevron opens 7-item action menu */
  rows[0].querySelector('[data-ag-tf-more]').click();
  const menu = h.doc.getElementById('ag-file-action-menu');
  assert.ok(menu, 'file action menu rendered');
  const acts = [...menu.querySelectorAll('[data-ag-fm-act]')].map((b) => b.getAttribute('data-ag-fm-act'));
  assert.deepEqual(acts, ['open', 'vscode', 'openWith', 'saveAs', 'copyPath', 'copyContent', 'reveal']);

  /* Open With submenu loads detected apps + system chooser */
  menu.querySelector('[data-ag-fm-act="openWith"]').click();
  await h.microtasks();
  await h.microtasks();
  const sub = h.doc.getElementById('ag-file-openwith-sub');
  assert.ok(sub, 'Open With submenu rendered');
  assert.ok(sub.querySelector('[data-ag-ow-app="system-chooser"]'));

  /* Copy Path and Copy File Contents work */
  menu.querySelector('[data-ag-fm-act="copyPath"]').click();
  await h.microtasks();
  assert.ok(/app\.css$/.test(copied[0]));

  rows[0].querySelector('[data-ag-tf-more]').click();
  h.doc.querySelector('#ag-file-action-menu [data-ag-fm-act="copyContent"]').click();
  await h.microtasks();
  await h.microtasks();
  assert.equal(copied[1], 'body { color: #191918; }');

  /* Right-clicking inline bdi mention opens the same menu */
  const ctxEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 });
  bdi.dispatchEvent(ctxEv);
  assert.equal(ctxEv.defaultPrevented, true, 'intercepts native contextmenu on filename mention');
  assert.ok(h.doc.getElementById('ag-file-action-menu'));

  /* Right-clicking matching inline <code> resolves to tracked file in same turn */
  h.doc.getElementById('ag-file-action-menu').remove();
  const inlineCode = h.doc.querySelector('.prose code');
  const codeEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 140, clientY: 180 });
  inlineCode.dispatchEvent(codeEv);
  assert.equal(codeEv.defaultPrevented, true, 'intercepts contextmenu on matching inline code filename');
  assert.ok(h.doc.getElementById('ag-file-action-menu'));

  /* Clean disposal removes cards, menus, and listeners */
  h.cleanups.forEach((fn) => fn());
  assert.equal(h.doc.querySelector('.ag-turn-files-card'), null);
  assert.equal(h.doc.getElementById('ag-file-action-menu'), null);
  assert.equal(h.doc.getElementById('ag-file-openwith-sub'), null);
  h.close();
});

test('daemon file action helpers enforce credential/OS boundaries and reject binary copyContent', async () => {
  const { pathToFileURL } = await import('node:url');
  const osMod = await import('node:os');
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);
  assert.equal(daemon.isBlockedOsOrCredentialPath(path.join(osMod.homedir(), '.ssh', 'id_ed25519')), true);
  assert.equal(daemon.isBlockedOsOrCredentialPath(path.join(osMod.homedir(), '.gemini', 'AGENTS.md')), false);

  const tmpDir = fs.mkdtempSync(path.join(osMod.tmpdir(), 'ac-filecards-'));
  try {
    const txtFile = path.join(tmpDir, 'notes.md');
    const binFile = path.join(tmpDir, 'sample.pdf');
    fs.writeFileSync(txtFile, '# Hello\nWorld', 'utf8');
    fs.writeFileSync(binFile, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02]));

    const st = daemon.statConversationPaths([txtFile, binFile, path.join(tmpDir, 'missing.txt')]);
    assert.equal(st.ok, true);
    assert.equal(st.stats[txtFile].exists, true);
    assert.equal(st.stats[txtFile].ext, '.md');
    assert.equal(st.stats[path.join(tmpDir, 'missing.txt')].exists, false);

    const txtRes = daemon.readConversationFileContent(txtFile);
    assert.equal(txtRes.ok, true);
    assert.equal(txtRes.content, '# Hello\nWorld');

    const binRes = daemon.readConversationFileContent(binFile);
    assert.equal(binRes.ok, false);
    assert.equal(binRes.error, 'binary_file');

    const missingPath = path.join(tmpDir, 'does-not-exist.txt');
    const missOpen = await daemon.openLocalFileWithDefault(missingPath);
    assert.equal(missOpen.ok, false);
    assert.equal(missOpen.error, 'not_found');

    const missVs = await daemon.openLocalFileInVsCode(missingPath);
    assert.equal(missVs.ok, false);
    assert.equal(missVs.error, 'not_found');

    const missReveal = await daemon.revealLocalPath(missingPath);
    assert.equal(missReveal.ok, false);
    assert.equal(missReveal.error, 'not_found');

    /* Security hardening: block .env secrets (allow .env.example) and refuse direct OS execution of scripts */
    assert.equal(daemon.isBlockedOsOrCredentialPath(path.join(tmpDir, '.env')), true);
    assert.equal(daemon.isBlockedOsOrCredentialPath(path.join(tmpDir, '.env.production')), true);
    assert.equal(daemon.isBlockedOsOrCredentialPath(path.join(tmpDir, '.env.example')), false);
    const cmdFile = path.join(tmpDir, 'run.command');
    fs.writeFileSync(cmdFile, '#!/bin/sh\necho hi\n', 'utf8');
    const blockedOpen = await daemon.openLocalFileWithDefault(cmdFile);
    assert.equal(blockedOpen.ok, false);
    assert.equal(blockedOpen.error, 'blocked_executable_type');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fileCards: toggle button, scroll close, keyboard nav, thinking exclusion, and expanded review right-click', { skip }, async () => {
  const html = `
    <section>
      <div class="chat-scroll-pane">
        <div data-testid="agent-response">
          <h6 class="sr-only">Agent responded</h6>
          <div>
            <div class="thinking-wrap">
              <button data-testid="thinking-collapsible-trigger">Thought for 1s</button>
              <div class="thinking-body">
                Checking <a href="file:///tmp/demo/thought-only.log">thought-only.log</a> before replying.
              </div>
            </div>
            <div class="px-2 py-1">
              <div data-markdown-root="" class="prose">
                Ready: <a href="file:///tmp/demo/final.md">final.md</a>.
              </div>
            </div>
          </div>
          <div data-testid="turn-cards-container">
            <div data-testid="changed-files-card">
              <div class="review-row"><span title="file:///tmp/demo/app.css">app.css</span><span>+2 -1</span></div>
            </div>
          </div>
        </div>
      </div>
      <div id="antigravity.agentSidePanelInputBox"></div>
    </section>
  `;
  const h = mount(html, { modules: { claudeUxStepUnfold: false, claudeUxTurnEndFold: true, claudeUxFileCards: true } });

  const diffCard = h.doc.querySelector('[data-testid="changed-files-card"]');
  diffCard.__reactFiber$test = {
    memoizedProps: {
      turnDiff: {
        fileDiffs: {
          'file:///tmp/demo/app.css': { additions: 2, deletions: 1 }
        }
      }
    },
    return: null
  };

  const rpcCalls = [];
  const copied = [];
  Object.defineProperty(h.window.navigator, 'clipboard', {
    value: { writeText: async (t) => copied.push(t) },
    configurable: true,
    writable: true
  });
  h.window.__agProjectCall = async (action, payload) => {
    rpcCalls.push({ action, payload });
    if (action === 'statPaths') {
      const stats = {};
      for (const p of payload.paths || []) {
        stats[p] = { exists: true, isDir: false, isFile: true, size: 64 };
      }
      return { ok: true, platform: 'win32', hasVsCode: true, stats };
    }
    if (action === 'fileMenuAction' && payload.op === 'listOpenWith') {
      return {
        ok: true,
        supportsSystemChooser: true,
        apps: [{ id: 'default', labelZh: '系统默认程序', labelEn: 'Default App' }]
      };
    }
    return { ok: true };
  };

  h.window.__t.syncStepStream();
  await h.microtasks();
  h.flushFrames();

  const names = [...h.doc.querySelectorAll('.ag-tf-row .ag-tf-name')].map((el) => el.textContent);
  assert.deepEqual(names, ['app.css', 'final.md'], 'excludes thinking block links while keeping edited + final answer files');

  const firstRow = h.doc.querySelector('.ag-tf-row');
  const moreBtn = firstRow.querySelector('[data-ag-tf-more]');

  /* Clicking chevron opens menu and marks active row; second click toggles closed */
  moreBtn.click();
  assert.ok(h.doc.getElementById('ag-file-action-menu'));
  assert.equal(firstRow.getAttribute('data-ag-tf-active'), '1');
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'true');
  moreBtn.click();
  assert.equal(h.doc.getElementById('ag-file-action-menu'), null, 'second click toggles menu closed');
  assert.equal(firstRow.getAttribute('data-ag-tf-active'), null);
  assert.equal(moreBtn.getAttribute('aria-expanded'), null);

  /* Keyboard navigation: ArrowDown -> ArrowRight -> ArrowLeft -> Enter -> Escape */
  moreBtn.click();
  const kd = (key) => h.doc.dispatchEvent(new h.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  kd('ArrowDown'); // open
  kd('ArrowDown'); // vscode
  kd('ArrowDown'); // openWith
  let menu = h.doc.getElementById('ag-file-action-menu');
  assert.equal(menu.querySelector('.ag-fm-item[data-active="1"]').getAttribute('data-ag-fm-act'), 'openWith');
  kd('ArrowRight');
  await h.microtasks();
  await h.microtasks();
  const sub = h.doc.getElementById('ag-file-openwith-sub');
  assert.ok(sub && sub.querySelector('.ag-fm-item[data-active="1"]'), 'ArrowRight opens Open With submenu focused');
  kd('ArrowLeft');
  assert.equal(h.doc.getElementById('ag-file-openwith-sub'), null, 'ArrowLeft closes submenu');
  kd('ArrowDown'); // saveAs
  kd('ArrowDown'); // copyPath
  kd('Enter');
  await h.microtasks();
  assert.ok(/app\.css$/.test(copied[0]), 'Enter invokes active copyPath item');

  /* Scroll outside menu dismisses open menu */
  moreBtn.click();
  assert.ok(h.doc.getElementById('ag-file-action-menu'));
  h.doc.querySelector('.chat-scroll-pane').dispatchEvent(new h.window.Event('scroll', { bubbles: false }));
  assert.equal(h.doc.getElementById('ag-file-action-menu'), null, 'scrolling chat pane closes menu');

  /* Right-click filename inside expanded native changed-files-card */
  const reviewFileSpan = diffCard.querySelector('.review-row span');
  const revEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 90 });
  reviewFileSpan.dispatchEvent(revEv);
  assert.equal(revEv.defaultPrevented, true, 'right-clicking file inside native review card opens action menu');
  assert.ok(h.doc.getElementById('ag-file-action-menu'));
  kd('Escape');
  assert.equal(h.doc.getElementById('ag-file-action-menu'), null, 'Escape closes menu');

  /* Near bottom viewport, chevron menu flips cleanly above the button instead of covering it */
  moreBtn.getBoundingClientRect = () => ({ left: 600, top: 700, right: 630, bottom: 728, width: 30, height: 28 });
  moreBtn.click();
  const bottomMenu = h.doc.getElementById('ag-file-action-menu');
  assert.ok(bottomMenu);
  assert.ok(parseInt(bottomMenu.style.top, 10) < 700, 'menu flips above button when near viewport bottom');
  moreBtn.click();

  /* Unified context menu: right-clicking a [data-uri] step pill or Fiber artifact card opens #ag-file-action-menu */
  const stepPill = h.doc.createElement('span');
  stepPill.setAttribute('data-uri', 'file:///tmp/demo/step.ts');
  stepPill.textContent = 'step.ts';
  h.doc.querySelector('[data-testid="agent-response"]').appendChild(stepPill);
  const stepEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 110 });
  stepPill.dispatchEvent(stepEv);
  assert.equal(stepEv.defaultPrevented, true, 'unified fileCards menu intercepts [data-uri] step pills');
  assert.ok(h.doc.getElementById('ag-file-action-menu'));
  kd('Escape');

  const artWrap = h.doc.createElement('div');
  artWrap.setAttribute('data-testid', 'bubble-artifact-cards');
  const artCard = h.doc.createElement('div');
  artCard.textContent = 'Demo Plan';
  artCard.__reactFiber$test = { memoizedProps: { uri: 'file:///tmp/demo/plan.md' }, return: null };
  artWrap.appendChild(artCard);
  h.doc.querySelector('[data-testid="agent-response"]').appendChild(artWrap);
  const artEv = new h.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 95, clientY: 115 });
  artCard.dispatchEvent(artEv);
  assert.equal(artEv.defaultPrevented, true, 'unified fileCards menu intercepts Fiber artifact cards');
  assert.ok(h.doc.getElementById('ag-file-action-menu'));
  kd('Escape');

  h.cleanups.forEach((fn) => fn());
  h.close();
});

test('pluginUpdater: Settings bottom check section, startup/periodic popup, Skip/Remind/Update actions', { skip }, async () => {
  const settingsHtml = `
    <div data-testid="settings-dialog">
      <div data-testid="settings-sidebar">
        <button data-testid="settings-nav-item-Appearance">Appearance</button>
      </div>
      <div data-testid="settings-content"><div>Panel</div></div>
    </div>
  `;
  const rpcLog = [];
  let stateObj = {
    ok: true,
    currentVersion: '3.1.16',
    remoteVersion: '3.1.17',
    localSha: 'aaa1111',
    localFullSha: 'aaa1111000000000000000000000000000000000',
    remoteSha: 'bbb2222',
    remoteFullSha: 'bbb2222000000000000000000000000000000000',
    branch: 'main',
    targetRef: 'origin/main',
    hasUpdate: true,
    behindCount: 2,
    commits: [
      { sha: 'bbb2222', subject: 'feat: polish sidebar spacing' },
      { sha: 'ccc3333', subject: 'fix: handle CJK clipboard paste' }
    ],
    isDirty: false,
    canAutoApply: true,
    skippedRef: '',
    isSkipped: false,
    lastCheckAt: Date.now() - 13 * 60 * 60 * 1000,
    lastCheckOk: true
  };

  const h = mount(settingsHtml, {
    modules: { i18n: false },
    beforeEval: (win) => {
      win.__agProjectCall = async (action, payload) => {
        rpcLog.push({ action, payload });
        if (action === 'getPluginUpdateState') return { ...stateObj };
        if (action === 'checkPluginUpdates') {
          stateObj = { ...stateObj, lastCheckAt: Date.now(), isSkipped: Boolean(stateObj.skippedRef && stateObj.skippedRef === stateObj.remoteFullSha) };
          return { ...stateObj };
        }
        if (action === 'skipPluginUpdate') {
          stateObj = { ...stateObj, skippedRef: payload.ref, isSkipped: true };
          return { ok: true, skippedRef: payload.ref };
        }
        if (action === 'applyPluginUpdate') {
          stateObj = {
            ...stateObj,
            currentVersion: '3.1.17',
            localSha: 'bbb2222',
            hasUpdate: false,
            behindCount: 0,
            commits: [],
            skippedRef: '',
            isSkipped: false
          };
          return { ok: true, updated: true, previousVersion: '3.1.16', newVersion: '3.1.17', previousSha: 'aaa1111', newSha: 'bbb2222' };
        }
        return { ok: true };
      };
    }
  });

  try {
    /* Session check key is only marked after startup check completes cleanly (not prematurely) */
    assert.equal(h.window.sessionStorage.getItem('ag-ac-update-session-checked'), null);
    await h.microtasks();

    /* Open Settings -> UI Enhancements -> bottom Updates section is rendered */
    const navBtn = h.doc.getElementById('ag-claude-ux-settings-nav')?.querySelector('button');
    assert.ok(navBtn);
    navBtn.click();
    const panel = h.doc.getElementById('ag-claude-ux-settings-panel');
    const wrap = panel.querySelector('.ag-cux-settings-wrap');
    const updSection = wrap.querySelector('[data-ag-cux-update-section="1"]');
    assert.ok(updSection, 'Updates & Version section renders at bottom of Settings');
    assert.equal(wrap.lastElementChild, updSection, 'Updates section is the last block in Settings');
    assert.ok(updSection.querySelector('[data-ag-cux-check-update="1"]'));

    /* Manual check triggers force=true and pops up #ag-claude-update-modal */
    updSection.querySelector('[data-ag-cux-check-update="1"]').click();
    await h.microtasks();
    await h.microtasks();
    assert.ok(rpcLog.some((x) => x.action === 'checkPluginUpdates' && x.payload.force === true && x.payload.reason === 'manual'));
    let modal = h.doc.getElementById('ag-claude-update-modal');
    assert.ok(modal, 'update popup opens when update is found');
    assert.match(modal.textContent, /v3\.1\.16[\s\S]*v3\.1\.17/);
    assert.match(modal.textContent, /feat: polish sidebar spacing/);

    /* Clicking close (×) also suppresses automatic popups for same SHA in current session */
    modal.querySelector('[data-ag-upd-close]').click();
    assert.equal(h.doc.getElementById('ag-claude-update-modal'), null);
    await h.window.__t.triggerPluginUpdateCheck({ force: false, reason: 'periodic', openModalOnUpdate: true });
    assert.equal(h.doc.getElementById('ag-claude-update-modal'), null, 'closing popup remembers remind-later for current session');

    /* Manual check still opens modal despite Remind Later, and Skip Version calls skipPluginUpdate */
    updSection.querySelector('[data-ag-cux-check-update="1"]').click();
    await h.microtasks();
    await h.microtasks();
    modal = h.doc.getElementById('ag-claude-update-modal');
    assert.ok(modal);
    modal.querySelector('[data-ag-upd-skip]').click();
    await h.microtasks();
    assert.ok(rpcLog.some((x) => x.action === 'skipPluginUpdate' && x.payload.ref === stateObj.remoteFullSha));
    assert.equal(h.doc.getElementById('ag-claude-update-modal'), null);

    /* Skipped version does not auto-popup even if Remind Later ref changes */
    h.window.__agAcUpdateRemindLaterRef = '';
    await h.window.__t.triggerPluginUpdateCheck({ force: false, reason: 'startup', openModalOnUpdate: true });
    assert.equal(h.doc.getElementById('ag-claude-update-modal'), null, 'skipped version suppresses auto popup');

    /* Manual View Update on skipped version offers Resume reminders -> restores Skip button */
    updSection.querySelector('[data-ag-cux-open-update]').click();
    modal = h.doc.getElementById('ag-claude-update-modal');
    assert.ok(modal);
    const unskipBtn = modal.querySelector('[data-ag-upd-unskip]');
    assert.ok(unskipBtn, 'skipped state shows Resume reminders button');
    unskipBtn.click();
    await h.microtasks();
    assert.ok(rpcLog.some((x) => x.action === 'skipPluginUpdate' && x.payload.ref === ''));
    assert.ok(h.doc.querySelector('#ag-claude-update-modal [data-ag-upd-skip]'), 'unskipping restores Skip button');

    /* Update now calls applyPluginUpdate and transitions Settings badge cleanly */
    h.doc.querySelector('#ag-claude-update-modal [data-ag-upd-apply]').click();
    await h.microtasks();
    await h.microtasks();
    assert.ok(rpcLog.some((x) => x.action === 'applyPluginUpdate'));
    assert.equal(h.doc.getElementById('ag-claude-update-modal'), null, 'modal closes after update applies');
    assert.match(updSection.textContent, /3\.1\.17/);
  } finally {
    h.cleanups.forEach((fn) => fn());
    h.close();
  }
});

test('daemon plugin update helpers: startup/12h periodic check, skip tracking, dirty/branch guards, and ff-only apply', async () => {
  const { pathToFileURL } = await import('node:url');
  const osMod = await import('node:os');
  const daemon = await import(pathToFileURL(path.join(REPO, 'core', 'daemon.mjs')).href);

  const tmpRepo = fs.mkdtempSync(path.join(osMod.tmpdir(), 'ac-updater-'));
  const stateFile = path.join(tmpRepo, 'update-state.json');
  try {
    fs.mkdirSync(path.join(tmpRepo, '.git'));
    fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ version: '3.1.16' }), 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'install.mjs'), '//', 'utf8');
    fs.mkdirSync(path.join(tmpRepo, 'core'));
    fs.mkdirSync(path.join(tmpRepo, 'user'));
    fs.mkdirSync(path.join(tmpRepo, 'rules'));
    fs.writeFileSync(path.join(tmpRepo, 'core', 'daemon.mjs'), '//', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'core', 'runtime.js'), '//', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'core', 'base.css'), '', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'user', 'custom.js'), '//', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'user', 'custom.css'), '', 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'rules', 'claude-execution-sync.md'), '# rule', 'utf8');

    let branch = 'main';
    let canFf = true;
    let dirty = '';
    let behind = '2';
    let remoteFull = '2222222222222222222222222222222222222222';
    let remoteShort = '2222222';
    let localFull = '1111111111111111111111111111111111111111';
    let localShort = '1111111';
    let remoteVer = '3.1.17';
    let fetchCount = 0;

    const mockGit = async (args) => {
      const cmd = args.join(' ');
      if (cmd === 'rev-parse --abbrev-ref HEAD') return { ok: true, stdout: branch };
      if (cmd === 'rev-parse HEAD') return { ok: true, stdout: localFull };
      if (cmd === 'rev-parse --short HEAD') return { ok: true, stdout: localShort };
      if (cmd === 'status --porcelain') return { ok: true, stdout: dirty };
      if (cmd === 'fetch origin main --quiet') {
        fetchCount += 1;
        return { ok: true, stdout: '' };
      }
      if (cmd === 'rev-parse origin/main') return { ok: true, stdout: remoteFull };
      if (cmd === 'rev-parse --short origin/main') return { ok: true, stdout: remoteShort };
      if (cmd === 'rev-list --count HEAD..origin/main') return { ok: true, stdout: behind };
      if (cmd.startsWith('log ')) return { ok: true, stdout: '2222222\tfeat: release 3.1.17\n3333333\tfix: minor bug' };
      if (cmd === 'show origin/main:package.json') return { ok: true, stdout: JSON.stringify({ version: remoteVer }) };
      if (cmd === 'merge-base --is-ancestor HEAD origin/main') return { ok: canFf, stdout: '' };
      if (cmd === 'merge --ff-only origin/main --quiet') {
        localFull = remoteFull;
        localShort = remoteShort;
        behind = '0';
        fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ version: remoteVer }), 'utf8');
        return { ok: true, stdout: '' };
      }
      return { ok: false, error: `unexpected_git:${cmd}` };
    };

    const t0 = 1_700_000_000_000;
    const r1 = await daemon.checkPluginUpdates({ force: false, reason: 'startup' }, { repoRoot: tmpRepo, stateFile, gitRunner: mockGit, now: () => t0 });
    assert.equal(r1.ok, true);
    assert.equal(r1.hasUpdate, true);
    assert.equal(r1.behindCount, 2);
    assert.equal(r1.remoteVersion, '3.1.17');
    assert.equal(r1.commits.length, 2);
    assert.equal(fetchCount, 1);

    /* Periodic check within 12h uses cache without git fetch */
    const rCached = await daemon.checkPluginUpdates(
      { force: false, reason: 'periodic' },
      { repoRoot: tmpRepo, stateFile, gitRunner: mockGit, now: () => t0 + 2 * 60 * 60 * 1000 }
    );
    assert.equal(rCached.cached, true);
    assert.equal(fetchCount, 1);

    /* Periodic check >= 12h fetches again */
    await daemon.checkPluginUpdates(
      { force: false, reason: 'periodic' },
      { repoRoot: tmpRepo, stateFile, gitRunner: mockGit, now: () => t0 + daemon.UPDATE_CHECK_INTERVAL_MS + 1000 }
    );
    assert.equal(fetchCount, 2);

    /* Skip version persists until remote SHA changes */
    daemon.skipPluginUpdateVersion(remoteFull, { stateFile });
    const rSkip = await daemon.checkPluginUpdates({ force: true, reason: 'manual' }, { repoRoot: tmpRepo, stateFile, gitRunner: mockGit, now: () => t0 + daemon.UPDATE_CHECK_INTERVAL_MS + 2000 });
    assert.equal(rSkip.isSkipped, true);

    /* Dirty repo blocks applyPluginUpdate safely */
    dirty = ' M user/custom.js';
    const dirtyRes = await daemon.applyPluginUpdate({ repoRoot: tmpRepo, stateFile, gitRunner: mockGit, runSyncUpgrade: false });
    assert.equal(dirtyRes.ok, false);
    assert.equal(dirtyRes.error, 'dirty_worktree');

    /* Diverged local branch (even main) disables auto apply cleanly */
    dirty = '';
    branch = 'feat/custom';
    canFf = false;
    const brRes = await daemon.applyPluginUpdate({ repoRoot: tmpRepo, stateFile, gitRunner: mockGit, runSyncUpgrade: false });
    assert.equal(brRes.ok, false);
    assert.equal(brRes.error, 'non_main_branch:feat/custom');

    branch = 'main';
    canFf = false;
    const divMainCheck = await daemon.checkPluginUpdates({ force: true, reason: 'manual' }, { repoRoot: tmpRepo, stateFile, gitRunner: mockGit, now: () => t0 + daemon.UPDATE_CHECK_INTERVAL_MS + 3000 });
    assert.equal(divMainCheck.canAutoApply, false);

    /* Clean main branch applies ff-only update cleanly */
    canFf = true;
    const okRes = await daemon.applyPluginUpdate({ repoRoot: tmpRepo, stateFile, gitRunner: mockGit, runSyncUpgrade: false });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updated, true);
    assert.equal(okRes.newVersion, '3.1.17');
    const stAfter = daemon.getCachedPluginUpdateState({ repoRoot: tmpRepo, stateFile });
    assert.equal(stAfter.hasUpdate, false);
    assert.equal(stAfter.isSkipped, false);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
