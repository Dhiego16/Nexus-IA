// Lógica pura da sincronização com o Firestore — sem importar o SDK do
// Firebase, para poder ser testada no Node (tests/cloudSync.mjs).
//
// Modelo de dados (um documento por entidade, nunca o JSON inteiro num só
// documento): dois computadores editando entidades diferentes nunca se
// sobrescrevem. Edições simultâneas NA MESMA entidade resolvem por
// último-a-escrever no documento dela — documentado no README.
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
        docs.collections[c][item.id] = { ...item };
      }
    }
  }
  docs.settings = { ...db.settings };
  docs.counters = {
    nextOrderNumber: db.nextOrderNumber,
    nextSaleNumber: db.nextSaleNumber,
  };
  return docs;
}

/** Converte os documentos da nuvem de volta para o DB local, normalizando
 * (campos antigos que faltam são completados, como no loadDB). */
export function docsToDb(docs: CloudDocs): DB {
  const partial: Record<string, unknown> = {};
  for (const c of COLLECTIONS) {
    partial[c] = Object.values(docs.collections[c] || {});
  }
  if (docs.settings) partial.settings = docs.settings;
  if (docs.counters) {
    if (typeof docs.counters.nextOrderNumber === 'number') {
      partial.nextOrderNumber = docs.counters.nextOrderNumber;
    }
    if (typeof docs.counters.nextSaleNumber === 'number') {
      partial.nextSaleNumber = docs.counters.nextSaleNumber;
    }
  }
  return normalizeDB(partial);
}

export interface DocChange {
  collection: string;
  id: string;
  data: Record<string, unknown>;
}

export interface Diff {
  /** Documentos novos ou alterados (um por entidade). */
  upserts: DocChange[];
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
 */
export function diffDB(prev: DB, next: DB): Diff {
  const prevDocs = dbToDocs(prev);
  const nextDocs = dbToDocs(next);
  const upserts: DocChange[] = [];
  const deletes: { collection: string; id: string }[] = [];
  for (const c of COLLECTIONS) {
    const p = prevDocs.collections[c];
    const n = nextDocs.collections[c];
    for (const id of Object.keys(n)) {
      if (!deepEqual(p[id], n[id])) upserts.push({ collection: c, id, data: n[id] });
    }
    for (const id of Object.keys(p)) {
      if (!(id in n)) deletes.push({ collection: c, id });
    }
  }
  const settings = deepEqual(prev.settings, next.settings)
    ? null
    : { ...next.settings };
  return { upserts, deletes, settings };
}

export function diffIsEmpty(d: Diff): boolean {
  return d.upserts.length === 0 && d.deletes.length === 0 && d.settings === null;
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
  return {
    ...remote,
    nextOrderNumber: Math.max(local.nextOrderNumber, remote.nextOrderNumber),
    nextSaleNumber: Math.max(local.nextSaleNumber, remote.nextSaleNumber),
  };
}
