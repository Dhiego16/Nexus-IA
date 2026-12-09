// Limite simples por IP, em memória (mapa do processo).
//
// LIMITAÇÃO DOCUMENTADA: cada instância serverless do Vercel tem seu
// próprio mapa, que zera a cada cold start — o limite é por instância,
// não global. Para um PDV de loja (poucas consultas públicas por minuto)
// isso basta para frear varredura casual de números de OS; um limite
// rigoroso e distribuído exigiria um contador externo (ex.: Upstash).
export interface RateBucket {
  count: number;
  resetAt: number;
}

const hits = new Map<string, RateBucket>();

/** Devolve true quando a chave já estourou `limit` requisições na janela. */
export function rateLimited(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): boolean {
  const cur = hits.get(key);
  if (!cur || now >= cur.resetAt) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  cur.count += 1;
  return cur.count > limit;
}

/** Só para testes. */
export function resetRateLimits(): void {
  hits.clear();
}
