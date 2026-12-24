// Fila única de popups do PDV (lógica pura, sem React — testável em Node).
// Substitui window.alert / window.confirm: um só popup por vez, no visual
// do app. Quem chama recebe uma Promise que resolve quando o usuário responde:
// alertPopup resolve ao clicar em OK; confirmPopup resolve true (Confirmar)
// ou false (Cancelar / Esc / clicar fora).
export type PopupKind = 'alert' | 'confirm';

export interface PopupRequest {
  id: number;
  kind: PopupKind;
  message: string;
  confirmLabel?: string;
}

type Listener = () => void;

let nextId = 1;
const queue: PopupRequest[] = [];
const resolvers = new Map<number, (value: boolean) => void>();
const listeners = new Set<Listener>();

function emit() {
  listeners.forEach((l) => l());
}

export function subscribePopup(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Popup atual (primeiro da fila) ou null quando não há nenhum. */
export function currentPopup(): PopupRequest | null {
  return queue[0] ?? null;
}

/** Quantos popups estão na fila (incluindo o atual). */
export function popupQueueLength(): number {
  return queue.length;
}

export function alertPopup(message: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const id = nextId++;
    queue.push({ id, kind: 'alert', message });
    resolvers.set(id, () => resolve());
    emit();
  });
}

export function confirmPopup(message: string, confirmLabel = 'Confirmar'): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const id = nextId++;
    queue.push({ id, kind: 'confirm', message, confirmLabel });
    resolvers.set(id, resolve);
    emit();
  });
}

/** Fecha o popup com o id dado (true = OK/Confirmar, false = Cancelar). */
export function settlePopup(id: number, value: boolean): void {
  const i = queue.findIndex((p) => p.id === id);
  if (i === -1) return;
  queue.splice(i, 1);
  const resolve = resolvers.get(id);
  resolvers.delete(id);
  if (resolve) resolve(value);
  emit();
}
