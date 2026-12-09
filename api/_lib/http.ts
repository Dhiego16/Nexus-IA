// Utilitários HTTP mínimos dos endpoints (sem depender dos tipos do Vercel,
// para os handlers serem testáveis com req/res falsos em Node).
export interface ApiRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  socket?: { remoteAddress?: string };
}

export interface ApiResponse {
  status(code: number): ApiResponse;
  json(body: unknown): void;
}

export function send(res: ApiResponse, code: number, body: unknown): void {
  res.status(code).json(body);
}

/** O Vercel já parseia o JSON do corpo; aceita também string crua. */
export function readJsonBody(req: ApiRequest): Record<string, unknown> {
  const b = req.body;
  if (typeof b === 'string') {
    try {
      const parsed: unknown = JSON.parse(b);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (b && typeof b === 'object') return b as Record<string, unknown>;
  return {};
}

export function clientIp(req: ApiRequest): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : fwd || '';
  return (first || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

/** Extrai o token de `Authorization: Bearer <token>` (ou null). */
export function bearerToken(req: ApiRequest): string | null {
  const h = req.headers.authorization;
  const value = Array.isArray(h) ? h[0] : h || '';
  const m = /^Bearer\s+(.+)$/i.exec(value.trim());
  return m ? m[1] : null;
}
