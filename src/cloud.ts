// Sincronização com o Firestore (projeto kactus-pdv, Firebase separado só
// para o PDV). O localStorage continua como cache imediato; a nuvem é a
// fonte da verdade entre os computadores da loja.
//
// - Auth por custom token (Fase 1 de segurança): o login é feito no
//   servidor (POST /api/login), que verifica o PIN contra o hash scrypt
//   e devolve um custom token com claim { role }. O cliente entra com
//   signInWithCustomToken e o Firestore só aceita esse usuário (ver
//   firestore.rules). NÃO existe mais signInAnonymously: qualquer pessoa
//   com a URL entrava anônima e lia/apagava tudo.
// - initCloud SÓ é chamado depois do login, com o usuário já autenticado
//   (a sessão do Firebase Auth persiste); sem usuário autenticado, a
//   nuvem fica desligada (status 'error').
// - Cache offline persistente do Firestore (IndexedDB): funciona sem
//   internet e envia quando voltar.
// - Cada update() do App empurra só o diff por entidade (cloudSync.ts).
//   Falhas de envio ficam numa fila e são tentadas de novo.
// - Os números de OS/venda são reservados por transação (reserveNumber),
//   para dois computadores nunca criarem duas OS com o mesmo número.
//   Sem nuvem (offline ou sem config), usa o contador local como antes.
//
// A config vem das variáveis VITE_FIREBASE_* (Vercel). Sem elas, a nuvem
// fica desligada e o app funciona só com localStorage, como antes.
import { initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, signInWithCustomToken, signOut } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  getDocsFromServer,
  initializeFirestore,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  runTransaction,
  setDoc,
  type Firestore,
} from 'firebase/firestore';
import type { DB } from './types';
import {
  cloudIsEmpty,
  COLLECTIONS,
  dbToDocs,
  decideMigration,
  diffDB,
  diffIsEmpty,
  docsToDb,
  emptyCloudDocs,
  META_COUNTERS_ID,
  META_SETTINGS_ID,
  nextCounterValue,
  type CloudDocs,
  type Diff,
} from './cloudSync';

export type CloudStatus = 'off' | 'connecting' | 'online' | 'offline' | 'error';

export interface CloudHandle {
  /** Empurra o diff de uma mudança local (não bloqueia; retenta sozinho). */
  pushDiff(prev: DB, next: DB): void;
  /** Reserva um número de OS/venda na nuvem (transação atômica).
   * `localValue` é o contador atual do aparelho (nunca reserva abaixo dele). */
  reserveNumber(kind: 'order' | 'sale', localValue: number): Promise<number | null>;
  stop(): void;
}

export interface FirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
}

function getFirebaseConfig(): FirebaseConfig | null {
  const env = import.meta.env;
  const apiKey = env.VITE_FIREBASE_API_KEY as string | undefined;
  const authDomain = env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined;
  const projectId = env.VITE_FIREBASE_PROJECT_ID as string | undefined;
  const storageBucket = env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined;
  const messagingSenderId = env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined;
  const appId = env.VITE_FIREBASE_APP_ID as string | undefined;
  if (!apiKey || !authDomain || !projectId || !storageBucket || !messagingSenderId || !appId) {
    return null;
  }
  return { apiKey, authDomain, projectId, storageBucket, messagingSenderId, appId };
}

/** Instância única do app Firebase (o login e o initCloud usam a mesma,
 * para a sessão do custom token valer nos dois). */
let firebaseApp: FirebaseApp | null = null;

export function ensureFirebaseApp(): FirebaseApp | null {
  if (firebaseApp) return firebaseApp;
  const config = getFirebaseConfig();
  if (!config) return null;
  firebaseApp = initializeApp(config);
  return firebaseApp;
}

/** Entra com o custom token devolvido por POST /api/login. */
export async function loginWithCustomToken(token: string): Promise<void> {
  const app = ensureFirebaseApp();
  if (!app) throw new Error('Firebase não configurado (faltam as variáveis VITE_FIREBASE_*).');
  await signInWithCustomToken(getAuth(app), token);
}

/** idToken do usuário logado (para chamar /api/change-pin como admin). */
export async function getIdToken(): Promise<string | null> {
  const app = firebaseApp;
  if (!app) return null;
  const current = getAuth(app).currentUser;
  if (!current) return null;
  return current.getIdToken();
}

/** Encerra a sessão do Firebase Auth (chamado no logout do App). */
export async function signOutCloud(): Promise<void> {
  if (!firebaseApp) return;
  await signOut(getAuth(firebaseApp));
}

/** Handle ativo (para os componentes reservarem números sem prop drilling). */
let activeHandle: CloudHandle | null = null;

export function reserveOrderNumber(localValue: number): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('order', localValue) : Promise.resolve(null);
}

export function reserveSaleNumber(localValue: number): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('sale', localValue) : Promise.resolve(null);
}

async function fetchAllFromServer(fs: Firestore): Promise<CloudDocs> {
  const docs = emptyCloudDocs();
  const snaps = await Promise.all(
    COLLECTIONS.map((c) => getDocsFromServer(collection(fs, c))),
  );
  COLLECTIONS.forEach((c, i) => {
    for (const d of snaps[i].docs) {
      docs.collections[c][d.id] = d.data() as Record<string, unknown>;
    }
  });
  const settingsSnap = await getDocFromServer(doc(fs, 'meta', META_SETTINGS_ID));
  if (settingsSnap.exists()) docs.settings = settingsSnap.data() as Record<string, unknown>;
  const countersSnap = await getDocFromServer(doc(fs, 'meta', META_COUNTERS_ID));
  if (countersSnap.exists()) docs.counters = countersSnap.data() as Record<string, unknown>;
  return docs;
}

export async function initCloud(opts: {
  local: DB;
  onRemote: (db: DB) => void;
  onStatus: (s: CloudStatus) => void;
}): Promise<CloudHandle | null> {
  const config = getFirebaseConfig();
  if (!config) {
    opts.onStatus('off');
    return null;
  }
  // O usuário JÁ tem que estar autenticado (custom token do /api/login):
  // sem login, a nuvem não inicia — a tela pública (StatusLookup) nem
  // chega a chamar initCloud, e o login nunca carrega dados da nuvem.
  const app = ensureFirebaseApp();
  if (!app || !getAuth(app).currentUser) {
    opts.onStatus('error');
    return null;
  }
  let fs: Firestore;
  try {
    fs = initializeFirestore(app, {
      localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch {
    opts.onStatus('error');
    return null;
  }
  opts.onStatus('connecting');

  let stopped = false;
  let online = false;
  const setOnline = (value: boolean) => {
    if (stopped) return;
    if (value !== online) {
      online = value;
      opts.onStatus(value ? 'online' : 'offline');
    }
  };

  // Fila de diffs que falharam (ex.: sem internet): tenta de novo sozinha.
  const outbox: Diff[] = [];
  let flushing = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  async function applyDiff(d: Diff): Promise<void> {
    for (const u of d.upserts) {
      await setDoc(doc(fs, u.collection, u.id), {
        ...u.data,
        updatedAt: Date.now(),
      });
    }
    for (const del of d.deletes) {
      await deleteDoc(doc(fs, del.collection, del.id));
    }
    if (d.settings !== null) {
      await setDoc(doc(fs, 'meta', META_SETTINGS_ID), { ...d.settings });
    }
  }

  async function flushOutbox(): Promise<void> {
    if (flushing || stopped) return;
    flushing = true;
    try {
      while (outbox.length > 0 && !stopped) {
        const d = outbox[0];
        try {
          await applyDiff(d);
          outbox.shift();
        } catch {
          break;
        }
      }
    } finally {
      flushing = false;
    }
    if (outbox.length > 0 && !stopped) {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void flushOutbox(), 10000);
    }
  }

  function pushDiff(prev: DB, next: DB): void {
    const d = diffDB(prev, next);
    if (diffIsEmpty(d)) return;
    outbox.push(d);
    void flushOutbox();
  }

  async function reserveNumber(kind: 'order' | 'sale', localValue: number): Promise<number | null> {
    if (stopped) return null;
    const field = kind === 'order' ? 'nextOrderNumber' : 'nextSaleNumber';
    const fallback = kind === 'order' ? 1001 : 5001;
    try {
      return await runTransaction(fs, async (tx) => {
        const ref = doc(fs, 'meta', META_COUNTERS_ID);
        const snap = await tx.get(ref);
        const cloudValue =
          snap.exists() && typeof snap.data()[field] === 'number'
            ? (snap.data()[field] as number)
            : null;
        // O contador local pode estar à frente (ex.: aparelho criou OS
        // offline antes do doc de contadores existir na nuvem): nunca
        // reservar um número abaixo do que o aparelho já usou.
        const cur = nextCounterValue(cloudValue, localValue, fallback);
        tx.set(ref, { [field]: cur + 1 }, { merge: true });
        return cur;
      });
    } catch {
      // Offline (transação precisa de rede) ou nuvem indisponível:
      // quem chama usa o contador local como antes.
      return null;
    }
  }

  // Listeners em tempo real (um por coleção + meta). Cada snapshot remonta
  // o DB remoto e avisa o App, que aplica com applyRemoteDB.
  // ATENÇÃO: os listeners só passam a avisar DEPOIS da primeira
  // sincronização (flag `ready`): antes disso o cache local pode estar
  // vazio e um snapshot vazio apagaria os dados locais antes da migração.
  let ready = false;
  const latest: Record<string, Record<string, Record<string, unknown>>> = {};
  let latestSettings: Record<string, unknown> | null = null;
  let latestCounters: Record<string, unknown> | null = null;
  const rebuild = () => {
    if (!ready || stopped) return;
    const docs: CloudDocs = {
      collections: {},
      settings: latestSettings,
      counters: latestCounters,
    };
    for (const c of COLLECTIONS) docs.collections[c] = latest[c] || {};
    opts.onRemote(docsToDb(docs));
  };
  const unsubs: (() => void)[] = [];
  for (const c of COLLECTIONS) {
    latest[c] = {};
    unsubs.push(
      onSnapshot(
        collection(fs, c),
        (snap) => {
          setOnline(!snap.metadata.fromCache);
          const map: Record<string, Record<string, unknown>> = {};
          for (const d of snap.docs) map[d.id] = d.data() as Record<string, unknown>;
          latest[c] = map;
          rebuild();
        },
        () => setOnline(false),
      ),
    );
  }
  unsubs.push(
    onSnapshot(
      doc(fs, 'meta', META_SETTINGS_ID),
      (snap) => {
        latestSettings = snap.exists()
          ? (snap.data() as Record<string, unknown>)
          : null;
        rebuild();
      },
      () => {},
    ),
  );
  unsubs.push(
    onSnapshot(
      doc(fs, 'meta', META_COUNTERS_ID),
      (snap) => {
        latestCounters = snap.exists()
          ? (snap.data() as Record<string, unknown>)
          : null;
        rebuild();
      },
      () => {},
    ),
  );

  // Primeira sincronização (leitura autoritativa do servidor):
  // nuvem vazia → envia o local uma vez; nuvem com dados → nuvem vence.
  // Só depois dela os listeners passam a avisar (flag `ready`).
  try {
    const serverDocs = await fetchAllFromServer(fs);
    if (!stopped) {
      if (decideMigration(cloudIsEmpty(serverDocs)) === 'upload') {
        const all = dbToDocs(opts.local);
        for (const c of COLLECTIONS) {
          for (const [id, data] of Object.entries(all.collections[c])) {
            try {
              await setDoc(doc(fs, c, id), { ...data, updatedAt: Date.now() });
            } catch {
              // Falha de um documento não trava os outros; o diff da
              // próxima mudança local tenta de novo.
            }
          }
        }
        if (all.settings) {
          try {
            await setDoc(doc(fs, 'meta', META_SETTINGS_ID), { ...all.settings });
          } catch {
            // idem
          }
        }
        if (all.counters) {
          try {
            await runTransaction(fs, async (tx) => {
              const ref = doc(fs, 'meta', META_COUNTERS_ID);
              const snap = await tx.get(ref);
              const cur = snap.exists() ? (snap.data() as Record<string, unknown>) : {};
              const next: Record<string, number> = {};
              for (const f of ['nextOrderNumber', 'nextSaleNumber'] as const) {
                const cloudVal = typeof cur[f] === 'number' ? (cur[f] as number) : 0;
                const localVal = all.counters?.[f] as number;
                next[f] = Math.max(cloudVal, localVal);
              }
              tx.set(ref, next, { merge: true });
            });
          } catch {
            // Sem rede na migração: a reserva de número cria o doc depois.
          }
        }
      } else {
        opts.onRemote(docsToDb(serverDocs));
      }
      setOnline(true);
    }
  } catch {
    // Sem rede na primeira leitura: os listeners (cache local) assumem;
    // quando a rede voltar, o servidor sincroniza sozinho.
    setOnline(false);
  } finally {
    ready = true;
    rebuild();
  }

  const handle: CloudHandle = {
    pushDiff,
    reserveNumber,
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      for (const u of unsubs) u();
      if (activeHandle === handle) activeHandle = null;
    },
  };
  activeHandle = handle;

  const onNetChange = () => {
    if (navigator.onLine) void flushOutbox();
    else setOnline(false);
  };
  window.addEventListener('online', onNetChange);
  window.addEventListener('offline', onNetChange);
  const origStop = handle.stop;
  handle.stop = () => {
    window.removeEventListener('online', onNetChange);
    window.removeEventListener('offline', onNetChange);
    origStop();
  };

  return handle;
}
