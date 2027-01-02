// POST /api/passkey — chave de acesso (WebAuthn/passkey) SÓ do Dono.
// Face ID no iPhone, QR do iPhone ou Windows Hello no PC. PIN continua
// reserva; atendente/técnico não mudam. Desafios de uso único (5 min)
// e chaves públicas ficam em tabelas fechadas (só service_role).
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { bearerToken, clientIp, q, readJsonBody, send, type ApiRequest, type ApiResponse } from './_lib/http.js';
import { rateLimited } from './_lib/rateLimit.js';
import { resolveBackend } from './_lib/backend.js';
import { randomBytes } from 'node:crypto';
import {
  asAuthLookup, clearRefreshCookie, clearTrustedCookie, getSupabaseDeps,
  newRefreshToken, newTrustedToken, readRefreshCookie,
  refreshExpiresAt, setRefreshCookie, setTrustedCookie, sha256Hex, signStaffJwt,
  SUPABASE_MISSING_ERROR, trustedExpiresAt, verifyPasskeyPending, verifyStaffJwt,
  type SupabaseDeps,
} from './_lib/supabase.js';
import { dbErrorMessage } from './_lib/dbError.js';
import {
  credRpId, isAllowedRpId, originForRpId, originFromReq,
} from './_lib/passkeyRp.js';

export { originFromReq, rpIdFromHost } from './_lib/passkeyRp.js';

export const RP_NAME = "Kactu's PDV";
// Domínios aceitos e escopo das chaves por domínio: ver
// _lib/passkeyRp.ts. Chave de um domínio não entra em outro.

interface CredRow {
  credential_id: string; user_id: string; public_key: string; counter: number;
  transports: string[]; device_type: string; backed_up: boolean; name: string;
  rp_id?: string | null;
  created_at: string; last_used_at: string | null; revoked_at: string | null;
}
const enc = q;

async function allActiveCreds(deps: SupabaseDeps, userId?: string): Promise<CredRow[]> {
  const q = userId ? `&user_id=eq.${enc(userId)}` : '';
  const rows = await deps.rest(`passkey_credentials?select=*&revoked_at=is.null${q}`);
  return Array.isArray(rows) ? (rows as CredRow[]) : [];
}
/** Só as chaves DESTE domínio: passkey de outro endereço não entra,
 * não é oferecida e não bloqueia o cadastro neste. Filtro aqui (não
 * na consulta) para linha antiga sem rp_id valer como domínio atual
 * e o código rodar antes/depois da migration do rp_id. */
async function activeCreds(deps: SupabaseDeps, rpID: string, userId?: string): Promise<CredRow[]> {
  const rows = await allActiveCreds(deps, userId);
  return rows.filter((c) => credRpId(c) === rpID);
}
async function saveChallenge(deps: SupabaseDeps, purpose: string, challenge: string, userId: string | null): Promise<string | null> {
  const rows = (await deps.rest('passkey_challenges', {
    method: 'POST', prefer: 'return=representation',
    body: { purpose, challenge, user_id: userId, expires_at: new Date(Date.now() + 5 * 60_000).toISOString() },
  })) as Array<{ id: string }> | null;
  return Array.isArray(rows) && rows[0]?.id ? rows[0].id : null;
}
/** Consome atomicamente SÓ o desafio desta sessão (challengeId). */
async function consumeChallenge(deps: SupabaseDeps, purpose: string, userId: string | null, challengeId: unknown): Promise<string | null> {
  if (typeof challengeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(challengeId)) return null;
  const v = await deps.rpc('passkey_consume_challenge', {
    p_id: challengeId, p_purpose: purpose, p_user_id: userId,
  }).catch(() => null);
  return typeof v === 'string' && v ? v : null;
}
async function persistentRate(deps: SupabaseDeps, req: ApiRequest, action: string): Promise<boolean> {
  const { sha256Hex } = await import('./_lib/supabase.js');
  const ok = await deps.rpc('consume_rate_limit', {
    p_key: `passkey-${action}:${sha256Hex(clientIp(req))}`, p_limit: 20, p_window_seconds: 900,
  }).catch(() => null);
  return ok === true;
}
// Face ID confirmado neste aparelho: emite o cookie de aparelho
// confiável (30 dias, separado da sessão) para o PIN entrar direto
// da próxima vez, mesmo depois de Sair/trocar de usuário.
async function trustThisDevice(deps: SupabaseDeps, res: ApiResponse, userId: string): Promise<void> {
  const trusted = newTrustedToken();
  const ok = await deps.rpc('auth_create_trusted_device', {
    p_user_id: userId, p_token_hash: trusted.hash, p_expires_at: trustedExpiresAt(),
  }).catch(() => null);
  if (ok === true) setTrustedCookie(res, trusted.token);
}
async function requireAdmin(deps: SupabaseDeps, req: ApiRequest) {
  const token = bearerToken(req);
  const claims = token ? verifyStaffJwt(deps, token) : null;
  if (!claims) return null;
  const caller = asAuthLookup(await deps.rpc('auth_lookup_user_by_id', { p_user_id: claims.appUserId }));
  if (!caller || caller.user.active === false || caller.user.role !== 'admin' ||
      caller.user.role !== claims.appRole || caller.credential?.tokenVersion !== claims.tokenVersion ||
      !caller.credential?.hash || caller.credential?.mustChangePin) return null;
  return caller;
}

/** Emite sessão do Dono + aparelho confiável neste aparelho. */
async function issueOwnerSession(deps: SupabaseDeps, res: ApiResponse, userId: string) {
  const lookup = asAuthLookup(await deps.rpc('auth_lookup_user_by_id', { p_user_id: userId }));
  if (!lookup || lookup.user.active === false || lookup.user.role !== 'admin' || !lookup.credential?.hash) return null;
  const mustChangePin = lookup.credential.mustChangePin === true;
  const success = (await deps.rpc('auth_record_login_success', {
    p_user_id: lookup.user.id, p_salt: null, p_must_change_pin: mustChangePin,
  })) as { tokenVersion?: number } | null;
  const tokenVersion = typeof success?.tokenVersion === 'number' ? success.tokenVersion : lookup.credential.tokenVersion ?? 1;
  const refresh = newRefreshToken();
  await deps.rpc('auth_create_refresh_token', {
    p_user_id: lookup.user.id, p_token_hash: refresh.hash,
    p_family_id: refresh.familyId, p_expires_at: refreshExpiresAt(),
  });
  setRefreshCookie(res, refresh.token);
  await trustThisDevice(deps, res, lookup.user.id);
  const { token, expiresAt } = signStaffJwt(deps, lookup.user, tokenVersion);
  return { token, expiresAt, mustChangePin, user: { id: lookup.user.id, name: lookup.user.name, role: lookup.user.role } };
}

export function createPasskeyHandler(deps: SupabaseDeps | null) {
  return async (req: ApiRequest, res: ApiResponse): Promise<void> => {
    if (req.method !== 'POST') return send(res, 405, { error: 'Método não permitido.' });
    if (!deps) return send(res, 503, { error: SUPABASE_MISSING_ERROR });
    const body = readJsonBody(req);
    const action = typeof body.action === 'string' ? body.action : '';
    const { rpID, origin } = originFromReq(req);
    try {
      // ---- Entrar como Dono com Face ID (sem PIN) ----
      if (action === 'loginOptions') {
        if (rateLimited(`passkey:${clientIp(req)}`, 20, 15 * 60_000) || !(await persistentRate(deps, req, 'options'))) {
          return send(res, 429, { error: 'Muitas tentativas. Aguarde um pouco ou entre com o PIN.' });
        }
        const creds = await activeCreds(deps, rpID);
        if (!creds.length) return send(res, 404, { error: 'Nenhuma chave de acesso cadastrada ainda. Entre com o PIN e cadastre em Dados da loja.' });
        const options = await generateAuthenticationOptions({
          rpID, userVerification: 'required',
          allowCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports as never })),
        });
        const challengeId = await saveChallenge(deps, 'login', options.challenge, null);
        return send(res, 200, { options, challengeId });
      }
      if (action === 'loginVerify' || action === 'stepupVerify') {
        if (!(await persistentRate(deps, req, 'verify'))) {
          return send(res, 429, { error: 'Muitas tentativas. Aguarde um pouco ou entre com o PIN.' });
        }
        const response = body.response as { id?: string } | undefined;
        if (!response?.id) return send(res, 400, { error: 'Resposta da chave de acesso inválida.' });
        const creds = await activeCreds(deps, rpID);
        const cred = creds.find((c) => c.credential_id === response.id);
        if (!cred) {
          return send(res, 401, { error: 'Não foi possível confirmar a chave de acesso. Entre com o PIN.' });
        }
        const purpose = action === 'loginVerify' ? 'login' : 'stepup';
        const challenge = await consumeChallenge(deps, purpose, purpose === 'stepup' ? cred.user_id : null, body.challengeId);
        if (!challenge) return send(res, 401, { error: 'Tempo esgotado. Toque de novo para confirmar com Face ID.' });
        let verification;
        try {
          verification = await verifyAuthenticationResponse({
            response: response as never, expectedChallenge: challenge,
            expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
            credential: {
              id: cred.credential_id,
              publicKey: Buffer.from(cred.public_key, 'base64url'),
              counter: Number(cred.counter) || 0,
              transports: cred.transports as never,
            },
          });
        } catch { return send(res, 401, { error: 'Não foi possível confirmar a chave de acesso. Entre com o PIN.' }); }
        if (!verification.verified) return send(res, 401, { error: 'Não foi possível confirmar a chave de acesso. Entre com o PIN.' });
        await deps.rest(`passkey_credentials?credential_id=eq.${enc(cred.credential_id)}`, {
          method: 'PATCH',
          body: { counter: verification.authenticationInfo.newCounter, last_used_at: new Date().toISOString() },
        });
        const lookup = asAuthLookup(await deps.rpc('auth_lookup_user_by_id', { p_user_id: cred.user_id }));
        if (!lookup || lookup.user.active === false || lookup.user.role !== 'admin') {
          return send(res, 401, { error: 'Não foi possível confirmar a chave de acesso. Entre com o PIN.' });
        }
        // Só confirmação de entrada (aparelho novo) entra no
        // histórico; step-up já logado (ex.: certificado) não polui.
        if (purpose === 'login') await deps.rest('passkey_login_attempts', { method: 'POST', body: { user_id: cred.user_id, kind: 'faceid_ok', ip: clientIp(req) } }).catch(() => null);
        if (purpose === 'stepup') return send(res, 200, { ok: true, confirmedAt: new Date().toISOString() });
        // Confirmação por QR: o iPhone só aprova a entrada do PC,
        // sem receber sessão nova aqui.
        const approval = body.approval as { id?: unknown; secret?: unknown } | undefined;
        if (approval) {
          const id = typeof approval.id === 'string' ? approval.id : '';
          const secret = typeof approval.secret === 'string' ? approval.secret : '';
          if (!/^[0-9a-f-]{36}$/i.test(id) || secret.length < 20) {
            return send(res, 400, { error: 'QR inválido. Gere um novo no computador.' });
          }
          const approved = await deps.rpc('auth_approve_passkey_approval', {
            p_id: id, p_secret_hash: sha256Hex(secret), p_user_id: cred.user_id,
          }).catch(() => null);
          if (approved !== true) return send(res, 410, { error: 'Este QR expirou ou já foi usado. Gere um novo no computador.' });
          return send(res, 200, { ok: true, approved: true });
        }
        const session = await issueOwnerSession(deps, res, cred.user_id);
        if (!session) return send(res, 401, { error: 'Não foi possível confirmar a chave de acesso. Entre com o PIN.' });
        return send(res, 200, session);
      }

      // ---- Aprovação por QR (programa instalado/Windows) ----
      // PIN certo no PC (pendingToken) gera QR curto; iPhone aprova
      // com Face ID (loginVerify+approval); PC coleta a sessão 1x.
      if (action === 'approvalCreate' || action === 'approvalPoll') {
        const pending = typeof body.pendingToken === 'string'
          ? verifyPasskeyPending(deps, body.pendingToken) : null;
        if (!pending) return send(res, 401, { error: 'Tempo esgotado. Digite o PIN de novo.' });
        const lookup = asAuthLookup(await deps.rpc('auth_lookup_user_by_id', { p_user_id: pending.appUserId }));
        if (!lookup || lookup.user.active === false || lookup.user.role !== 'admin' ||
            !lookup.credential?.hash || lookup.credential.tokenVersion !== pending.tokenVersion) {
          return send(res, 401, { error: 'Tempo esgotado. Digite o PIN de novo.' });
        }
        if (action === 'approvalCreate') {
          if (!(await persistentRate(deps, req, 'approval'))) {
            return send(res, 429, { error: 'Muitas tentativas. Aguarde um pouco.' });
          }
          const secret = randomBytes(32).toString('base64url');
          const expiresAt = new Date(Date.now() + 3 * 60_000).toISOString();
          const id = await deps.rpc('auth_create_passkey_approval', {
            p_user_id: pending.appUserId, p_secret_hash: sha256Hex(secret), p_expires_at: expiresAt,
          }).catch(() => null);
          if (typeof id !== 'string' || !id) return send(res, 503, { error: 'Não foi possível gerar o QR agora. Tente de novo.' });
          // Troca de domínio: se neste endereço ainda não há chave,
          // mas há em outro domínio conhecido, o QR abre LÁ (onde o
          // Face ID confere) e a sessão nasce aqui; depois o Dono
          // cadastra a chave deste domínio em Dados da loja. Sem
          // isso, PIN+Face ID travaria a entrada no endereço novo.
          let approveOrigin: string | null = null;
          const mine = await allActiveCreds(deps, pending.appUserId).catch(() => [] as CredRow[]);
          if (mine.length && !mine.some((c) => credRpId(c) === rpID)) {
            const other = mine.map((c) => credRpId(c)).find((rp) => isAllowedRpId(rp));
            if (other) approveOrigin = originForRpId(other);
          }
          return send(res, 200, { approvalId: id, secret, expiresAt, approveOrigin });
        }
        const approvalId = typeof body.approvalId === 'string' ? body.approvalId : '';
        if (!/^[0-9a-f-]{36}$/i.test(approvalId)) return send(res, 400, { error: 'QR inválido.' });
        const status = await deps.rpc('auth_passkey_approval_status', {
          p_id: approvalId, p_user_id: pending.appUserId,
        }).catch(() => null);
        if (status === 'pending') return send(res, 200, { status: 'pending' });
        if (status !== 'approved') return send(res, 410, { error: 'Este QR expirou ou já foi usado. Digite o PIN de novo.' });
        const consumed = await deps.rpc('auth_consume_passkey_approval', {
          p_id: approvalId, p_user_id: pending.appUserId,
        }).catch(() => null);
        if (consumed !== true) return send(res, 410, { error: 'Este QR expirou ou já foi usado. Digite o PIN de novo.' });
        const session = await issueOwnerSession(deps, res, pending.appUserId);
        if (!session) return send(res, 401, { error: 'Não foi possível entrar. Digite o PIN de novo.' });
        return send(res, 200, { status: 'approved', ...session });
      }

      // ---- Daqui em diante: só Dono logado (com PIN ou Face ID) ----
      const admin = await requireAdmin(deps, req);
      if (!admin) return send(res, 401, { error: 'Não autorizado. Entre como Dono.' });
      const userId = admin.user.id;

      if (action === 'list') {
        const creds = await activeCreds(deps, rpID, userId);
        return send(res, 200, { credentials: creds.map((c) => ({
          id: c.credential_id, name: c.name, rpId: credRpId(c), deviceType: c.device_type, backedUp: c.backed_up,
          createdAt: c.created_at, lastUsedAt: c.last_used_at,
        })) });
      }
      if (action === 'registerOptions') {
        const creds = await activeCreds(deps, rpID, userId);
        const options = await generateRegistrationOptions({
          rpName: RP_NAME, rpID, userName: admin.user.name, userDisplayName: admin.user.name,
          userID: Buffer.from(userId),
          attestationType: 'none',
          excludeCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports as never })),
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        });
        const challengeId = await saveChallenge(deps, 'register', options.challenge, userId);
        return send(res, 200, { options, challengeId });
      }
      if (action === 'registerVerify') {
        const challenge = await consumeChallenge(deps, 'register', userId, body.challengeId);
        if (!challenge) return send(res, 401, { error: 'Tempo esgotado. Toque em cadastrar de novo.' });
        let verification;
        try {
          verification = await verifyRegistrationResponse({
            response: body.response as never, expectedChallenge: challenge,
            expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
          });
        } catch { return send(res, 400, { error: 'Não foi possível cadastrar esta chave. Tente de novo neste aparelho.' }); }
        if (!verification.verified || !verification.registrationInfo) {
          return send(res, 400, { error: 'Não foi possível cadastrar esta chave. Tente de novo neste aparelho.' });
        }
        const info = verification.registrationInfo;
        const name = (typeof body.name === 'string' && body.name.trim()) || 'Aparelho do dono';
        await deps.rest('passkey_credentials', {
          method: 'POST', prefer: 'resolution=merge-duplicates',
          body: {
            credential_id: info.credential.id, user_id: userId,
            public_key: Buffer.from(info.credential.publicKey).toString('base64url'),
            counter: info.credential.counter, transports: info.credential.transports ?? [],
            device_type: info.credentialDeviceType, backed_up: info.credentialBackedUp,
            name: name.slice(0, 60), revoked_at: null,
            // Sempre grava o domínio: o padrão antigo da coluna era
            // o endereço excluído da Vercel.
            rp_id: rpID,
          },
        });
        await trustThisDevice(deps, res, userId);
        return send(res, 200, { ok: true });
      }
      if (action === 'stepupOptions') {
        const creds = await activeCreds(deps, rpID, userId);
        if (!creds.length) return send(res, 404, { error: 'Nenhuma chave de acesso cadastrada.' });
        const options = await generateAuthenticationOptions({
          rpID, userVerification: 'required',
          allowCredentials: creds.map((c) => ({ id: c.credential_id, transports: c.transports as never })),
        });
        const challengeId = await saveChallenge(deps, 'stepup', options.challenge, userId);
        return send(res, 200, { options, challengeId });
      }
      if (action === 'revoke') {
        const id = typeof body.credentialId === 'string' ? body.credentialId : '';
        if (!id) return send(res, 400, { error: 'Informe a chave.' });
        await deps.rest(`passkey_credentials?credential_id=eq.${enc(id)}&user_id=eq.${enc(userId)}`, {
          method: 'PATCH', body: { revoked_at: new Date().toISOString() },
        });
        await deps.rpc('auth_revoke_trusted_devices', { p_user_id: userId }).catch(() => null);
        // Revogar não libera PIN em aparelho novo. Este aparelho,
        // onde o Dono já está logado, continua conhecido para ele
        // recadastrar a chave; os demais perdem a lembrança.
        await trustThisDevice(deps, res, userId);
        return send(res, 200, { ok: true });
      }
      if (action === 'attempts') {
        // Tela mostra só acesso estranho: PIN errado e aparelho
        // desconhecido. Linha antiga de aparelho conhecido (antes
        // de 01/01/2027) fica fora da exibição.
        const rows = await deps.rest('passkey_login_attempts?select=kind,ip,created_at&kind=neq.pin_aparelho_conhecido&order=created_at.desc&limit=20');
        return send(res, 200, { attempts: Array.isArray(rows) ? rows : [] });
      }
      // Esquecer este aparelho SEM revogar a chave: apaga a lembrança
      // de 30 dias (e a sessão deste aparelho), então a próxima
      // entrada volta a ser PIN + Face ID. É o caminho de teste real.
      if (action === 'forgetDevice') {
        await deps.rpc('auth_revoke_trusted_devices', { p_user_id: userId });
        const refresh = readRefreshCookie(req);
        if (refresh) {
          await deps.rpc('auth_revoke_refresh_token', {
            p_token_hash: sha256Hex(refresh),
          }).catch(() => null);
        }
        clearTrustedCookie(res);
        clearRefreshCookie(res);
        return send(res, 200, { ok: true });
      }
      // Encerrar sessões: TODOS os aparelhos, inclusive este. O RPC
      // revoga refresh + aparelhos confiáveis e sobe o token_version
      // (JWT vigente morre na hora). Aqui limpamos também os cookies
      // deste aparelho; a tela sai da sessão ao receber o ok e a
      // próxima entrada volta a ser PIN + Face ID.
      if (action === 'revokeSessions') {
        await deps.rpc('auth_revoke_refresh_tokens', { p_user_id: userId });
        clearTrustedCookie(res);
        clearRefreshCookie(res);
        return send(res, 200, { ok: true });
      }
      return send(res, 400, { error: 'Ação desconhecida.' });
    } catch (err) {
      return send(res, 503, { error: dbErrorMessage(err) });
    }
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!resolveBackend(req, res)) return;
  return createPasskeyHandler(getSupabaseDeps())(req, res);
}
