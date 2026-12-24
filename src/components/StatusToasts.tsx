import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DB, Notification, User } from '../types';
import { whatsappLink } from '../store';
import { loadSeenIds, pickNewToasts, saveSeenIds } from '../statusToast';

// Tempo que o aviso da frente fica na tela antes de sair sozinho.
// Os de trás da pilha NÃO contam esse tempo: só começam quando viram
// o da frente, para nenhum aviso importante sumir sem ser visto.
// Com o mouse em cima (pilha aberta), a contagem pausa.
const AUTO_DISMISS_MS = 9000;
const LEAVE_MS = 350;
// Pilha fechada: cada cartão de trás sobe PEEK px e encolhe um pouco.
// O deslocamento precisa vencer o encolhimento (origem embaixo), senão
// a borda de trás some atrás do cartão da frente e ninguém vê a pilha.
const PEEK_PX = 24;
const EXPANDED_GAP_PX = 10;
const MAX_PEEK_DEPTH = 2;

/**
 * Avisos em tempo real de mudança de status de OS, em pilha estilo iPhone:
 * o aviso novo entra na frente e empurra os antigos para trás, encolhendo.
 * Passar o mouse (ou focar com o teclado) abre a pilha e mostra todos;
 * cada um fecha no seu X e o da frente some sozinho depois de alguns
 * segundos, deslizando para fora. Não usa notificação do navegador.
 * A aba Avisos e o selo continuam como antes.
 */
export function StatusToasts({
  db,
  user,
  onOpenNotices,
}: {
  db: DB;
  user: User;
  onOpenNotices: () => void;
}) {
  const [toasts, setToasts] = useState<Notification[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [leaving, setLeaving] = useState<Set<string>>(new Set());
  // Altura real de cada cartão, para a pilha aberta empilhar sem pulo
  // e a fechada reservar o espaço das bordas que aparecem atrás.
  const [heights, setHeights] = useState<Record<string, number>>({});
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevRef = useRef<Notification[]>(db.notifications);
  const seenRef = useRef<Set<string>>(loadSeenIds(localStorage));
  // Tempo restante de cada aviso; só o da frente desconta (pilha fechada).
  const remainingRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const { toasts: fresh, seen } = pickNewToasts(
      prevRef.current,
      db.notifications,
      seenRef.current,
      user.id,
      user.role,
    );
    prevRef.current = db.notifications;
    seenRef.current = seen;
    saveSeenIds(localStorage, seen);
    if (fresh.length > 0) {
      fresh.forEach((n) => remainingRef.current.set(n.id, AUTO_DISMISS_MS));
      setToasts((t) => [...fresh, ...t].slice(0, 10));
    }
  }, [db.notifications, user.id, user.role]);

  const dismiss = (id: string) => {
    setLeaving((s) => {
      if (s.has(id)) return s;
      const next = new Set(s);
      next.add(id);
      return next;
    });
    window.setTimeout(() => {
      remainingRef.current.delete(id);
      setToasts((t) => t.filter((n) => n.id !== id));
      setLeaving((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }, LEAVE_MS);
  };

  // Contagem regressiva: pausa com a pilha aberta (mouse em cima/foco).
  // Fechada, só o aviso da frente desconta; os de trás esperam a vez.
  useEffect(() => {
    if (toasts.length === 0 || expanded) return;
    const front = toasts.find((n) => !leaving.has(n.id));
    if (!front) return;
    const tickMs = 250;
    const timer = window.setInterval(() => {
      const left = (remainingRef.current.get(front.id) ?? AUTO_DISMISS_MS) - tickMs;
      remainingRef.current.set(front.id, left);
      if (left <= 0) {
        window.clearInterval(timer);
        dismiss(front.id);
      }
    }, tickMs);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toasts, expanded, leaving]);

  useLayoutEffect(() => {
    const next: Record<string, number> = {};
    let changed = false;
    toasts.forEach((n) => {
      const el = cardRefs.current.get(n.id);
      const h = el ? el.offsetHeight : heights[n.id] ?? 150;
      next[n.id] = h;
      if (heights[n.id] !== h) changed = true;
    });
    if (changed) setHeights(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toasts, expanded]);

  if (toasts.length === 0) return null;
  const hiddenCount = toasts.length - 1;
  const heightOf = (id: string) => heights[id] ?? 150;
  // Deslocamento de cada cartão na pilha aberta: soma dos que estão
  // abaixo dele (o da frente fica colado embaixo).
  const expandedOffsets: number[] = [];
  toasts.forEach((n, i) => {
    expandedOffsets.push(
      i === 0 ? 0 : expandedOffsets[i - 1] + heightOf(toasts[i - 1].id) + EXPANDED_GAP_PX,
    );
  });
  const expandedHeight =
    expandedOffsets[expandedOffsets.length - 1] + heightOf(toasts[toasts.length - 1].id);
  const closedHeight =
    heightOf(toasts[0].id) + Math.min(hiddenCount, MAX_PEEK_DEPTH) * PEEK_PX;
  // Todos os cartões com a altura do maior: o da frente tem a linha
  // "+N avisos atrás" e fica mais alto; sem igualar, o cartão de trás
  // (mais baixo) some atrás dele e a pilha não aparece.
  const cardMinHeight = Math.max(...toasts.map((n) => heightOf(n.id)));

  return (
    <div
      className={`toast-stack${expanded ? ' expanded' : ''}`}
      style={{ height: expanded ? expandedHeight : closedHeight }}
      onMouseEnter={() => setExpanded(true)}
      onMouseLeave={() => setExpanded(false)}
      onFocus={() => setExpanded(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setExpanded(false);
      }}
    >
      {toasts.map((n, i) => {
        const order = db.orders.find((o) => o.id === n.orderId);
        const customer = order ? db.customers.find((c) => c.id === order.customerId) : undefined;
        const depth = Math.min(i, MAX_PEEK_DEPTH);
        const isLeaving = leaving.has(n.id);
        const baseY = expanded ? -expandedOffsets[i] : -depth * PEEK_PX;
        return (
          <div
            key={n.id}
            ref={(el) => {
              if (el) cardRefs.current.set(n.id, el);
              else cardRefs.current.delete(n.id);
            }}
            className={`toast${isLeaving ? ' leaving' : ''}`}
            data-depth={expanded ? 0 : depth}
            style={{
              zIndex: toasts.length - i,
              minHeight: cardMinHeight,
              transform: isLeaving
                ? `translateY(${baseY}px) translateX(120%)`
                : expanded
                  ? `translateY(${baseY}px) scale(1)`
                  : `translateY(${baseY}px) scale(${1 - depth * 0.04})`,
              opacity: isLeaving ? 0 : expanded ? 1 : i > MAX_PEEK_DEPTH ? 0 : 1 - depth * 0.14,
              pointerEvents: expanded || i === 0 ? 'auto' : 'none',
            }}
            aria-hidden={!expanded && i > 0}
          >
            <button
              type="button"
              className="toast-close"
              aria-label="Fechar aviso"
              onClick={() => dismiss(n.id)}
            >
              ×
            </button>
            <div className="toast-body">
              <strong>OS #{n.orderNumber} — {customer?.name || 'Cliente'}</strong>
              <span>Status: {order?.status ?? 'atualizado'}</span>
              <span className="muted small">por {n.createdBy?.name || 'outro usuário'}</span>
              {!expanded && i === 0 && hiddenCount > 0 && (
                <span className="muted small">
                  +{hiddenCount} {hiddenCount === 1 ? 'aviso atrás' : 'avisos atrás'} — passe o mouse para ver
                </span>
              )}
            </div>
            <div className="toast-actions">
              <button className="btn" onClick={() => { dismiss(n.id); onOpenNotices(); }}>Ver aviso</button>
              {n.phone && <a className="btn secondary" href={whatsappLink(n.phone, n.message)} target="_blank" rel="noreferrer">WhatsApp</a>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
