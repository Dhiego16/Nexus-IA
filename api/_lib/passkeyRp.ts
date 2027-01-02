// Domínios (RP ID) da chave de acesso do Dono.
//
// Passkey é amarrada ao domínio: a chave cadastrada num endereço
// NÃO funciona em outro. O endereço antigo da Vercel foi excluído
// em 01/01/2027 e saiu da lista: chave só dele não aprova mais nada
// (em 02/01/2027 o QR caiu no 404 dela depois que a chave do
// endereço novo foi revogada). Cada domínio
// precisa do próprio cadastro, e o servidor só oferece/confere as
// chaves daquele domínio (coluna rp_id; linha antiga sem rp_id é do
// domínio atual). A trava PIN+Face ID do login continua valendo se
// existir chave em QUALQUER domínio — trocar de endereço não vira
// atalho para entrar só com o PIN; a aprovação por QR aponta para o
// domínio que tem a chave, e aí o Dono cadastra a chave do novo.
//
// Domínio definitivo futuro (próprio) entra sem mexer no código:
// variável PASSKEY_EXTRA_RP_IDS no servidor, separada por vírgula
// (ex.: "pdv.exemplo.com.br"), depois de aplicar a migration
// 20270101000001_passkey_rp_id.sql no banco daquele ambiente.
import type { ApiRequest } from './http.js';

export const PRODUCTION_RP_ID = 'kactus-pdv.cj22233333.workers.dev';
export const DEFAULT_RP_ID = PRODUCTION_RP_ID;
export const TEST_RP_ID = 'kactus-pdv-teste.cj22233333.workers.dev';

const BASE_RP_ALLOWLIST = new Set([
  DEFAULT_RP_ID,
  TEST_RP_ID,
  PRODUCTION_RP_ID,
  'localhost',
  '127.0.0.1',
]);

const HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export function rpIdFromHost(host: string): string {
  return host.trim().toLowerCase().split(':')[0].replace(/\.$/, '');
}

export function allowedRpIds(
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  const allowed = new Set(BASE_RP_ALLOWLIST);
  for (const raw of (env.PASSKEY_EXTRA_RP_IDS || '').split(',')) {
    const rp = rpIdFromHost(raw);
    if (HOSTNAME_RE.test(rp)) allowed.add(rp);
  }
  return allowed;
}

export function isAllowedRpId(
  rpID: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return allowedRpIds(env).has(rpIdFromHost(rpID));
}

/** Origem pública de um RP conhecido (para o QR de aprovação). */
export function originForRpId(rpID: string): string {
  const rp = rpIdFromHost(rpID);
  return rp === 'localhost' || rp === '127.0.0.1'
    ? `http://${rp}`
    : `https://${rp}`;
}

/**
 * RP/origem desta requisição. Host fora da lista cai no domínio
 * atual (comportamento de sempre): a verificação WebAuthn então não
 * confere com a origem real do navegador e falha fechada, nunca abre.
 */
export function originFromReq(
  req: ApiRequest,
  env: Record<string, string | undefined> = process.env,
): { rpID: string; origin: string } {
  // x-pdv-origin-host: cabeçalho próprio que o Worker da cópia
  // Cloudflare marca com o endereço público. x-forwarded-host NÃO
  // serve aqui: o gateway da Edge Function sobrescreve com o host
  // do Supabase (provado ao vivo em 01/01/2027, rp.id vinha errado).
  // Host fora da lista cai no domínio atual e a verificação
  // WebAuthn falha fechada, então cabeçalho forjado não abre nada.
  const host = String(
    req.headers['x-pdv-origin-host'] ||
    req.headers['x-forwarded-host'] || req.headers.host || DEFAULT_RP_ID,
  ).split(',')[0].trim().toLowerCase();
  const rpID = rpIdFromHost(host);
  if (!allowedRpIds(env).has(rpID)) {
    return { rpID: DEFAULT_RP_ID, origin: originForRpId(DEFAULT_RP_ID) };
  }
  if (rpID === 'localhost' || rpID === '127.0.0.1') {
    return { rpID, origin: `http://${host}` };
  }
  return { rpID, origin: originForRpId(rpID) };
}

/** Domínio de uma chave guardada; linha antiga (sem rp_id) é do atual. */
export function credRpId(row: { rp_id?: unknown } | null | undefined): string {
  const rp = typeof row?.rp_id === 'string' ? rpIdFromHost(row.rp_id) : '';
  return rp || DEFAULT_RP_ID;
}
