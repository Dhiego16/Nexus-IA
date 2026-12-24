import { useEffect, useState } from 'react';
import { currentPopup, settlePopup, subscribePopup } from '../popupQueue';

/**
 * Host do popup único do PDV. Renderizar uma vez no App (na tela de login
 * e dentro do app). Mostra o primeiro popup da fila; os demais esperam.
 * Esc ou clicar fora do cartão fecha como Cancelar (confirmação) ou OK (aviso).
 */
export function PopupHost() {
  const [, setTick] = useState(0);
  useEffect(() => subscribePopup(() => setTick((t) => t + 1)), []);
  const current = currentPopup();

  useEffect(() => {
    if (!current) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') settlePopup(current.id, current.kind === 'alert');
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [current]);

  if (!current) return null;
  const isConfirm = current.kind === 'confirm';
  return (
    <div className="modal-backdrop" onClick={() => settlePopup(current.id, !isConfirm)}>
      <div className="modal popup" role="alertdialog" onClick={(e) => e.stopPropagation()}>
        <p className="popup-message">{current.message}</p>
        <div className="actions">
          {isConfirm && (
            <button className="btn ghost" onClick={() => settlePopup(current.id, false)}>
              Cancelar
            </button>
          )}
          <button className="btn" autoFocus onClick={() => settlePopup(current.id, true)}>
            {isConfirm ? (current.confirmLabel || 'Confirmar') : 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}
