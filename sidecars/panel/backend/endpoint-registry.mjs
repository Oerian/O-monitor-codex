/**
 * @fileoverview 端点注册与缓存路由表（面向 Codex 本地与扩展端点，保持 O-monitor 契约兼容）。
 */

import { LOCAL_ENDPOINT_ID } from '../shared/window-bridge-protocol.mjs';
import { getLocalTrajectoryCacheStore, quotaSummaryCache } from './config.mjs';

const remoteEndpoints = new Map();
let remoteWindowRpcInvoker = null;

export function normalizeEndpointId(id) {
  const clean = String(id || '').trim();
  return clean || LOCAL_ENDPOINT_ID;
}

export function buildRemoteEndpointIdentity(info = {}) {
  return normalizeEndpointId(info?.id || info?.host || LOCAL_ENDPOINT_ID);
}

export function registerRemoteEndpoint(id, meta = {}) {
  const key = normalizeEndpointId(id);
  remoteEndpoints.set(key, { id: key, isRemote: key !== LOCAL_ENDPOINT_ID, ...meta });
  return remoteEndpoints.get(key);
}

export function getRegisteredRemoteEndpoint(id) {
  return remoteEndpoints.get(normalizeEndpointId(id)) || null;
}

export function resolveEndpointContext(id) {
  const key = normalizeEndpointId(id);
  if (key === LOCAL_ENDPOINT_ID) {
    return { id: LOCAL_ENDPOINT_ID, isRemote: false, label: 'Codex Local', isLocalVsCode: false };
  }
  return (
    remoteEndpoints.get(key) || {
      id: key,
      isRemote: false,
      label: key,
      isLocalVsCode: false,
    }
  );
}

export function getEndpointCacheStore(_endpoint) {
  return getLocalTrajectoryCacheStore();
}

export function getEndpointQuotaCache(_endpoint) {
  return quotaSummaryCache;
}

export function clearRemoteEndpointCaches() {
  remoteEndpoints.clear();
}

export function getRemoteEndpointTargetWsUrls() {
  return [];
}

export function markRemoteEndpointPreferTier2() {}
export function shouldRemoteEndpointPreferTier2() {
  return false;
}
export function trackEndpointRequestStart() {}
export function trackEndpointRequestEnd() {}
export function pruneStaleRemoteEndpoints() {}
export function listRegisteredRemoteEndpoints() {
  return Array.from(remoteEndpoints.values());
}
export function clearRemoteEndpointRegistry() {
  remoteEndpoints.clear();
}
export function setRemoteWindowRpcInvoker(fn) {
  remoteWindowRpcInvoker = typeof fn === 'function' ? fn : null;
}
export function getRemoteWindowRpcInvoker() {
  return remoteWindowRpcInvoker;
}
export function flushAllEndpointCachesNow() {}
