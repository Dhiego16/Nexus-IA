// Chave de acesso do Dono (Face ID / Windows Hello / QR do iPhone).
// PIN continua reserva. Nada de segredo fica neste aparelho: quem
// guarda a chave privada é o iPhone/Windows; o servidor só tem a pública.
import { startAuthentication, startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { getIdToken } from './cloud';

export function passkeySupported(): boolean {
  try { return browserSupportsWebAuthn(); } catch { return false; }
}

async function call(body: Record<string, unknown>, auth = false) {
  const token = auth ? await getIdToken() : null;
  const res = await fetch('/api/passkey', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  return { ok: res.ok, status: res.status, data };
}

export interface PasskeyLoginResult {
  token: string; expiresAt: string; mustChangePin: boolean;
  user: { id: string; name: string; role: string };
}

/** Entrar como Dono confirmando no aparelho. Lança Error com texto claro. */
export async function loginWithPasskey(): Promise<PasskeyLoginResult> {
  if (!passkeySupported()) throw new Error('Este navegador não suporta chave de acesso. Entre com o PIN.');
  const opt = await call({ action: 'loginOptions' });
  if (!opt.ok) throw new Error(String(opt.data.error || 'Não foi possível iniciar o Face ID. Entre com o PIN.'));
  let response;
  try {
    response = await startAuthentication({ optionsJSON: opt.data.options });
  } catch {
    throw new Error('PIN certo, mas a confirmação neste aparelho não concluiu. Confirme pelo QR com o iPhone logo abaixo.');
  }
  const ver = await call({ action: 'loginVerify', response, challengeId: opt.data.challengeId });
  if (!ver.ok || !ver.data.token) throw new Error(String(ver.data.error || 'Não foi possível entrar com Face ID. Entre com o PIN.'));
  return ver.data as PasskeyLoginResult;
}

/** Cadastrar este aparelho (logado como Dono). */
export async function registerPasskey(name: string): Promise<void> {
  if (!passkeySupported()) throw new Error('Este navegador não suporta chave de acesso.');
  const opt = await call({ action: 'registerOptions' }, true);
  if (!opt.ok) throw new Error(String(opt.data.error || 'Não foi possível iniciar o cadastro.'));
  let response;
  try {
    response = await startRegistration({ optionsJSON: opt.data.options });
  } catch {
    throw new Error('Cadastro cancelado ou aparelho já cadastrado. Se já cadastrou neste aparelho, entre com o PIN que ele pede o Face ID sozinho na primeira vez.');
  }
  const ver = await call({ action: 'registerVerify', response, name, challengeId: opt.data.challengeId }, true);
  if (!ver.ok) throw new Error(String(ver.data.error || 'Não foi possível cadastrar esta chave.'));
}

export interface PasskeyInfo { id: string; name: string; deviceType: string; backedUp: boolean; createdAt: string; lastUsedAt: string | null }
export async function listPasskeys(): Promise<PasskeyInfo[]> {
  const r = await call({ action: 'list' }, true);
  if (!r.ok) throw new Error(String(r.data.error || 'Não foi possível listar as chaves.'));
  return (r.data.credentials ?? []) as PasskeyInfo[];
}
export async function revokePasskey(id: string): Promise<void> {
  const r = await call({ action: 'revoke', credentialId: id }, true);
  if (!r.ok) throw new Error(String(r.data.error || 'Não foi possível revogar.'));
}
export interface PasskeyAttempt { kind: string; ip: string; created_at: string }
export async function listPasskeyAttempts(): Promise<PasskeyAttempt[]> {
  const r = await call({ action: 'attempts' }, true);
  return r.ok ? ((r.data.attempts ?? []) as PasskeyAttempt[]) : [];
}
/** Esquecer este aparelho mantendo a chave: próxima entrada pede PIN + Face ID. */
export async function forgetThisDevice(): Promise<void> {
  const r = await call({ action: 'forgetDevice' }, true);
  if (!r.ok) throw new Error(String(r.data.error || 'Não foi possível esquecer este aparelho.'));
}
export async function revokeOwnerSessions(): Promise<void> {
  const r = await call({ action: 'revokeSessions' }, true);
  if (!r.ok) throw new Error(String(r.data.error || 'Não foi possível encerrar as sessões.'));
}

/** Confirmação extra do Dono para ação sensível (financeiro/fiscal/certificado).
 * Sem chave cadastrada, devolve false sem travar quem ainda usa só PIN. */
export async function confirmOwnerPasskey(): Promise<'ok' | 'none' | 'cancelled'> {
  if (!passkeySupported()) return 'none';
  const opt = await call({ action: 'stepupOptions' }, true);
  if (!opt.ok) return 'none';
  try {
    const response = await startAuthentication({ optionsJSON: opt.data.options });
    const ver = await call({ action: 'stepupVerify', response, challengeId: opt.data.challengeId }, true);
    return ver.ok ? 'ok' : 'cancelled';
  } catch { return 'cancelled'; }
}

/** Programa instalado (Electron): a janela do Windows não alcança a
 * chave que só existe no iPhone (QR híbrido é do Chrome). Nesse caso
 * a confirmação vai pelo QR próprio do PDV. */
export function isInstalledShell(): boolean {
  try { return /Electron\//.test(navigator.userAgent); } catch { return false; }
}

export interface ApprovalQr { approvalId: string; qrUrl: string; expiresAt: string }

/** PIN certo no PC: gera o QR que o iPhone escaneia para aprovar. */
export async function createApprovalQr(pendingToken: string): Promise<ApprovalQr> {
  const r = await call({ action: 'approvalCreate', pendingToken });
  if (!r.ok || !r.data.approvalId || !r.data.secret) {
    throw new Error(String(r.data.error || 'Não foi possível gerar o QR. Digite o PIN de novo.'));
  }
  // Troca de domínio: o servidor pode mandar o QR para o endereço
  // onde a chave do Dono já existe (passkey não atravessa domínio).
  // Só origens conhecidas do PDV são aceitas aqui.
  const knownOrigins = new Set([
    'https://kactus-pdv-teste.cj22233333.workers.dev',
    'https://kactus-pdv.cj22233333.workers.dev',
  ]);
  const approveOrigin = typeof r.data.approveOrigin === 'string' && knownOrigins.has(r.data.approveOrigin)
    ? r.data.approveOrigin
    : window.location.origin;
  const qrUrl = `${approveOrigin}/?aprovar=${r.data.approvalId}.${r.data.secret}`;
  return { approvalId: r.data.approvalId, qrUrl, expiresAt: r.data.expiresAt };
}

/** PC aguardando: null = ainda pendente; resultado = sessão emitida. */
export async function pollApproval(pendingToken: string, approvalId: string): Promise<PasskeyLoginResult | null> {
  const r = await call({ action: 'approvalPoll', pendingToken, approvalId });
  if (r.ok && r.data.status === 'pending') return null;
  if (!r.ok || !r.data.token) throw new Error(String(r.data.error || 'Este QR expirou. Digite o PIN de novo.'));
  return r.data as PasskeyLoginResult;
}

/** iPhone abriu o QR: confirma com Face ID e aprova a entrada do PC. */
export async function approveWithPasskey(approvalId: string, secret: string): Promise<void> {
  if (!passkeySupported()) throw new Error('Este aparelho não suporta chave de acesso. Abra no iPhone do Dono.');
  const opt = await call({ action: 'loginOptions' });
  if (!opt.ok) throw new Error(String(opt.data.error || 'Não foi possível iniciar o Face ID.'));
  let response;
  try {
    response = await startAuthentication({ optionsJSON: opt.data.options });
  } catch {
    throw new Error('Face ID não concluiu. Toque em confirmar de novo.');
  }
  const ver = await call({
    action: 'loginVerify', response, challengeId: opt.data.challengeId,
    approval: { id: approvalId, secret },
  });
  if (!ver.ok || !ver.data.approved) throw new Error(String(ver.data.error || 'Não foi possível aprovar. Gere um QR novo no computador.'));
}
