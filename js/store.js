/* store.js — gestor de estado global do CasaDireta.
 *
 * Máquina de estados rígida (recalculada SEMPRE a partir do estado e do relógio, a cada ecrã):
 *   AUTH -> OTP -> [fim do período grátis / subscrição terminada = SUBSCRIPTION_PAYWALL] -> APP_MAIN
 *   - sem sessão e sem código pendente ............................. AUTH
 *   - código OTP pedido e ainda não confirmado ...................... OTP
 *   - sessão válida e accessStatus === 'TRIAL_EXPIRED' ............... SUBSCRIPTION_PAYWALL (bloqueio total)
 *   - sessão válida e accessStatus 'TRIAL_ACTIVE' | 'SUBSCRIBED_ACTIVE' . APP_MAIN
 */
import * as api from './apiService.js';
import { subscribed, accessStatus, epoch } from './utils.js';

const KEY = 'casadireta:client';
const freshLocal = () => ({ favs: {}, interests: {}, contacts: {}, roommates: [], chats: [], pendingPay: null });
// Na app instalada a sessão fica guardada no telemóvel (área privada da app); no
// browser dura apenas enquanto a janela estiver aberta, por causa de aparelhos partilhados.
export const isNative = () => !!globalThis.Capacitor?.isNativePlatform?.();
const box = () => (isNative() ? localStorage : sessionStorage);

export const store = {
  ready: false,
  user: null,          // utilizador autenticado (com trialStartedAt, trialEndsAt, subscribedUntil, subscriptionStatus, payments)
  session: null,       // { refresh_token, expires_at }
  token: null,         // só existe depois do OTP confirmado
  subscriptionChecked: false,
  pendingOtp: null,    // { purpose, phone, userId, sentAt, resendIn, verified, busy, resetToken, from }
  properties: [],      // cache de imóveis (detalhe, favoritos, minhas casas)
  propertiesLoading: false,
  propertiesError: '',
  notifications: [],   // avisos de casas novas/perto e mensagens
  roommates: [],
  local: freshLocal()  // dados só do cliente: favoritos, contactos, interesses, procuras de colega
};

const listeners = new Set();
export const subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => listeners.forEach(fn => fn(store));

export const getAccessStatus = () => accessStatus(store.user);
export const hasAccess = () => !!store.user && (!store.subscriptionChecked || subscribed(store.user));
export function currentScreen() {
  if (!store.user || !store.token) return store.pendingOtp && !store.pendingOtp.verified ? 'OTP' : 'AUTH';
  if (!store.subscriptionChecked) return 'APP_MAIN';
  return hasAccess() ? 'APP_MAIN' : 'SUBSCRIPTION_PAYWALL';
}

const savedUser = u => { if (!u) return null; const { payments, subscription, ...rest } = u; return rest; };
export function persist() {
  try { box().setItem(KEY, JSON.stringify({ token: store.token, session: store.session, user: store.token ? savedUser(store.user) : null, local: store.local })); }
  catch (e) { /* storage indisponível: a sessão continua em memória */ }
}

export async function init() {
  api.setSessionHooks({
    onRefresh: (token, session) => { store.token = token; store.session = session; persist(); },
    onExpired: () => { if (store.user && store.ready) endSession(true); }
  });
  try {
    if (!isNative()) localStorage.removeItem(KEY);
    const saved = JSON.parse(box().getItem(KEY) || 'null');
    if (saved && saved.local) store.local = { ...freshLocal(), ...saved.local };
    // Remove dados de demonstração/orfãos antes da entrada em produção.
    store.local.roommates = (store.local.roommates || []).filter(r => r.userId);
    if (saved && saved.token) {
      store.token = saved.token; store.session = saved.session || null;
      api.setAuthToken(saved.token, saved.session);
      const r = await api.getCurrentUser();
      if (r.ok) { store.user = { ...(saved.user || {}), ...r.data }; await enterMain(); }
      else if (saved.user && ['network', 'timeout'].includes(r.error.code)) {
        // Sem internet não se perde a sessão: usa-se o último estado conhecido.
        store.user = saved.user; store.subscriptionChecked = epoch(saved.user.trialEndsAt) > 0 || epoch(saved.user.subscribedUntil) > 0;
      } else { store.token = null; store.session = null; api.setAuthToken(null); persist(); }
    }
  } catch (e) { /* estado corrompido: começa limpo */ }
  store.ready = true; emit();
}

/* Depois do OTP: guarda a sessão e carrega os dados */
export async function startSession(user, token, session = null) {
  store.user = user; store.token = token; store.session = session ? { refresh_token: session.refresh_token, expires_at: session.expires_at } : null; store.subscriptionChecked = false; store.pendingOtp = null;
  api.setAuthToken(token, store.session); persist();
  await enterMain(); emit();
}
export function endSession(expired = false) {
  store.expired = expired;
  store.user = null; store.token = null; store.session = null; store.notifications = []; store.roommates = []; store.propertiesError = ''; store.subscriptionChecked = false; store.pendingOtp = null; store.properties = [];
  api.setAuthToken(null); persist(); emit();
}
async function enterMain() {
  await Promise.race([
    refreshSubscription(),
    new Promise(resolve => setTimeout(resolve, 3500))
  ]);
  // Dados secundários não podem bloquear o primeiro render da aplicação.
  // Carregam em segundo plano para evitar spinner infinito quando uma API está lenta.
  if (hasAccess()) {
    void Promise.allSettled([refreshProperties(), refreshNotifications(), refreshRoommates()]);
  }
}
export async function refreshSubscription() {
  if (!store.user) return;
  const id = store.user.id, r = await api.getSubscriptionStatus(id);
  if (store.user?.id !== id) return;
  // Só concluímos a verificação quando o servidor devolve uma data de trial
  // ou de subscrição válida. Uma resposta incompleta/temporariamente inválida
  // não pode enviar uma conta nova para o paywall.
  const data = r.ok ? (r.data || {}) : null;
  const hasValidAccessDate = data && (epoch(data.trialEndsAt) > 0 || epoch(data.subscribedUntil) > 0);
  if (hasValidAccessDate) { const { status, method, ...access } = data; store.user = { ...store.user, ...access }; store.subscriptionChecked = true; persist(); }
  emit();
}
export async function refreshUser() {
  const r = await api.getCurrentUser();
  if (r.ok && store.user) { store.user = { ...store.user, ...r.data }; persist(); emit(); }
}
export async function refreshProperties() {
  const token = store.token;
  store.propertiesLoading = true; store.propertiesError = '';
  const r = await api.listProperties({ includeRented: true });
  if (!store.user || (!store.token && token)) { store.propertiesLoading = false; return; }
  if (r.ok) store.properties = r.data;
  else store.propertiesError = r.error?.message || 'Não foi possível carregar os anúncios.';
  store.propertiesLoading = false;
  emit();
}
export async function refreshRoommates() {
  const r = await api.listRoommates();
  if (r.ok && store.user) { store.roommates = r.data || []; emit(); }
}
export async function refreshNotifications() {
  if (!store.user) return;
  const r = await api.listNotifications({ unread: true });
  if (r.ok && store.user) store.notifications = r.data || [];
  emit();
}
export function setUser(u) { store.user = { ...store.user, ...u }; persist(); emit(); }
export function forgetLocalUser(id) { for (const k of ['favs', 'interests', 'contacts']) delete store.local[k][id]; store.local.chats = (store.local.chats || []).filter(c => c.userId !== id); store.local.pendingPay = null; persist(); }
export function resetAll() { store.local = freshLocal(); endSession(); }
