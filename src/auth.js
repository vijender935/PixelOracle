function timingSafeEqual(left, right) {
  const a = String(left);
  const b = String(right);
  const len = Math.max(a.length, b.length);
  let mismatch = a.length === b.length ? 0 : 1;
  for (let i = 0; i < len; i++) {
    mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return mismatch === 0;
}

export function adminAuthState(env) {
  if (!env?.API_SECRET) {
    return { ok: false, status: 503, error: 'API_SECRET is not configured' };
  }
  return { ok: true };
}

export function isAuthorized(request, env) {
  const state = adminAuthState(env);
  if (!state.ok) return false;
  const auth = request.headers.get('Authorization') || '';
  return timingSafeEqual(auth, `Bearer ${env.API_SECRET}`);
}

export function requireAdmin(request, env) {
  const state = adminAuthState(env);
  if (!state.ok) return state;
  if (!isAuthorized(request, env)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}
