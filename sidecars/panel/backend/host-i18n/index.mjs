/**
 * @fileoverview Codex 宿主自带原生多语言，此处保留轻量兼容桩供历史测试与协议兼容使用。
 */

export function getHostI18nState() {
  return { supported: false, enabled: false, locale: '', packs: [] };
}

export function buildHostI18nInjectionScript() {
  return '';
}

export async function handleHostI18nAction() {
  return { ok: true, supported: false };
}
