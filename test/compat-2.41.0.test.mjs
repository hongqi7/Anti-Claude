/**
 * Compatibility regression for Antigravity v2.41.0 / v2.41.1:
 * 1. `hideHeaderRefresh` Fiber prop on model selector is recognized with no drift dot.
 * 2. When `hideHeaderRefresh` is false and `refreshModels` is provided, the layered model
 *    menu header shows a manual refresh button that calls `refreshModels()`.
 * 3. When `hideHeaderRefresh` is true, the header refresh button is omitted.
 * 4. Overview panel shortcut toolbar adapts to 5 tiles (single 5-column row for Review,
 *    Files, Terminal, Browser, Plugins) and 6+ tiles (balanced 3-column grid).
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
  JSDOM = createRequire(import.meta.url)('jsdom').JSDOM;
} catch {}
const skipDom = JSDOM ? false : 'jsdom not installed';

function bootDom(extraApi = {}) {
  const customJsSrc = fs.readFileSync(path.join(REPO, 'user', 'custom.js'), 'utf8');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="root">
        <div id="antigravity.agentSidePanelInputBox">
          <button type="button" data-testid="model-selector-trigger">Gemini 4 Neon High</button>
        </div>
      </div>
    </body></html>`,
    { runScripts: 'outside-only', url: 'https://127.0.0.1:61999/' }
  );
  const { window } = dom;
  const doc = window.document;
  const modelOptions = [
    { label: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-high', value: 1532, disabled: false },
    { label: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon-xhigh', value: 1535, disabled: false },
    { label: 'Gemini 4 Carbon (High)', modelId: 'gemini-4-carbon-high', value: 1520, disabled: false }
  ];
  const api = {
    modelOptions,
    customModels: [],
    selectedModel: modelOptions[0],
    setSelectedModel: () => {},
    open: false,
    setIsOpen: () => {},
    isModelListLoading: false,
    emptyMessage: undefined,
    isModePresetsActive: false,
    showModelQuota: true,
    hideHeaderRefresh: false,
    refreshModels: () => {},
    ...extraApi
  };
  const triggerBtn = doc.querySelector('button[data-testid="model-selector-trigger"]');
  triggerBtn.__reactFiber$v241 = { memoizedProps: { value: api }, return: null };
  window.ctx = { dict: {}, modules: { i18n: true, claudeUxModelMenu: true }, onCleanup: () => {} };
  window.eval(customJsSrc);
  return { dom, window, doc, triggerBtn };
}

test('[v2.41 hideHeaderRefresh=false] no drift dot and header refresh button invokes refreshModels', { skip: skipDom }, async () => {
  let refreshCalls = 0;
  const { dom, window, doc, triggerBtn } = bootDom({
    hideHeaderRefresh: false,
    refreshModels: () => {
      refreshCalls += 1;
      return Promise.resolve();
    }
  });
  try {
    triggerBtn.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));

    const pop = doc.getElementById('ag-claude-model-popover');
    assert.equal(pop.getAttribute('data-open'), 'true');

    const nativeRow = pop.querySelector('[data-ag-cm-native="1"]');
    assert.ok(nativeRow, 'native menu row is present');
    assert.equal(nativeRow.getAttribute('data-ag-cm-native-gaps'), null, 'hideHeaderRefresh must NOT flag unknown-field drift');
    assert.equal(nativeRow.querySelector('.ag-cm-dot'), null, 'native menu row must NOT show drift dot');

    const refreshBtn = pop.querySelector('[data-ag-cm-refresh="1"]');
    assert.ok(refreshBtn, 'header refresh button should render when hideHeaderRefresh is false');
    refreshBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(refreshCalls, 1, 'clicking header refresh must invoke api.refreshModels()');
  } finally {
    try { window.__agClaudeUxDispose(); } catch {}
    dom.window.close();
  }
});

test('[v2.41 hideHeaderRefresh=true] omits header refresh button without drift dot', { skip: skipDom }, async () => {
  const { dom, window, doc, triggerBtn } = bootDom({ hideHeaderRefresh: true });
  try {
    triggerBtn.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));

    const pop = doc.getElementById('ag-claude-model-popover');
    assert.equal(pop.getAttribute('data-open'), 'true');
    assert.equal(pop.querySelector('[data-ag-cm-refresh="1"]'), null, 'header refresh button must be omitted when hideHeaderRefresh is true');
    assert.equal(pop.querySelector('[data-ag-cm-native="1"] .ag-cm-dot'), null);
  } finally {
    try { window.__agClaudeUxDispose(); } catch {}
    dom.window.close();
  }
});

test('[v2.41 Overview 5-tile shortcut grid] custom.css adapts 5 tiles to single row and 6+ tiles to 3-col grid', () => {
  const css = fs.readFileSync(path.join(REPO, 'user', 'custom.css'), 'utf8');
  assert.match(
    css,
    /\[data-ag-ov-shortcuts="1"\]:has\(>\s*button\[data-testid\^="overview-panel-row-"\]:nth-child\(5\):last-child\)\s*\{[\s\S]*?grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\)/,
    '5-tile shortcut bar must switch to 5-column single row'
  );
  assert.match(
    css,
    /\[data-ag-ov-shortcuts="1"\]:has\(>\s*button\[data-testid\^="overview-panel-row-"\]:nth-child\(6\)\)\s*\{[\s\S]*?grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/,
    '6+ shortcut tiles must switch to balanced 3-column grid'
  );
});
