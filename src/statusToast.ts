// Lógica pura do aviso em tempo real de mudança de status de OS (testável em Node).
// Quando um aviso NOVO chega pela sincronização, o aparelho do atendente/caixa
// ou do admin mostra um toast na tela — sem notificação do navegador.
// Regras: nunca dispara para quem fez a mudança, nunca para avisos antigos
// (sem createdBy) e nunca duas vezes para o mesmo aviso (ids vistos por aparelho).
import type { Notification } from './types';

const SEEN_KEY = 'kactus-pdv-toast-seen-v1';

type StorageLike = {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
};

/** Ids de avisos já vistos neste aparelho (para não mostrar duas vezes). */
export function loadSeenIds(storage: StorageLike): Set<string> {
  try {
    const raw = storage.getItem(SEEN_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

export function saveSeenIds(storage: StorageLike, ids: Set<string>): void {
  try {
    storage.setItem(SEEN_KEY, JSON.stringify([...ids]));
  } catch {
    // armazenamento indisponível: segue sem persistir
  }
}

/**
 * Decide quais avisos novos viram toast para o usuário atual.
 * `prev` é a lista de avisos da renderização anterior; `next` é a atual.
 * Retorna os avisos a mostrar e o conjunto atualizado de vistos (que já
 * inclui todos os novos, mesmo os que não viram toast).
 */
export function pickNewToasts(
  prev: Notification[],
  next: Notification[],
  seen: Set<string>,
  currentUserId: string,
  role: string,
): { toasts: Notification[]; seen: Set<string> } {
  const prevIds = new Set(prev.map((n) => n.id));
  const nextSeen = new Set(seen);
  const toasts: Notification[] = [];
  for (const n of next) {
    if (prevIds.has(n.id)) continue; // já estava na tela anterior
    if (nextSeen.has(n.id)) continue; // já mostrado antes
    nextSeen.add(n.id);
    // Só atendente/caixa e admin recebem; só avisos criados por outro usuário.
    if (role !== 'caixa' && role !== 'admin') continue;
    if (!n.createdBy || n.createdBy.id === currentUserId) continue;
    toasts.push(n);
  }
  return { toasts, seen: nextSeen };
}

/** Na primeira abertura, marca os avisos existentes como já vistos (sem toast). */
export function markAllAsSeen(notifications: Notification[], seen: Set<string>): Set<string> {
  const next = new Set(seen);
  notifications.forEach((n) => next.add(n.id));
  return next;
}
