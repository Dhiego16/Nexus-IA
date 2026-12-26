// Lógica pura da sincronização com o Firestore — sem importar o SDK do
// Firebase, para poder ser testada no Node (tests/cloudSync.mjs).
//
// Modelo de dados (um documento por entidade, nunca o JSON inteiro num só
// documento): dois computadores editando entidades diferentes nunca se
// sobrescrevem. Edições simultâneas NA MESMA entidade resolvem por
// último-a-escrever POR CAMPO (o diff manda só os campos alterados —
// `patches`), exceto o estoque, que vai como incremento atômico
// (`stockDeltas`). Editar o MESMO campo em dois PCs ao mesmo tempo
// continua last-write-wins — documentado no README.
import type { DB } from './types';
import { defaultSettings, normalizeDB, seedDB } from './store';

/** Coleções de entidades (um documento por entidade, id = id da entidade). */
export const COLLECTIONS = [
  'users',
  'customers',
  'products',
  'orders',
  'sales',
  'expenses',
  'cashSessions',
  'notifications',
] as const;

export type CollectionName = (typeof COLLECTIONS)[number];


export const META_SETTINGS_ID = 'settings';
export const META_COUNTERS_ID = 'counters';

/** Documentos da nuvem, já sem os campos internos do Firestore. */
export interface CloudDocs {
  collections: Record<string, Record<string, Record<string, unknown>>>;
  settings: Record<string, unknown> | null;
  counters: Record<string, unknown> | null;
}

export function emptyCloudDocs(): CloudDocs {
  const collections: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const c of COLLECTIONS) collections[c] = {};
  return { collections, settings: null, counters: null };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Converte o DB local no formato de documentos da nuvem. */
export function dbToDocs(db: DB): CloudDocs {
  const docs = emptyCloudDocs();
  for (const c of COLLECTIONS) {
    const arr = (db as unknown as Record<string, { id: string }[]>)[c] || [];
    for (const item of arr) {
      // O PIN NUNCA sobe para a nuvem: mesmo que um backup antigo ainda
      // traga o campo, ele é retirado aqui antes do upload.
      if (c === 'users') {
        const { pin: _pin, ...rest } = item as { pin?: string } & Record<string, unknown>;
        docs.collections[c][item.id] = { ...rest };
      } else {
        // Geração dos dados: escrita de aparelho com geração antiga é
        // recusada pelas regras após a limpeza total (ver firestore.rules).
        docs.collections[c][item.id] = { ...item, dataEpoch: db.dataEpoch ?? 0 };
      }
    }
  }
  docs.settings = { ...db.settings };
  docs.counters = {
    nextOrderNumber: db.nextOrderNumber,
    nextSaleNumber: db.nextSaleNumber,
    dataEpoch: db.dataEpoch ?? 0,
  };
  return docs;
}

/** Converte os documentos da nuvem de volta para o DB local, normalizando
 * (campos antigos que faltam são completados, como no loadDB). */
export function docsToDb(docs: CloudDocs): DB {
  const partial: Record<string, unknown> = {};
  for (const c of COLLECTIONS) {
    partial[c] = Object.values(docs.collections[c] || {}).map((doc) => {
      const { dataEpoch: _epoch, ...rest } = doc as Record<string, unknown>;
      return rest;
    });
  }
  if (docs.settings) partial.settings = docs.settings;
  if (docs.counters) {
    if (typeof docs.counters.nextOrderNumber === 'number') {
      partial.nextOrderNumber = docs.counters.nextOrderNumber;
    }
    if (typeof docs.counters.nextSaleNumber === 'number') {
      partial.nextSaleNumber = docs.counters.nextSaleNumber;
    }
    if (typeof docs.counters.dataEpoch === 'number') {
      partial.dataEpoch = docs.counters.dataEpoch;
    }
  }
  return normalizeDB(partial);
}

export interface DocChange {
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

/** Baixa de estoque como delta (Fase 2, item 2e): aplicado na nuvem com
 * FieldValue.increment(), para dois PCs baixando o mesmo produto ao mesmo
 * tempo não perderem um decremento. */
export interface StockDelta {
  id: string;
  /** next.stock − prev.stock (negativo na baixa, positivo na devolução). */
  delta: number;
}

export interface Diff {
  /** Geração dos dados em que a mudança nasceu. Diff de geração antiga
   * (fila offline de antes da limpeza total) é descartado, nunca enviado. */
  dataEpoch: number;
  /** Documentos novos (vão inteiros, com setDoc). */
  upserts: DocChange[];
  /** Documentos que já existiam: só os campos que mudaram (updateDoc).
   * Antes todo doc alterado ia inteiro com setDoc, então duas edições
   * simultâneas em campos diferentes da mesma entidade se sobrescreviam. */
  patches: DocChange[];
  /** Estoque: só o delta (incremento atômico, não o doc inteiro). */
  stockDeltas: StockDelta[];
  /** Documentos removidos no local e que devem ser apagados na nuvem. */
  deletes: { collection: string; id: string }[];
  /** Configurações da loja alteradas (null = sem mudança). */
  settings: Record<string, unknown> | null;
}

/**
 * Diferença entre o DB anterior e o novo, por entidade.
 * Os contadores (nextOrderNumber/nextSaleNumber) NÃO entram no diff: eles
 * são gerenciados só pela transação de reserva (cloud.ts), para dois
 * computadores nunca criarem duas OS com o mesmo número.
 *
 * Desenho Fase 2 (2e) — o diff distingue três casos para um doc que já
 * existia:
 * - só o estoque do produto mudou → `stockDeltas` (incremento atômico);
 * - outros campos mudaram → `patches` (só os campos alterados);
 * - doc novo → `upserts` (documento inteiro, como antes).
 */
export function diffDB(prev: DB, next: DB): Diff {
  const prevDocs = dbToDocs(prev);
  const nextDocs = dbToDocs(next);
  const upserts: DocChange[] = [];
  const patches: DocChange[] = [];
  const stockDeltas: StockDelta[] = [];
  const deletes: { collection: string; id: string }[] = [];
  for (const c of COLLECTIONS) {
    const p = prevDocs.collections[c];
    const n = nextDocs.collections[c];
    for (const id of Object.keys(n)) {
      if (!(id in p)) {
        upserts.push({ collection: c, id, data: n[id] });
        continue;
      }
      if (deepEqual(p[id], n[id])) continue;
      if (c === 'products') {
        const delta = stockOnlyDelta(p[id], n[id]);
        if (delta !== null) {
          stockDeltas.push({ id, delta });
          continue;
        }
      }
      patches.push({ collection: c, id, data: changedFields(p[id], n[id]) });
    }
    for (const id of Object.keys(p)) {
      if (!(id in n)) deletes.push({ collection: c, id });
    }
  }
  const settings = deepEqual(prev.settings, next.settings)
    ? null
    : { ...next.settings };
  return { dataEpoch: next.dataEpoch ?? 0, upserts, patches, stockDeltas, deletes, settings };
}

/** Campos que mudaram entre duas versões do mesmo documento. */
export function changedFields(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(next)) {
    if (!deepEqual(prev[k], next[k])) out[k] = next[k];
  }
  return out;
}

/**
 * Delta de estoque quando SÓ o estoque mudou: retorna
 * next.stock − prev.stock; null quando outro campo também mudou (aí a
 * mudança vai como patch, com o estoque junto — last-write-wins nesse
 * caso, documentado no README).
 */
export function stockOnlyDelta(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): number | null {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (k === 'stock') continue;
    if (!deepEqual(prev[k], next[k])) return null;
  }
  if (typeof prev.stock !== 'number' || typeof next.stock !== 'number') {
    return null;
  }
  return next.stock - prev.stock;
}

/** Plano de escritas do Firestore para um diff (lógica pura, testável):
 * - upsert (doc novo) → set do documento inteiro;
 * - patch (doc existente) → update só dos campos alterados;
 * - stockDelta → update com FieldValue.increment(delta) no estoque;
 * - delete → delete do documento.
 * O `settings` do diff continua sendo tratado à parte (cloud.ts). */
export type DiffWrite =
  | { kind: 'set'; collection: string; id: string; data: Record<string, unknown> }
  | { kind: 'update'; collection: string; id: string; data: Record<string, unknown> }
  | { kind: 'increment'; collection: string; id: string; field: 'stock'; delta: number }
  | { kind: 'delete'; collection: string; id: string };

export function diffToWrites(d: Diff): DiffWrite[] {
  const writes: DiffWrite[] = [];
  for (const u of d.upserts) {
    writes.push({ kind: 'set', collection: u.collection, id: u.id, data: u.data });
  }
  for (const p of d.patches) {
    writes.push({ kind: 'update', collection: p.collection, id: p.id, data: p.data });
  }
  for (const s of d.stockDeltas) {
    writes.push({ kind: 'increment', collection: 'products', id: s.id, field: 'stock', delta: s.delta });
  }
  for (const del of d.deletes) {
    writes.push({ kind: 'delete', collection: del.collection, id: del.id });
  }
  return writes;
}

/** Chave versionada da fila offline persistida (Fase 2, item 2f). */
export const OUTBOX_STORAGE_KEY = 'kactus-pdv-outbox-v1';

/** Serializa a fila para o localStorage (JSON com versão). */
export function serializeOutbox(outbox: Diff[]): string {
  return JSON.stringify({ v: 1, diffs: outbox });
}

/**
 * Lê a fila persistida: qualquer conteúdo inválido (JSON quebrado, versão
 * diferente, forma errada) volta como fila vazia — nunca trava a abertura
 * do app por causa de um localStorage corrompido. Diffs sem os campos
 * novos (patches/stockDeltas) ganham os padrões vazios.
 */
export function parseOutbox(raw: string | null): Diff[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; diffs?: unknown };
    if (parsed.v !== 1 || !Array.isArray(parsed.diffs)) return [];
    return parsed.diffs
      .filter(
        (d): d is Diff =>
          !!d &&
          typeof d === 'object' &&
          Array.isArray((d as Diff).upserts) &&
          Array.isArray((d as Diff).deletes),
      )
      .map((d) => ({
        dataEpoch:
          typeof (d as Diff).dataEpoch === 'number' ? (d as Diff).dataEpoch : 0,
        upserts: d.upserts,
        patches: Array.isArray(d.patches) ? d.patches : [],
        stockDeltas: Array.isArray(d.stockDeltas) ? d.stockDeltas : [],
        deletes: d.deletes,
        settings: d.settings ?? null,
      }));
  } catch {
    return [];
  }
}

export function diffIsEmpty(d: Diff): boolean {
  return (
    d.upserts.length === 0 &&
    d.patches.length === 0 &&
    d.stockDeltas.length === 0 &&
    d.deletes.length === 0 &&
    d.settings === null
  );
}

/** Verdadeiro quando o DB tem dados além do seed (OS, vendas, clientes...),
 * ou contadores/settings diferentes do padrão. */
export function localHasData(db: DB): boolean {
  const seed = seedDB();
  for (const c of COLLECTIONS) {
    const arr = (db as unknown as Record<string, unknown[]>)[c] || [];
    if (arr.length !== (seed as unknown as Record<string, unknown[]>)[c].length) return true;
    if (arr.length > 0) {
      const seedArr = (seed as unknown as Record<string, { id: string }[]>)[c];
      if (!deepEqual(arr, seedArr)) return true;
    }
  }
  if (
    db.nextOrderNumber !== seed.nextOrderNumber ||
    db.nextSaleNumber !== seed.nextSaleNumber
  ) {
    return true;
  }
  return !deepEqual(db.settings, defaultSettings());
}

/** A nuvem está vazia quando não há nenhum documento em nenhuma coleção
 * nem nos documentos de meta. */
export function cloudIsEmpty(docs: CloudDocs): boolean {
  if (docs.settings !== null || docs.counters !== null) return false;
  for (const c of COLLECTIONS) {
    if (Object.keys(docs.collections[c] || {}).length > 0) return false;
  }
  return true;
}

/**
 * Decisão da primeira sincronização:
 * - nuvem vazia → 'upload' (envia o local uma vez; vale também para o
 *   seed, que inicializa a nuvem para os outros aparelhos);
 * - nuvem com dados → 'download' (a nuvem prevalece, o local vira cache).
 */
export function decideMigration(cloudEmpty: boolean): 'upload' | 'download' {
  return cloudEmpty ? 'upload' : 'download';
}

/**
 * Próximo número a reservar (OS ou venda): o maior entre o valor da nuvem,
 * o contador local do aparelho e o inicial. O local nunca fica abaixo do
 * que o aparelho já usou — sem isso, um aparelho que criou OS offline
 * poderia reservar um número que ele mesmo já usou.
 */
export function nextCounterValue(
  cloudValue: number | null,
  localValue: number,
  fallback: number,
): number {
  return Math.max(cloudValue ?? fallback, localValue, fallback);
}

/**
 * Aplica o DB remoto sobre o local. A nuvem é a fonte da verdade para as
 * entidades e as configurações; os contadores ficam com o MAIOR valor entre
 * local e nuvem, para um aparelho que criou OS offline não voltar o
 * contador para trás quando a nuvem sincronizar.
 */
export function applyRemoteDB(local: DB, remote: DB): DB {
  const localEpoch = local.dataEpoch ?? 0;
  const remoteEpoch = remote.dataEpoch ?? 0;
  // Limpeza total em outro aparelho: a geração nova manda inteira —
  // entidades vazias e contadores zerados, sem o máximo ressuscitar
  // 1009/5006. Snapshot de geração antiga (cache atrasado) é ignorado.
  if (remoteEpoch > localEpoch) return { ...remote };
  if (remoteEpoch < localEpoch) return local;
  return {
    ...remote,
    nextOrderNumber: Math.max(local.nextOrderNumber, remote.nextOrderNumber),
    nextSaleNumber: Math.max(local.nextSaleNumber, remote.nextSaleNumber),
  };
}

/** DB local após a limpeza total: apaga os dados da loja e zera a
 * numeração, preservando equipe e configurações. */
export function clearedDB(db: DB, dataEpoch: number): DB {
  return {
    ...db,
    customers: [],
    products: [],
    orders: [],
    sales: [],
    expenses: [],
    cashSessions: [],
    notifications: [],
    nextOrderNumber: 1001,
    nextSaleNumber: 5001,
    dataEpoch,
  };
}
