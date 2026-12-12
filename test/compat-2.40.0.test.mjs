/**
 * Compatibility regression for Antigravity v2.40.0 model selector:
 * 1. New official Fiber props `emptyMessage`, `isModePresetsActive`, `showModelQuota` are recognized
 *    and must not flag unknown-field drift on the Native menu row.
 * 2. `isModePresetsActive === true` makes the custom layered menu step aside (hard gap).
 * 3. An empty model list carrying `emptyMessage` (not loading) defers to the native menu.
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
    ...extraApi
  };
  if (Array.isArray(api.modelOptions) && !api.modelOptions.length) api.selectedModel = null;
  const triggerBtn = doc.querySelector('button[data-testid="model-selector-trigger"]');
  triggerBtn.__reactFiber$v240 = { memoizedProps: { value: api }, return: null };
  window.ctx = { dict: {}, modules: { i18n: true, claudeUxModelMenu: true }, onCleanup: () => {} };
  window.eval(customJsSrc);
  return { dom, window, doc, triggerBtn };
}

function customMenuOpen(doc) {
  const pop = doc.getElementById('ag-claude-model-popover');
  return Boolean(pop && pop.getAttribute('data-open') === 'true');
}

test('[v2.40 model props] emptyMessage / isModePresetsActive / showModelQuota defaults raise no drift dot', { skip: skipDom }, async () => {
  const { dom, window, doc, triggerBtn } = bootDom({ emptyMessage: 'No models available' });
  try {
    triggerBtn.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(customMenuOpen(doc), true, 'custom layered menu opens normally');
    const nativeRow = doc.querySelector('#ag-claude-model-popover [data-ag-cm-native="1"]');
    assert.ok(nativeRow, 'native menu row is present');
    assert.equal(nativeRow.getAttribute('data-ag-cm-native-gaps'), null, 'v2.40 props must NOT flag unknown-field drift');
    assert.equal(nativeRow.querySelector('.ag-cm-dot'), null, 'native menu row must NOT show drift dot');
  } finally {
    try { window.__agClaudeUxDispose(); } catch {}
    dom.window.close();
  }
});

test('[v2.40 isModePresetsActive=true] custom menu defers to the native mode-presets menu', { skip: skipDom }, async () => {
  const { dom, window, doc, triggerBtn } = bootDom({ isModePresetsActive: true });
  try {
    triggerBtn.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(customMenuOpen(doc), false, 'isModePresetsActive must NOT open the custom layered menu');
  } finally {
    try { window.__agClaudeUxDispose(); } catch {}
    dom.window.close();
  }
});

test('[v2.40 emptyMessage] empty model list with official message defers to native menu', { skip: skipDom }, async () => {
  const { dom, window, doc, triggerBtn } = bootDom({ modelOptions: [], emptyMessage: 'Your organization has not enabled any models' });
  try {
    triggerBtn.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(customMenuOpen(doc), false, 'empty list + emptyMessage must NOT open the custom layered menu');
  } finally {
    try { window.__agClaudeUxDispose(); } catch {}
    dom.window.close();
  }
});
