// POST /api/login — { username, pin } → { token, expiresAt, user,
// mustChangePin } + cookie HttpOnly de renovação (POST /api/refresh).
//
// Backend único: Supabase (Firestore fechado em 30/12/2026). PIN
// conferido contra o hash scrypt (private.credentials via RPC
// só-service_role); bloqueio 5 tentativas/15 min; qualquer erro de
// infra = 503 honesto, nunca "senha incorreta" (lição de 29/12/2026).
//
// Auditoria 30/12/2026 (PIN):
// - NÃO existe mais senha inicial conhecida no código público. O
//   bootstrap de um acesso seedado sem credencial só acontece com a
//   variável BOOTSTRAP_PIN definida no servidor (mín. 6, fora da
//   política de senha fraca) — sem ela, ninguém entra sem credencial
//   e o dono define a senha pela tela Equipe.
// - Quem entra com senha fraca/óbvia (ex.: a inicial antiga) recebe
//   mustChangePin=true e a tela obriga a trocar antes de usar o PDV;
//   a marca fica no banco (credentials.must_change_pin) para o
//   refresh na abertura não burlar a troca. Quem já tem senha própria
//   não óbvia entra normal, sem troca forçada.
import { hashPin, verifyPin } from './_lib/crypto.js';
import { isWeakPin } from './_lib/pinPolicy.js';
import { clientIp, readJsonBody, send, type ApiRequest, type ApiResponse } from './_lib/http.js';
import { timingSafeEqual } from 'node:crypto';
import { dbErrorMessage } from './_lib/dbError.js';
import { resolveBackend } from './_lib/backend.js';
import { credRpId, originFromReq } from './_lib/passkeyRp.js';
import {
  asAuthLookup,
  getSupabaseDeps,
  newRefreshToken,
  newTrustedToken,
  readRefreshCookie,
  readTrustedCookie,
  refreshExpiresAt,
  setRefreshCookie,
  setTrustedCookie,
  trustedExpiresAt,
  sha256Hex,
  signPasskeyPending,
  signStaffJwt,
  SUPABASE_MISSING_ERROR,
  type SupabaseDeps,
} from './_lib/supabase.js';

export const GENERIC_LOGIN_ERROR = 'Usuário ou senha incorretos.';
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
export const SEED_USER_IDS = ['u-admin', 'u-caixa', 'u-tecnico'];

/**
 * Senha de bootstrap vinda do servidor (BOOTSTRAP_PIN), ou null.
 * Fraca/curta demais é ignorada (fail closed): bootstrap nunca pode
 * ser uma senha adivinhável, nem por engano de configuração.
 */
export function bootstrapPin(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = (env.BOOTSTRAP_PIN || '').trim();
  if (raw.length < 6 || isWeakPin(raw)) return null;
  return raw;
}

export function createSupabaseLoginHandler(
  deps: SupabaseDeps | null,
  env: Record<string, string | undefined> = process.env,
) {
  return async (req: ApiRequest, res: ApiResponse): Promise<void> => {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'Método não permitido.' });
      return;
    }
    if (!deps) {
      send(res, 503, { error: SUPABASE_MISSING_ERROR });
      return;
    }
    try {
      const body = readJsonBody(req);
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
      if (!username || !pin || username.length > 64 || pin.length > 64) {
        send(res, 401, { error: GENERIC_LOGIN_ERROR });
        return;
      }
      // Rate limit persistente por IP e IP+usuário ANTES do scrypt
      // (brute force distribuído/spraying e flood de CPU).
      const ipHash = sha256Hex(clientIp(req));
      const [ipOk, pairOk] = await Promise.all([
        deps.rpc('consume_rate_limit', { p_key: `login-ip:${ipHash}`, p_limit: 30, p_window_seconds: 900 }),
        deps.rpc('consume_rate_limit', { p_key: `login-pair:${ipHash}:${sha256Hex(username.toLowerCase())}`, p_limit: 10, p_window_seconds: 900 }),
      ]);
      if (ipOk !== true || pairOk !== true) {
        send(res, 429, { error: 'Muitas tentativas. Aguarde um pouco e tente de novo.' });
        return;
      }
      const lookup = asAuthLookup(
        await deps.rpc('auth_lookup_user', { p_username: username }),
      );
      if (!lookup) {
        // Usuário inexistente: confere contra hash dummy para o tempo
        // de resposta não revelar existência, e responde o genérico.
        verifyPin(pin, { salt: '00'.repeat(16), hash: '00'.repeat(64) });
        send(res, 401, { error: GENERIC_LOGIN_ERROR });
        return;
      }
      const { user, credential } = lookup;
      // Reserva atômica da tentativa antes de conferir: teto real de
      // 5 mesmo em paralelo; travado responde com dummy scrypt para
      // não vazar existência/lock pelo tempo.
      if (credential?.salt && credential?.hash) {
        const allowed = await deps.rpc('auth_begin_login_attempt', { p_user_id: user.id });
        if (allowed !== true) {
          verifyPin(pin, { salt: '00'.repeat(16), hash: '00'.repeat(64) });
          send(res, 401, { error: GENERIC_LOGIN_ERROR });
          return;
        }
      }
      let ok = false;
      let bootstrap = false;
      if (credential?.salt && credential?.hash) {
        ok = verifyPin(pin, { salt: credential.salt, hash: credential.hash });
      } else if (SEED_USER_IDS.includes(user.id)) {
        const boot = bootstrapPin(env);
        if (boot && pin.length === boot.length && timingSafeEqual(Buffer.from(pin), Buffer.from(boot))) {
          ok = true;
          bootstrap = true;
        }
      }
      if (!ok) {
        // Tentativa já reservada/contada antes da conferência.
        if (user.role === 'admin') {
          if (typeof deps.rest === 'function') if (typeof deps.rest === 'function') await deps.rest('passkey_login_attempts', { method: 'POST', body: { user_id: user.id, kind: 'pin_errado', ip: clientIp(req) } }).catch(() => null);
        }
        send(res, 401, { error: GENERIC_LOGIN_ERROR });
        return;
      }
      // PIN certo não é falha: zera o contador da trava e devolve o
      // crédito do rate limit do par. Sem isso, Dono em aparelho
      // novo (PIN certo aguardando Face ID, sem login concluído)
      // travava repetindo o PIN certo. PIN errado segue contando.
      await Promise.all([
        deps.rpc('auth_reset_login_attempts', { p_user_id: user.id }).catch(() => null),
        deps.rpc('refund_rate_limit', {
          p_key: `login-pair:${ipHash}:${sha256Hex(username.toLowerCase())}`,
        }).catch(() => null),
      ]);
      // Dono com Face ID cadastrado: PIN adivinhado NÃO abre sozinho
      // em aparelho novo. Aparelho confiável (cookie pdv_trusted de
      // 30 dias, emitido ao confirmar o Face ID — sobrevive a Sair e
      // a trocar de usuário neste PC) entra direto e renova; sessão
      // válida dele também conta. Aparelho novo pede PIN + Face ID
      // (a tela chama /api/passkey na sequência, inclusive QR).
      if (user.role === 'admin') {
        // Uma vez cadastrado Face ID, revogar NÃO desliga a trava:
        // qualquer linha (ativa ou revogada) mantém o Dono protegido.
        // Sem chave ativa, aparelho desconhecido não entra só com PIN;
        // recadastro só de aparelho conhecido/sessão válida do Dono.
        const creds = (typeof deps.rest === 'function'
          ? await deps.rest(
            `passkey_credentials?select=credential_id,revoked_at,rp_id&user_id=eq.${encodeURIComponent(user.id)}`,
          ).catch(() => null)
          : null) as Array<{ revoked_at?: string | null; rp_id?: string | null }> | null;
        if (!Array.isArray(creds)) {
          send(res, 503, { error: 'Não foi possível confirmar a proteção do Dono agora. Tente de novo.' });
          return;
        }
        if (creds.length > 0) {
          // Chave ativa só conta se for DESTE endereço: chave do
          // domínio antigo excluído (Vercel) não aprova QR nenhum e
          // mandava o iPhone para o 404 (02/01/2027). Sem chave
          // ativa aqui, aparelho novo cai no recadastro, não no QR.
          const { rpID } = originFromReq(req);
          const hasActive = creds.some((c) => !c.revoked_at && credRpId(c) === rpID);
          let knownDevice = false;
          const trusted = readTrustedCookie(req);
          if (trusted) {
            const rotated = newTrustedToken();
            const owner = await deps.rpc('auth_rotate_trusted_device', {
              p_old_token_hash: sha256Hex(trusted),
              p_new_token_hash: rotated.hash,
              p_expires_at: trustedExpiresAt(),
            }).catch(() => null);
            if (owner === user.id) {
              knownDevice = true;
              setTrustedCookie(res, rotated.token);
            }
          }
          if (!knownDevice) {
            const cookie = readRefreshCookie(req);
            const owner = cookie
              ? await deps.rpc('auth_refresh_token_owner', { p_token_hash: sha256Hex(cookie) }).catch(() => null)
              : null;
            knownDevice = owner === user.id;
          }
          // Histórico visível é só acesso estranho (pedido dele em
          // 01/01/2027): PIN errado e aparelho desconhecido. Entrada
          // normal de aparelho conhecido não grava, para não poluir
          // a tela. A trava de força bruta conta em outro lugar
          // (auth_begin_login_attempt/rate limit) e não muda.
          if (!knownDevice && typeof deps.rest === 'function') await deps.rest('passkey_login_attempts', {
            method: 'POST',
            body: { user_id: user.id, kind: hasActive ? 'pin_ok_aguardando_faceid' : 'pin_ok_sem_chave_ativa', ip: clientIp(req) },
          }).catch(() => null);
          if (!knownDevice && !hasActive) {
            send(res, 403, {
              requiresPasskeyEnrollment: true,
              error: 'PIN certo, mas não há chave Face ID ativa neste endereço. Por segurança, aparelho novo não entra só com PIN: recadastre o Face ID num aparelho já conhecido do Dono (Dados da loja) e tente de novo.',
            });
            return;
          }
          if (!knownDevice) {
            send(res, 200, {
              requiresPasskey: true,
              // Prova curta (5 min) de que o PIN conferiu: gera a
              // aprovação por QR do iPhone no programa instalado,
              // onde a janela do Windows não alcança a chave.
              pendingToken: signPasskeyPending(deps, user.id, credential?.tokenVersion ?? 1),
              error: 'PIN certo. Agora confirme com Face ID para abrir o Dono neste aparelho.',
            });
            return;
          }
        }
      }
      // Troca obrigatória: bootstrap ou senha fraca/óbvia (inclui a
      // inicial antiga) ou marca já gravada no banco.
      const mustChangePin =
        bootstrap || isWeakPin(pin) || credential?.mustChangePin === true;
      const success = (await deps.rpc('auth_record_login_success', {
        p_user_id: user.id,
        // Hash novo só no bootstrap; login normal preserva o hash
        // atual (ninguém troca de senha sem pedir).
        p_salt: bootstrap ? undefined : null,
        ...(bootstrap ? pinHashParams(pin) : {}),
        p_must_change_pin: mustChangePin,
      })) as { tokenVersion?: number } | null;
      const tokenVersion =
        typeof success?.tokenVersion === 'number'
          ? success.tokenVersion
          : credential?.tokenVersion ?? 1;
      const refresh = newRefreshToken();
      await deps.rpc('auth_create_refresh_token', {
        p_user_id: user.id,
        p_token_hash: refresh.hash,
        p_family_id: refresh.familyId,
        p_expires_at: refreshExpiresAt(),
      });
      setRefreshCookie(res, refresh.token);
      const { token, expiresAt } = signStaffJwt(deps, user, tokenVersion);
      send(res, 200, {
        token,
        expiresAt,
        mustChangePin,
        user: { id: user.id, name: user.name, role: user.role },
      });
    } catch (err) {
      send(res, 503, { error: dbErrorMessage(err) });
    }
  };
}

/** hashPin no formato dos parâmetros das RPCs auth_*. */
export function pinHashParams(pin: string): {
  p_salt: string;
  p_hash: string;
  p_params: Record<string, unknown>;
} {
  const h = hashPin(pin);
  return {
    p_salt: h.salt,
    p_hash: h.hash,
    p_params: { algo: 'scrypt', N: 16384, r: 8, p: 1, keylen: 64, encoding: 'hex' },
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  if (!resolveBackend(req, res)) return;
  return createSupabaseLoginHandler(getSupabaseDeps())(req, res);
}
