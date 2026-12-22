import { useEffect, useRef, useState } from 'react';
import type { DB, Notification, User } from '../types';
import { whatsappLink } from '../store';
import { loadSeenIds, pickNewToasts, saveSeenIds } from '../statusToast';

// Máximo de avisos visíveis ao mesmo tempo; os demais esperam na fila.
const MAX_VISIBLE = 3;

/**
 * Avisos em tempo real de mudança de status de OS. Mostra um toast no canto
 * da tela sempre que chega um aviso novo criado por OUTRO usuário. Não usa
 * notificação do navegador. A aba Avisos e o selo continuam como antes.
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
  const prevRef = useRef<Notification[]>(db.notifications);
  const seenRef = useRef<Set<string>>(loadSeenIds(localStorage));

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
    if (fresh.length > 0) setToasts((t) => [...fresh, ...t].slice(0, 10));
  }, [db.notifications, user.id, user.role]);

  const visible = toasts.slice(0, MAX_VISIBLE);
  const dismiss = (id: string) => setToasts((t) => t.filter((n) => n.id !== id));
  if (visible.length === 0) return null;

  return (
    <div className="toast-stack">
      {visible.map((n) => {
        const order = db.orders.find((o) => o.id === n.orderId);
        const customer = order ? db.customers.find((c) => c.id === order.customerId) : undefined;
        return (
          <div key={n.id} className="toast">
            <div className="toast-body">
              <strong>OS #{n.orderNumber} — {customer?.name || 'Cliente'}</strong>
              <span>Status: {order?.status ?? 'atualizado'}</span>
              <span className="muted small">por {n.createdBy?.name || 'outro usuário'}</span>
            </div>
            <div className="toast-actions">
              <button className="btn" onClick={() => { dismiss(n.id); onOpenNotices(); }}>Ver aviso</button>
              {n.phone && <a className="btn secondary" href={whatsappLink(n.phone, n.message)} target="_blank" rel="noreferrer">WhatsApp</a>}
              <button className="link-btn" onClick={() => dismiss(n.id)}>Dispensar</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
