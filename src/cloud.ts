// Camada de nuvem do PDV — backend único: Supabase (Firestore fechado
// em 30/12/2026 e caminho removido do código nesta auditoria).
//
// As telas conhecem só esta interface. Quem executa é
// cloudSupabase.ts (tabelas normalizadas + Realtime), carregado com
// import dinâmico para o bundle inicial da tela de acesso ficar leve.
// Sem as variáveis VITE_SUPABASE_* o erro é visível e falha fechado —
// nunca cai para outro banco em silêncio.
import type { DB, OrderPhoto } from './types';
import {
  DataEpochChangedError,
  pdvBackendFromEnv,
  type CloudHandle,
  type CloudStatus,
  type PdvBackend,
} from './cloudSync';
import type { SenderHeartbeat } from './whatsappSender';

export { DataEpochChangedError };
export type { CloudHandle, CloudStatus, PdvBackend };

interface CloudModule {
  loginWithCustomToken(token: string): Promise<void>;
  getIdToken(): Promise<string | null>;
  signOutCloud(): Promise<void>;
  fetchOrderPhotos(orderId: string): Promise<OrderPhoto[] | null>;
  listarNumerosLivresOs(): Promise<number[]>;
  reserveOrderNumber(localValue: number, localEpoch?: number): Promise<number | null>;
  reserveSaleNumber(localValue: number, localEpoch?: number): Promise<number | null>;
  reserveDeviceSaleNumber(localValue: number, localEpoch?: number): Promise<number | null>;
  claimNotification(id: string, pcId: string, nomePc: string, dataEpoch: number): Promise<boolean>;
  heartbeatWhatsappSender(
    hb: { pcId: string; nomePc: string; numero: string | null },
    dataEpoch: number,
  ): Promise<void>;
  registrarBloqueioWhatsapp(
    bloqueado: { pcId: string; nomePc: string },
    dataEpoch: number,
  ): Promise<void>;
  lerHeartbeatWhatsapp(): Promise<SenderHeartbeat | null>;
  initCloud(opts: {
    local: DB;
    onRemote: (db: DB) => void;
    onStatus: (s: CloudStatus, detail?: string) => void;
  }): Promise<CloudHandle | null>;
}

function env(): Record<string, string | undefined> {
  return (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
}

/** Backend deste build ('supabase', ou null se mal configurado). */
export function pdvBackend(): PdvBackend | null {
  const r = pdvBackendFromEnv(env());
  return 'backend' in r ? r.backend : null;
}

let modulePromise: Promise<CloudModule> | null = null;
function loadModule(): Promise<CloudModule> {
  if (!modulePromise) {
    const r = pdvBackendFromEnv(env());
    if (!('backend' in r)) {
      modulePromise = Promise.reject(new Error(r.error));
    } else {
      modulePromise = import('./cloudSupabase') as Promise<CloudModule>;
    }
  }
  return modulePromise;
}

/** Entra com o JWT devolvido por POST /api/login (ou /api/refresh). */
export async function loginWithCustomToken(token: string): Promise<void> {
  const m = await loadModule();
  return m.loginWithCustomToken(token);
}

/** Token da sessão para /api/change-pin e /api/reset-data. */
export async function getIdToken(): Promise<string | null> {
  try {
    const m = await loadModule();
    return m.getIdToken();
  } catch {
    return null;
  }
}
export const getAccessToken = getIdToken;

export async function signOutCloud(): Promise<void> {
  try {
    const m = await loadModule();
    return m.signOutCloud();
  } catch {
    // Mal configurado: não há sessão para encerrar.
  }
}

/** Fotos da OS sob demanda (order_photos no Supabase). */
export async function fetchOrderPhotos(orderId: string): Promise<OrderPhoto[] | null> {
  try {
    const m = await loadModule();
    return m.fetchOrderPhotos(orderId);
  } catch {
    return null;
  }
}

/** Números livres de OS manual excluída: importação do SHOficina vence. */
export async function listarNumerosLivresOs(): Promise<number[]> {
  try {
    const m = await loadModule();
    return m.listarNumerosLivresOs();
  } catch {
    return [];
  }
}

export async function reserveOrderNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  const m = await loadModule();
  return m.reserveOrderNumber(localValue, localEpoch);
}

export async function reserveSaleNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  const m = await loadModule();
  return m.reserveSaleNumber(localValue, localEpoch);
}

export async function reserveDeviceSaleNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  const m = await loadModule();
  return m.reserveDeviceSaleNumber(localValue, localEpoch);
}

export async function claimNotification(
  id: string,
  pcId: string,
  nomePc: string,
  dataEpoch: number,
): Promise<boolean> {
  try {
    const m = await loadModule();
    return m.claimNotification(id, pcId, nomePc, dataEpoch);
  } catch {
    return false; // fail closed: sem nuvem certa, não envia duplicado
  }
}

export async function heartbeatWhatsappSender(
  hb: { pcId: string; nomePc: string; numero: string | null },
  dataEpoch: number,
): Promise<void> {
  try {
    const m = await loadModule();
    return m.heartbeatWhatsappSender(hb, dataEpoch);
  } catch { /* informativo */ }
}

export async function registrarBloqueioWhatsapp(
  bloqueado: { pcId: string; nomePc: string },
  dataEpoch: number,
): Promise<void> {
  try {
    const m = await loadModule();
    return m.registrarBloqueioWhatsapp(bloqueado, dataEpoch);
  } catch { /* informativo */ }
}

export async function lerHeartbeatWhatsapp(): Promise<SenderHeartbeat | null> {
  try {
    const m = await loadModule();
    return m.lerHeartbeatWhatsapp();
  } catch {
    return null;
  }
}

export async function initCloud(opts: {
  local: DB;
  onRemote: (db: DB) => void;
  onStatus: (s: CloudStatus, detail?: string) => void;
}): Promise<CloudHandle | null> {
  let m: CloudModule;
  try {
    m = await loadModule();
  } catch (e) {
    opts.onStatus('error', e instanceof Error ? e.message : 'Banco de dados não configurado.');
    return null;
  }
  return m.initCloud(opts);
}
