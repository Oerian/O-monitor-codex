/**
 * @fileoverview O-monitor for Codex 窗口桥接兼容导出与宿主主题探针 (`window-bridge.mjs`)。
 */

import { HOST_THEME_CSS_VARS } from '../shared/host-theme.mjs';

export * from './codex-window-bridge.mjs';

export function buildHostThemeProbeSnippet() {
  const varNamesJson = JSON.stringify(HOST_THEME_CSS_VARS);
  return `(() => {
    try {
      if (typeof document === 'undefined' || typeof window === 'undefined') return null;
      const root = document.documentElement;
      const body = document.body;
      const wb = typeof document.querySelector === 'function' ? document.querySelector('.monaco-workbench') : null;
      const getCs = (el) => {
        if (!el || typeof window.getComputedStyle !== 'function') return null;
        try { return window.getComputedStyle(el); } catch { return null; }
      };
      const rootCs = getCs(root);
      const bodyCs = getCs(body);
      const wbCs = getCs(wb);
      const readCssVar = (name) => {
        for (const cs of [rootCs, bodyCs, wbCs]) {
          const v = String(cs?.getPropertyValue?.(name) || '').trim();
          if (v) return v;
        }
        return '';
      };
      const vars = {};
      for (const name of ${varNamesJson}) {
        const val = readCssVar(name);
        if (val) vars[name] = val;
      }
      const pick = (...names) => {
        for (const n of names) {
          const v = readCssVar(n);
          if (v) return v;
        }
        return '';
      };
      if (!vars['--background']) {
        const mapped = [
          ['--background', pick('--vscode-sideBar-background', '--vscode-editor-background', '--vscode-panel-background')],
          ['--card', pick('--vscode-editorWidget-background', '--vscode-sideBar-background', '--vscode-editor-background')],
          ['--foreground', pick('--vscode-foreground', '--vscode-editor-foreground')],
          ['--muted-foreground', pick('--vscode-descriptionForeground', '--vscode-sideBarTitle-foreground')],
          ['--border', pick('--vscode-widget-border', '--vscode-panel-border', '--vscode-commandCenter-border', '--vscode-contrastBorder')],
          ['--primary', pick('--vscode-textLink-foreground', '--vscode-button-background', '--vscode-focusBorder')],
          ['--destructive', pick('--vscode-errorForeground', '--vscode-editorError-foreground')],
        ];
        for (const [k, v] of mapped) {
          if (v && !vars[k]) vars[k] = v;
        }
      }
      const isUsableFont = (raw) => {
        const v = String(raw || '').trim();
        if (!v) return false;
        const bare = v.replace(/["']/g, '').trim();
        return !/^(?:initial|inherit|unset|revert|serif|sans-serif|monospace|times new roman|arial)$/i.test(bare);
      };
      if (!vars['--font-sans']) {
        const bodyFont = String(bodyCs?.fontFamily || '').trim();
        const rootFont = String(rootCs?.fontFamily || '').trim();
        const mappedSans =
          (isUsableFont(vars['--font-family']) ? vars['--font-family'] : '') ||
          pick('--vscode-font-family') ||
          (isUsableFont(bodyFont) ? bodyFont : '') ||
          (isUsableFont(rootFont) ? rootFont : '');
        if (mappedSans) vars['--font-sans'] = mappedSans;
      }
      if (!vars['--font-mono']) {
        const mappedMono =
          (isUsableFont(vars['--editor-font-family']) ? vars['--editor-font-family'] : '') ||
          pick('--vscode-editor-font-family', '--font-code');
        if (mappedMono) vars['--font-mono'] = mappedMono;
      }

      let colorScheme = '';
      const lightClasses = { light: 1, 'vs-light': 1, 'vscode-light': 1, 'hc-light': 1, 'vscode-high-contrast-light': 1 };
      const darkClasses = { dark: 1, 'vs-dark': 1, 'vscode-dark': 1, 'hc-black': 1, 'vscode-high-contrast': 1 };
      for (const el of [body, root, wb]) {
        if (!el || colorScheme) continue;
        const vk = String(el.getAttribute?.('data-vscode-theme-kind') || '').trim().toLowerCase();
        if (vk) {
          if (vk.includes('light')) { colorScheme = 'light'; break; }
          if (vk.includes('dark') || vk.includes('high-contrast')) { colorScheme = 'dark'; break; }
        }
        const dt = String(el.getAttribute?.('data-theme') || el.getAttribute?.('data-color-mode') || '').trim().toLowerCase();
        if (dt === 'light' || dt.endsWith('-light')) { colorScheme = 'light'; break; }
        if (dt === 'dark' || dt.endsWith('-dark')) { colorScheme = 'dark'; break; }
        const cls = typeof el.className === 'string' ? el.className.trim().toLowerCase().split(/\\s+/) : [];
        for (const tok of cls) {
          if (lightClasses[tok]) { colorScheme = 'light'; break; }
          if (darkClasses[tok]) { colorScheme = 'dark'; break; }
        }
      }

      if (!colorScheme && typeof document.createElement === 'function' && typeof window.getComputedStyle === 'function') {
        const probeColor = vars['--background'] || vars['--card'] || String(bodyCs?.backgroundColor || rootCs?.backgroundColor || '').trim();
        if (probeColor && root && typeof root.appendChild === 'function') {
          let probe = null;
          try {
            probe = document.createElement('span');
            probe.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none;color:' + probeColor;
            root.appendChild(probe);
            const resolved = String(window.getComputedStyle(probe)?.color || '').trim().toLowerCase();
            probe.remove();
            probe = null;
            const nums = (resolved.match(/[\\d.]+/g) || []).map(Number);
            if (nums.length >= 3) {
              const scale = resolved.startsWith('color(') ? 1 : 255;
              const r = nums[0] / scale;
              const g = nums[1] / scale;
              const b = nums[2] / scale;
              const lum = 0.299 * r + 0.587 * g + 0.114 * b;
              if (Number.isFinite(lum)) colorScheme = lum > 0.52 ? 'light' : 'dark';
            }
          } catch {
            try { probe?.remove?.(); } catch {}
          }
        }
      }

      if (!colorScheme && !vars['--background'] && !vars['--foreground'] && !vars['--card']) {
        return null;
      }
      return { colorScheme, vars, source: 'cdp' };
    } catch {
      return null;
    }
  })()`;
}
