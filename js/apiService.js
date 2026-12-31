/* apiService.js — ÚNICO ponto de comunicação de dados do frontend.
 *
 * Cada função devolve sempre { ok:true, data } ou { ok:false, error:{ code, message, status } } (nunca lança).
 * Em MOCK_MODE usa js/mockBackend.js (localStorage); com MOCK_MODE=false faz fetch() real.
 *
 * O objeto "user" devolvido pelo servidor traz o controlo de acesso (a validação das datas é SEMPRE do servidor):
 *   { id, name, phone, mode:'inquilino'|'proprietario', trialStartedAt, trialEndsAt, subscribedUntil,
 *     subscriptionStatus:'TRIAL_ACTIVE'|'TRIAL_EXPIRED'|'SUBSCRIBED_ACTIVE', payments:[...] }   (datas em ms epoch UTC)
 *
 * Contrato HTTP esperado (JSON, Authorization: Bearer <token>):
 *   POST   /auth/register               { name, phone, password, role, acceptedTerms, termsVersion } -> { userId, phone }
 *   POST   /auth/login                  { phone, password }                           -> { userId, otpRequired:true }
 *   POST   /otp/request                 { phone, purpose:'register'|'login'|'reset' } -> { sent, resendIn }      (MozSMS)
 *   POST   /otp/verify                  { phone, code, purpose }                      -> { user, token } | { resetToken }
 *                                         (no 1.º OTP validado o servidor define trialStartedAt = agora e trialEndsAt = +15 dias)
 *   POST   /auth/reset-password         { phone, resetToken, newPassword }
 *   GET    /auth/me                                                                   -> user
 *   POST   /functions/v1/paysuite-webhook?action=create-subscription                  -> { paymentId, status } (Central/TUPC)
 *   GET    /functions/v1/paysuite-webhook?action=subscription-status&id=:id             -> { status:'pending'|'processing'|'active'|'failed', ... }
 *   GET    /subscriptions/status?userId=                                              -> { trialStartedAt, trialEndsAt, subscribedUntil, subscriptionStatus, payments }
 *   GET    /properties?q&zone&type&priceMin&priceMax&amenities&sort&includeRented     -> Property[]   (402 access_blocked se o acesso terminou)
 *   POST   /properties                  multipart: campos + photos_exterior[] + photos_interior[]
 *   PATCH  /properties/:id              { rented }
 *   POST   /properties/:id/events       { event:'view'|'contact' }
 *   POST   /reports                     { propertyId, reason }
 *   PATCH  /users/me                    { name, zone, job, age, habits, photo, mode }
 *   POST   /users/me/password           { currentPassword, newPassword }
 *   DELETE /users/me                    { password }
 *   GET    /conversations/:id/messages
 *   POST   /conversations/:id/messages  { toUserId, text, context }
 *   POST   /notifications/push-token    { token, platform, userAgent, appCode }
 *
 * O webhook do PaySuite chega ao BACKEND (nunca ao frontend); o frontend só consulta
 * GET /subscriptions/payments/:id até o estado deixar de ser 'pending'.
 */
import { AUTH_BASE_URL, PAYMENT_API_BASE_URL, TUPC_REST_BASE_URL, SUPABASE_PUBLISHABLE_KEY, MOCK_MODE, TUPC_AUTH_MODE, REAL_PAYMENT_MODE, REQUEST_TIMEOUT_MS, APP_CODE, SUBSCRIPTION_PLAN_ID } from './config.js';
import { PRICES, TYPES } from './utils.js';

let authToken = null, refreshToken = null, expiresAt = 0, refreshing = null, sessionHooks = {};
/* O token do servidor dura cerca de 1 hora. Com o refresh token a sessão é renovada
   sozinha; sem isto a app deixava de funcionar a meio da utilização. */
export function setAuthToken(t, session = null) {
  authToken = t || null;
  refreshToken = (t && session?.refresh_token) || null;
  expiresAt = (t && Number(session?.expires_at || 0) * 1000) || 0;
}
export const setSessionHooks = hooks => { sessionHooks = hooks; };
function refreshSession() {
  if (!refreshToken) return Promise.resolve(false);
  return refreshing ||= (async () => {
    const usedToken = authToken;
    try {
      const res = await fetchWithTimeout(`${AUTH_BASE_URL}/token?grant_type=refresh_token`, { method: 'POST', headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: refreshToken }) });
      const data = await res.json().catch(() => null);
      if (authToken !== usedToken) return false;            // entretanto saiu ou trocou de conta
      if (res.ok && data?.access_token) {
        setAuthToken(data.access_token, data);
        sessionHooks.onRefresh?.(data.access_token, { refresh_token: data.refresh_token, expires_at: data.expires_at });
        return true;
      }
      if ([400, 401, 403].includes(res.status)) refreshToken = null;   // sessão realmente terminada
      return false;
    } catch { return false; } finally { refreshing = null; }
  })();
}
const canonicalMzPhone = value => { const d = String(value || '').replace(/\D/g, ''); return d.startsWith('258') ? d : `258${d}`; };

async function fetchWithTimeout(input, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try { return await fetch(input, { ...options, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

async function request(method, path, options = {}) {
  if (authToken && refreshToken && expiresAt && expiresAt - Date.now() < 60_000) await refreshSession();
  const sentToken = authToken;
  try { return await send(method, path, options); }
  catch (e) {
    if (e.status !== 401 || e.code !== 'unauthorized' || !sentToken) throw e;
    if (authToken !== sentToken || await refreshSession()) return send(method, path, options);
    if (!refreshToken) sessionHooks.onExpired?.();
    throw e;
  }
}
async function send(method, path, { body, form, query, headers = {}, baseUrl = PAYMENT_API_BASE_URL } = {}) {
  const url = new URL(baseUrl.replace(/\/$/, '') + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, Array.isArray(v) ? v.join(',') : v);
  const ctrl = new AbortController(), 
    timer = setTimeout(() => ctrl.abort(), form ? 90_000 : REQUEST_TIMEOUT_MS);   // fotos em redes lentas precisam de mais tempo
  try {
    const supabaseBase = baseUrl.includes('.supabase.co');
    const res = await fetch(url, {
      method, signal: ctrl.signal,
      headers: { ...(supabaseBase ? { apikey: SUPABASE_PUBLISHABLE_KEY } : {}), ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: form || (body ? JSON.stringify(body) : undefined)
    });
    let json = null; try { json = await res.json(); } catch (e) { /* sem corpo */ }
    if (!res.ok) {
      const code = (json && (json.code || json.error)) || 'http_' + res.status;
      const messages = { account_deleted: 'Esta conta não existe mais. Por favor, crie uma nova conta.', otp_invalid: 'Código OTP incorreto. Verifique o SMS e tente novamente.', otp_expired: 'Este código OTP expirou. Peça um novo código.', otp_attempts_exceeded: 'Foram excedidas as tentativas. Peça um novo código.', auth_user_create_failed: 'Não foi possível criar a conta. Tente novamente ou use outro número.', mozesms_unavailable: 'Não foi possível enviar o SMS agora. Tente novamente em instantes.', wrong_password: 'A senha atual está incorreta.', invalid_password: 'Senha incorreta.', weak_password: 'A senha precisa de pelo menos 6 caracteres.', same_password: 'A nova senha deve ser diferente da atual.', reset_token_invalid: 'O pedido de recuperação expirou. Peça um novo código.', account_not_found: 'Não encontrámos uma conta activa com este número.', invalid_credentials: 'Número ou senha incorretos.', otp_rate_limited: 'Pediu demasiados códigos. Aguarde 10 minutos.', unauthorized: 'A sua sessão terminou. Entre novamente.', property_not_found: 'Este anúncio já não existe.', audio_too_large: 'Áudio muito grande. Grave uma mensagem mais curta.' };
      const message = (json && json.message) || messages[code] || 'Não foi possível concluir esta operação. Tente novamente.';
      throw Object.assign(new Error(message), { code, status: res.status });
    }
    return json && 'data' in json ? json.data : json;
  } catch (e) {
    if (e.name === 'AbortError') throw Object.assign(new Error('A ligação está lenta. Tente novamente.'), { code: 'timeout' });
    if (e instanceof TypeError) throw Object.assign(new Error('Sem ligação ao servidor. Verifique a internet.'), { code: 'network' });
    throw e;
  } finally { clearTimeout(timer); }
}

async function call(_unusedMockFn, realFn, validationBaseUrl = PAYMENT_API_BASE_URL) {
  try {
    if (!navigator.onLine) throw Object.assign(new Error('Sem internet. Verifique os dados móveis.'), { code: 'network' });
    if (!MOCK_MODE) {
      const target = new URL(validationBaseUrl);
      if (target.protocol !== 'https:' || ['localhost', '127.0.0.1', '::1'].includes(target.hostname)) {
        throw Object.assign(new Error('Configuração de produção inválida: a API Central precisa de HTTPS.'), { code: 'production_config' });
      }
    }
    // Production client: never execute local/demo data paths.
    return { ok: true, data: await realFn() };
  } catch (e) {
    return { ok: false, error: { code: e.code || 'unknown', message: e.message || 'Ocorreu um erro. Tente novamente.', status: e.status || 0 } };
  }
}
async function tupcRequest(method, path, options = {}) {
  return request(method, path, { ...options, baseUrl: TUPC_REST_BASE_URL, headers: { apikey: SUPABASE_PUBLISHABLE_KEY, 'Accept-Profile': 'casadireta', 'Content-Profile': 'casadireta', Prefer: 'return=representation', ...(options.headers || {}) } });
}
// Os links assinados duram 1 hora. Reutilizá-los evita que cada sincronização
// dos imóveis force o browser/Android a descarregar novamente a mesma capa.
const signedPhotoCache = new Map();
function mapProperty(row, signed = {}) {
  return { id: row.id, type: row.type, rooms: row.rooms, bairro: row.bairro, ref: row.reference_text, price: row.price_mzn, am: Array.isArray(row.amenities) ? row.amenities : [], owner: row.owner_name || 'Proprietário', phone: row.owner_phone || '', ownerId: row.owner_user_id, title: `${TYPES[row.type] || row.type || 'Imóvel'} · ${row.bairro || 'Zona não definida'}`, adv: row.advance_terms, desc: row.description, rules: Array.isArray(row.rules) ? row.rules : [], ext: (row.exterior_paths || []).map((p) => signed[p] || p), int: (row.interior_paths || []).map((p) => signed[p] || p), rented: row.rented, verified: row.verified, views: row.views || 0, wa: row.contacts || 0, created: Date.parse(row.created_at) };
}
async function signedObject(path) {
  const cached = signedPhotoCache.get(path);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.url;
  try {
    const res = await fetchWithTimeout(`https://tpmsgvkdjzoidvyiwwfk.supabase.co/storage/v1/object/sign/casadireta-properties/${path}`, { method: 'POST', headers: { apikey: SUPABASE_PUBLISHABLE_KEY, Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 3600 }) });
    const data = await res.json();
    if (!res.ok || !data?.signedURL) return null;
    const url = `https://tpmsgvkdjzoidvyiwwfk.supabase.co/storage/v1${data.signedURL}`;
    signedPhotoCache.set(path, { url, expiresAt: Date.now() + 3_540_000 });
    return url;
  } catch { return null; }
}
async function signedMap(rows) {
  const paths = [...new Set(rows.flatMap((r) => [...(r.exterior_paths || []), ...(r.interior_paths || [])]))];
  const pairs = await Promise.all(paths.map(async (p) => [p, await signedObject(p)]));
  return Object.fromEntries(pairs.filter(([, v]) => v));
}

/* Fotos (data URL ou File) -> multipart */
function existingStoragePath(x) {
  if (typeof x !== 'string') return null;
  const marker = '/object/sign/casadireta-properties/';
  if (x.includes(marker)) return decodeURIComponent(x.split(marker)[1].split('?')[0]);
  const bucketMarker = 'casadireta-properties/';
  if (x.includes(bucketMarker) && /^https?:\/\//i.test(x)) return decodeURIComponent(x.split(bucketMarker)[1].split('?')[0]);
  if (!/^https?:\/\//i.test(x) && !x.startsWith('data:') && !x.startsWith('blob:')) return x;
  return null;
}
async function toBlob(x) {
  if (x instanceof Blob) return x;
  if (typeof x !== 'string') return x;
  if (x.startsWith('data:')) {
    const [header, payload] = x.split(',', 2), mime = header.match(/^data:([^;]+)/i)?.[1] || 'image/jpeg';
    const bytes = Uint8Array.from(atob(payload), c => c.charCodeAt(0));
    return new Blob([bytes], { type: mime });
  }
  return (await fetchWithTimeout(x)).blob();
}
async function propertyFormData(p) {
  const { ext = [], int = [], ...rest } = p, f = new FormData();
  for (const [k, v] of Object.entries(rest)) f.append(k, Array.isArray(v) ? JSON.stringify(v) : String(v));
  for (const [kind, items] of [['exterior', ext], ['interior', int]]) {
    let newIndex = 0;
    for (const [i, x] of items.entries()) { const path = existingStoragePath(x); if (path) { f.append(`existing_${kind}_paths`, path); f.append(`photo_order_${kind}`, `existing:${path}`); } else { f.append(`photos_${kind}`, await toBlob(x), `${kind}-${i}.jpg`); f.append(`photo_order_${kind}`, `new:${newIndex++}`); } }
  }
  return f;
}
/* Filtros da UI -> parâmetros numéricos/neutros do backend */
function toQuery(f = {}) {
  const pr = f.price && f.price !== 'all' ? PRICES[f.price].r : null;
  return {
    q: f.q || undefined, zone: f.zone && f.zone !== 'all' ? f.zone : undefined, type: f.type && f.type !== 'all' ? f.type : undefined,
    priceMin: pr ? pr[0] : undefined, priceMax: pr && pr[1] < 1e9 ? pr[1] : undefined,
    amenities: f.am && f.am.length ? f.am : undefined, sort: f.sort === 'price' ? 'price' : 'new', includeRented: f.includeRented ? 1 : undefined
  };
}

/* ── Autenticação + OTP (MozSMS) ── */
export const loginUser = p => call(
  () => mock.loginUser(p),
  async () => {
    const data = await request('POST', '/paysuite-webhook?action=casadireta-login', { baseUrl: PAYMENT_API_BASE_URL, body: { ...p, phone: canonicalMzPhone(p.phone), app_code: APP_CODE } });
    const sourceUser = data.user || {};
    return { ...data, token: data.token || data.session?.access_token, user: { id: sourceUser.id || data.user_id, name: sourceUser.user_metadata?.full_name || 'Utilizador CasaDireta', phone: p.phone, mode: data.role || sourceUser.user_metadata?.role || 'inquilino' } };
  },
  PAYMENT_API_BASE_URL, TUPC_AUTH_MODE
);
export const requestOtp = (phone, purpose, context = {}) => call(
  () => mock.requestOtp({ phone, purpose }),
  () => request('POST', `/paysuite-webhook?action=casadireta-request-otp`, { baseUrl: PAYMENT_API_BASE_URL, body: { ...context, phone: canonicalMzPhone(phone), purpose, flow: purpose === 'register' ? 'signup' : purpose, app_code: APP_CODE } }),
  PAYMENT_API_BASE_URL, TUPC_AUTH_MODE
);
export const verifyOtp = (phone, code, purpose = 'login', context = {}) => call(
  () => mock.verifyOtp({ phone, code, purpose }),
  async () => {
    const data = await request('POST', `/paysuite-webhook?action=casadireta-verify-otp`, { baseUrl: PAYMENT_API_BASE_URL, body: { ...context, phone: canonicalMzPhone(phone), purpose, code: String(code).replace(/\D/g, '').slice(0, 6), flow: purpose === 'register' ? 'signup' : purpose, app_code: APP_CODE } });
    const sourceUser = data.user || {};
    return {
      ...data,
      token: data.token || data.session?.access_token,
      user: { id: sourceUser.id || data.user_id, name: sourceUser.user_metadata?.full_name || context.name || 'Utilizador CasaDireta', phone, mode: data.role || context.role || 'inquilino' }
    };
  },
  PAYMENT_API_BASE_URL, TUPC_AUTH_MODE
);
export const resetPassword = p => call(() => mock.resetPassword(p), () => request('POST', '/paysuite-webhook?action=casadireta-reset-password', { baseUrl: PAYMENT_API_BASE_URL, body: { ...p, phone: canonicalMzPhone(p.phone), app_code: APP_CODE } }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const getCurrentUser = () => call(
  () => mock.getCurrentUser(),
  async () => {
    const data = await request('GET', '/paysuite-webhook?action=casadireta-me', { baseUrl: PAYMENT_API_BASE_URL });
    return data.user || data;
  },
  PAYMENT_API_BASE_URL,
  TUPC_AUTH_MODE
);

/* ── Subscrição: preço e operadora são resolvidos no backend Central/TUPC ── */
export const createSubscription = ({ phone, role, idempotencyKey }) => call(
  () => mock.createSubscription35MT({ phone, role }),
  () => request('POST', '/paysuite-webhook?action=create-subscription', {
    baseUrl: PAYMENT_API_BASE_URL,
    // The Central/TUPC edge resolves M-Pesa/e-Mola from this number on the server.
    // Never trust the client-side operator label, but do send the wallet number.
    body: { phone, role, app_code: APP_CODE, plan_id: SUBSCRIPTION_PLAN_ID },
    headers: { 'Idempotency-Key': idempotencyKey || crypto.randomUUID() }
  }), PAYMENT_API_BASE_URL, REAL_PAYMENT_MODE
);
export const createSubscription35MT = createSubscription;
export const getPaymentStatus = id => call(() => mock.getPaymentStatus(id), () => request('GET', `/paysuite-webhook?action=subscription-status&id=${encodeURIComponent(id)}`, { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, REAL_PAYMENT_MODE);
export const getSubscriptionStatus = userId => call(
  () => mock.getSubscriptionStatus(userId),
  () => request('GET', `/paysuite-webhook?action=subscription-status&user_id=${encodeURIComponent(userId || '')}`, { baseUrl: PAYMENT_API_BASE_URL }),
  PAYMENT_API_BASE_URL,
  TUPC_AUTH_MODE
);

/* ── Imóveis ── */
export const listProperties = (filters = {}) => {
  const q = toQuery(filters);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(q)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, Array.isArray(value) ? value.join(',') : String(value));
  }
  return call(
    () => mock.listProperties(q),
    () => request('GET', `/paysuite-webhook?action=casadireta-properties&${params.toString()}`, { baseUrl: PAYMENT_API_BASE_URL }),
    PAYMENT_API_BASE_URL,
    TUPC_AUTH_MODE
  );
};
export const listRoommates = () => call(() => [], () => request('GET', '/paysuite-webhook?action=casadireta-roommates', { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const createRoommatePost = data => call(() => data, () => request('POST', '/paysuite-webhook?action=casadireta-roommates', { baseUrl: PAYMENT_API_BASE_URL, body: data }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const deleteRoommatePost = id => call(() => ({ ok: true }), () => request('DELETE', `/paysuite-webhook?action=casadireta-roommate-delete&id=${encodeURIComponent(id)}`, { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const createProperty = data => call(() => mock.createProperty(data), async () => request('POST', '/paysuite-webhook?action=casadireta-properties', { baseUrl: PAYMENT_API_BASE_URL, form: await propertyFormData(data) }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const updateProperty = (id, patch) => call(
  () => mock.updateProperty(id, patch),
  async () => {
    const hasPhotos = Array.isArray(patch.ext) || Array.isArray(patch.int);
    return request('PATCH', `/paysuite-webhook?action=casadireta-property-update&id=${encodeURIComponent(id)}`, {
      baseUrl: PAYMENT_API_BASE_URL,
      ...(hasPhotos ? { form: await propertyFormData(patch) } : { body: patch })
    });
  },
  PAYMENT_API_BASE_URL,
  TUPC_AUTH_MODE
);
export const trackProperty = (id, event) => call(() => mock.trackProperty(id, event), () => request('POST', `/paysuite-webhook?action=casadireta-property-track&id=${encodeURIComponent(id)}`, { baseUrl: PAYMENT_API_BASE_URL, body: { event } }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const reportProperty = p => call(() => mock.reportProperty(p), () => request('POST', '/paysuite-webhook?action=casadireta-report', { baseUrl: PAYMENT_API_BASE_URL, body: p }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const listChatMessages = conversationId => call(() => mock.listChatMessages({ conversationId }), () => request('GET', `/paysuite-webhook?action=casadireta-messages&id=${encodeURIComponent(conversationId)}`, { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const sendChatMessage = (conversationId, data) => call(() => mock.sendChatMessage({ conversationId, ...data }), () => request('POST', `/paysuite-webhook?action=casadireta-messages&id=${encodeURIComponent(conversationId)}`, { baseUrl: PAYMENT_API_BASE_URL, body: data }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const registerPushToken = data => call(() => ({ registered: false, mode: 'mock' }), async () => { const subscription = JSON.parse(data.token); return request('POST', '/paysuite-webhook?action=casadireta-push', { baseUrl: PAYMENT_API_BASE_URL, body: { endpoint: subscription.endpoint, subscription, platform: data.platform || 'web', user_agent: data.userAgent || '' } }); }, PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const listNotifications = (q = {}) => { const query = toQuery({ ...q, appCode: APP_CODE }); return call(() => mock.listNotifications(query), () => request('GET', `/paysuite-webhook?action=casadireta-notifications&unread=${q.unread ? 'true' : 'false'}`, { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE); };
export const markNotificationsRead = ids => call(() => mock.markNotificationsRead({ ids }), () => request('POST', '/paysuite-webhook?action=casadireta-notifications-read', { baseUrl: PAYMENT_API_BASE_URL, body: { ids } }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);

/* ── Perfil e conta ── */
export const updateUserProfile = d => call(() => mock.updateUserProfile(d), async () => {
  const data = await request('PATCH', '/paysuite-webhook?action=casadireta-profile', { baseUrl: PAYMENT_API_BASE_URL, body: d });
  return data.user || data;
}, PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const changePassword = d => call(() => mock.changePassword(d), () => request('POST', '/paysuite-webhook?action=casadireta-change-password', { baseUrl: PAYMENT_API_BASE_URL, body: d }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const deleteUserAccount = (d = {}) => call(() => mock.deleteUserAccount(d), () => request('DELETE', '/paysuite-webhook?action=casadireta-delete-account', { baseUrl: PAYMENT_API_BASE_URL, body: d }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);

/* Suporte partilhado com a Central/TUPC, disponível nos dois modos de perfil. */
export const listSupportCases = () => call(() => [], () => request('GET', '/paysuite-webhook?action=casadireta-support-cases', { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const createSupportCase = data => call(() => data, () => request('POST', '/paysuite-webhook?action=casadireta-support-cases', { baseUrl: PAYMENT_API_BASE_URL, body: data }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const listSupportMessages = id => call(() => [], () => request('GET', `/paysuite-webhook?action=casadireta-support-messages&id=${encodeURIComponent(id)}`, { baseUrl: PAYMENT_API_BASE_URL }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
export const sendSupportMessage = (id, data) => call(() => data, () => request('POST', `/paysuite-webhook?action=casadireta-support-messages&id=${encodeURIComponent(id)}`, { baseUrl: PAYMENT_API_BASE_URL, body: data }), PAYMENT_API_BASE_URL, TUPC_AUTH_MODE);
