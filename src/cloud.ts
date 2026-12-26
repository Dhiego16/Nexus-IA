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
  getFirestore,
  getDocsFromServer,
  increment,
  initializeFirestore,
  onSnapshot,
  persistentLocalCache,
  persistentMultipleTabManager,
  runTransaction,
  setDoc,
  updateDoc,
  type DocumentSnapshot,
  type Firestore,
  type QuerySnapshot,
} from 'firebase/firestore';
import type { DB } from './types';
import {
  cloudIsEmpty,
  COLLECTIONS,
  dbToDocs,
  decideMigration,
  diffDB,
  diffIsEmpty,
  diffToWrites,
  docsToDb,
  emptyCloudDocs,
  META_COUNTERS_ID,
  META_SETTINGS_ID,
  nextCounterValue,
  OUTBOX_STORAGE_KEY,
  parseOutbox,
  serializeOutbox,
  type CloudDocs,
  type Diff,
} from './cloudSync';

export type CloudStatus = 'off' | 'connecting' | 'online' | 'offline' | 'error';

export interface CloudHandle {
  /** Empurra o diff de uma mudança local (não bloqueia; retenta sozinho). */
  pushDiff(prev: DB, next: DB): void;
  /** Reserva um número de OS/venda na nuvem (transação atômica).
   * `localValue` é o contador atual do aparelho (nunca reserva abaixo dele). */
  reserveNumber(kind: 'order' | 'sale', localValue: number, localEpoch: number): Promise<number | null>;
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

export function reserveOrderNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('order', localValue, localEpoch) : Promise.resolve(null);
}

export function reserveSaleNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('sale', localValue, localEpoch) : Promise.resolve(null);
}

/** Lançado quando a nuvem já está numa geração nova (limpeza total feita
 * em outro aparelho): criar OS/venda com o contador antigo reusaria
 * número e ressuscitaria dado apagado. Quem chama avisa e aborta. */
export class DataEpochChangedError extends Error {
  constructor() {
    super('Os dados da loja foram limpos em outro aparelho. Aguarde a sincronização e tente de novo.');
    this.name = 'DataEpochChangedError';
  }
}

/** Lê a fila offline persistida (Fase 2, item 2f): localStorage corrompido
 * ou indisponível volta como fila vazia, nunca trava a abertura. */
function loadPersistedOutbox(): Diff[] {
  try {
    return parseOutbox(localStorage.getItem(OUTBOX_STORAGE_KEY));
  } catch {
    return [];
  }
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
    // Cache persistente indisponível neste aparelho (ex.: Safari do
    // iPhone, modo privado, IndexedDB bloqueado) ou Firestore já
    // inicializado numa tentativa anterior: NÃO desliga a nuvem por
    // isso. Cai para a instância padrão (cache em memória) — perde o
    // cache offline, mas a sincronização em tempo real continua, que é
    // o que faz a mudança de um aparelho aparecer no outro.
    try {
      fs = getFirestore(app);
    } catch {
      opts.onStatus('error');
      return null;
    }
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
  // Fase 2 (2f): a fila é persistida no localStorage (chave versionada
  // 'kactus-pdv-outbox-v1') para sobreviver ao reload da aba — antes ela
  // vivia só em memória e se perdia. Carrega na inicialização e salva a
  // cada push/flush. FIFO: o flush remove do início após o sucesso, então
  // um diff só some da fila depois de aplicado (não é reenviado).
  const outbox: Diff[] = loadPersistedOutbox();
  // Geração dos dados conhecida da nuvem. Quando ela avança (limpeza
  // total), diffs da fila nascidos na geração antiga são descartados:
  // enviá-los ressuscitaria registros apagados.
  let knownEpoch = opts.local.dataEpoch ?? 0;
  // Fila persistida de geração diferente da local atual nunca sobe.
  for (let i = outbox.length - 1; i >= 0; i--) {
    if ((outbox[i].dataEpoch ?? 0) !== knownEpoch) outbox.splice(i, 1);
  }
  function noteEpoch(epoch: unknown): void {
    if (typeof epoch !== 'number' || epoch <= knownEpoch) return;
    knownEpoch = epoch;
    let dropped = false;
    for (let i = outbox.length - 1; i >= 0; i--) {
      if ((outbox[i].dataEpoch ?? 0) < knownEpoch) {
        outbox.splice(i, 1);
        dropped = true;
      }
    }
    if (dropped) persistOutbox();
  }
  let flushing = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  function persistOutbox(): void {
    try {
      localStorage.setItem(OUTBOX_STORAGE_KEY, serializeOutbox(outbox));
    } catch {
      // localStorage indisponível (ex.: modo privado): a fila segue só em
      // memória nesta sessão; nada trava por causa disso.
    }
  }

  /**
   * Aplica um diff na nuvem seguindo o plano de escritas (cloudSync):
   * doc novo → setDoc inteiro; patch → updateDoc só dos campos alterados;
   * delta de estoque → updateDoc com FieldValue.increment() (atômico: dois
   * PCs baixando o mesmo produto não perdem um decremento); delete →
   * deleteDoc. Limitação documentada no README: se a aba recarregar no
   * intervalo entre o servidor aplicar um delta e a fila ser salva, o
   * delta pode ser aplicado duas vezes na volta.
   */
  async function applyDiff(d: Diff): Promise<void> {
    for (const w of diffToWrites(d)) {
      const ref = doc(fs, w.collection, w.id);
      if (w.kind === 'set') {
        await setDoc(ref, { ...w.data, updatedAt: Date.now() });
      } else if (w.kind === 'update') {
        try {
          await updateDoc(ref, { ...w.data, updatedAt: Date.now() });
        } catch (e) {
          if ((e as { code?: string })?.code !== 'not-found') throw e;
          // O doc foi apagado em outro aparelho entre a edição e o envio:
          // recria com merge dos campos do patch em vez de travar a fila
          // para sempre (o comportamento antigo, setDoc do doc inteiro,
          // também ressuscitaria o doc — aqui ao menos só voltam os
          // campos alterados).
          await setDoc(ref, { ...w.data, updatedAt: Date.now() }, { merge: true });
        }
      } else if (w.kind === 'increment') {
        try {
          await updateDoc(ref, { [w.field]: increment(w.delta), updatedAt: Date.now() });
        } catch (e) {
          if ((e as { code?: string })?.code !== 'not-found') throw e;
          // Doc do produto sumiu no servidor (excluído em outro aparelho):
          // não há base para aplicar o delta; descarta e segue — a fila
          // não pode travar por um produto que não existe mais (o
          // snapshot vai remover o produto deste aparelho também).
          console.warn(`[cloud] delta de estoque do produto ${w.id} descartado: doc não existe na nuvem.`);
        }
      } else {
        await deleteDoc(ref);
      }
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
        // Diff de outra geração (fila antiga envenenada) é descartado,
        // nunca retentado: as regras negariam e ele travaria a fila.
        if ((outbox[0].dataEpoch ?? 0) !== knownEpoch) {
          outbox.shift();
          persistOutbox();
          continue;
        }
        const d = outbox[0];
        try {
          await applyDiff(d);
          outbox.shift();
          persistOutbox();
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
    if ((d.dataEpoch ?? 0) < knownEpoch) return; // geração antiga: descarta
    noteEpoch(d.dataEpoch);
    outbox.push(d);
    persistOutbox();
    void flushOutbox();
  }

  async function reserveNumber(kind: 'order' | 'sale', localValue: number, localEpoch = 0): Promise<number | null> {
    if (stopped) return null;
    const field = kind === 'order' ? 'nextOrderNumber' : 'nextSaleNumber';
    const fallback = kind === 'order' ? 1001 : 5001;
    try {
      return await runTransaction(fs, async (tx) => {
        const ref = doc(fs, 'meta', META_COUNTERS_ID);
        const snap = await tx.get(ref);
        const cloudEpoch =
          snap.exists() && typeof snap.data().dataEpoch === 'number'
            ? (snap.data().dataEpoch as number)
            : 0;
        if (cloudEpoch !== localEpoch) throw new DataEpochChangedError();
        const cloudValue =
          snap.exists() && typeof snap.data()[field] === 'number'
            ? (snap.data()[field] as number)
            : null;
        // O contador local pode estar à frente (ex.: aparelho criou OS
        // offline antes do doc de contadores existir na nuvem): nunca
        // reservar um número abaixo do que o aparelho já usou.
        const cur = nextCounterValue(cloudValue, localValue, fallback);
        tx.set(ref, { [field]: cur + 1, dataEpoch: cloudEpoch }, { merge: true });
        return cur;
      });
    } catch (e) {
      if (e instanceof DataEpochChangedError) throw e;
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
  const listenerTimers: ReturnType<typeof setTimeout>[] = [];
  // Um listener que cai (erro de permissão/rede) NÃO se recupera sozinho
  // no Firestore: sem reinscrever, aquele aparelho para de receber
  // mudanças dos outros até recarregar a página. Aqui cada listener se
  // reinscreve com espera crescente (5s, 15s, 30s, depois 60s) e o
  // estado visível vira 'offline' enquanto isso.
  function subscribe<T>(
    start: (onNext: (snap: T) => void, onError: () => void) => () => void,
    onNext: (snap: T) => void,
  ): void {
    let attempt = 0;
    let unsub: (() => void) | null = null;
    const go = () => {
      if (stopped) return;
      unsub = start(
        (snap) => {
          attempt = 0;
          onNext(snap);
        },
        () => {
          setOnline(false);
          if (stopped) return;
          const delays = [5000, 15000, 30000, 60000];
          const wait = delays[Math.min(attempt, delays.length - 1)];
          attempt += 1;
          listenerTimers.push(setTimeout(go, wait));
        },
      );
    };
    go();
    unsubs.push(() => unsub?.());
  }
  for (const c of COLLECTIONS) {
    latest[c] = {};
    subscribe<QuerySnapshot>(
      (onNext, onError) => onSnapshot(collection(fs, c), onNext, onError),
      (snap) => {
        setOnline(!snap.metadata.fromCache);
        const map: Record<string, Record<string, unknown>> = {};
        for (const d of snap.docs) map[d.id] = d.data() as Record<string, unknown>;
        latest[c] = map;
        rebuild();
      },
    );
  }
  subscribe<DocumentSnapshot>(
    (onNext, onError) => onSnapshot(doc(fs, 'meta', META_SETTINGS_ID), onNext, onError),
    (snap) => {
      latestSettings = snap.exists()
        ? (snap.data() as Record<string, unknown>)
        : null;
      rebuild();
    },
  );
  subscribe<DocumentSnapshot>(
    (onNext, onError) => onSnapshot(doc(fs, 'meta', META_COUNTERS_ID), onNext, onError),
    (snap) => {
      latestCounters = snap.exists()
        ? (snap.data() as Record<string, unknown>)
        : null;
      noteEpoch(latestCounters?.dataEpoch);
      rebuild();
    },
  );

  // Primeira sincronização (leitura autoritativa do servidor):
  // nuvem vazia → envia o local uma vez; nuvem com dados → nuvem vence.
  // Só depois dela os listeners passam a avisar (flag `ready`).
  try {
    const serverDocs = await fetchAllFromServer(fs);
    noteEpoch(serverDocs.counters?.dataEpoch);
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
              const cloudEpoch = typeof cur.dataEpoch === 'number' ? cur.dataEpoch : 0;
              const localEpoch = typeof all.counters?.dataEpoch === 'number' ? all.counters.dataEpoch : 0;
              if (cloudEpoch === localEpoch) {
                for (const f of ['nextOrderNumber', 'nextSaleNumber'] as const) {
                  const cloudVal = typeof cur[f] === 'number' ? (cur[f] as number) : 0;
                  const localVal = all.counters?.[f] as number;
                  next[f] = Math.max(cloudVal, localVal);
                }
                next.dataEpoch = cloudEpoch;
                tx.set(ref, next, { merge: true });
              }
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
  // Diffs que ficaram na fila persistida (aba recarregada offline, item
  // 2f): tenta enviar agora que a nuvem iniciou.
  void flushOutbox();

  const handle: CloudHandle = {
    pushDiff,
    reserveNumber,
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      for (const t of listenerTimers) clearTimeout(t);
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
