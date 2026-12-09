// Admin SDK do Firebase, inicializado a partir da variável de ambiente
// FIREBASE_SERVICE_ACCOUNT (o JSON da conta de serviço como string).
//
// COMO GERAR A CHAVE (falta fazer — ver o relatório da Fase 1):
//   Console do Firebase → projeto kactus-pdv → Configurações do projeto
//   → Contas de serviço → Gerar nova chave privada → baixa um JSON.
//   No Vercel: projeto kactus-pdv → Settings → Environment Variables →
//   criar FIREBASE_SERVICE_ACCOUNT com o conteúdo INTEIRO do JSON.
// Sem a variável, getAdmin() devolve null e os endpoints respondem 503 —
// o login NÃO cai para verificação local (fail closed).
import { cert, getApp, getApps, initializeApp, type App } from 'firebase-admin/app';
import {
  FieldValue,
  getFirestore,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Query,
  type QueryDocumentSnapshot,
  type WhereFilterOp,
} from 'firebase-admin/firestore';
import { getAuth, type Auth } from 'firebase-admin/auth';
import {
  DELETE_FIELD,
  type AdminAuth,
  type AdminCollection,
  type AdminDeps,
  type AdminDocRef,
  type AdminDocSnap,
  type AdminFirestore,
  type AdminQuery,
  type AdminQueryResult,
} from './types.js';

export type { AdminDeps } from './types.js';

let attempted = false;
let cached: AdminDeps | null = null;

function translate(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    out[k] = v === (DELETE_FIELD as unknown) ? FieldValue.delete() : v;
  }
  return out;
}

function toDeps(app: App): AdminDeps {
  const fs: Firestore = getFirestore(app);
  const auth: Auth = getAuth(app);

  const wrapSnap = (
    snap: DocumentSnapshot | QueryDocumentSnapshot,
  ): AdminDocSnap => ({
    exists: snap.exists,
    id: snap.id,
    data: () => snap.data() as Record<string, unknown> | undefined,
  });

  const wrapRef = (ref: DocumentReference): AdminDocRef => ({
    get: async () => wrapSnap(await ref.get()),
    set: (data, opts) => ref.set(translate(data), opts ?? {}) as unknown as Promise<void>,
    update: (data) => ref.update(translate(data)) as unknown as Promise<void>,
    delete: () => ref.delete() as unknown as Promise<void>,
  });

  const wrapQuery = (q: Query): AdminQuery => ({
    limit: (n: number) => wrapQuery(q.limit(n)),
    get: async (): Promise<AdminQueryResult> => {
      const snap = await q.get();
      return { docs: snap.docs.map(wrapSnap), empty: snap.empty };
    },
  });

  const firestore: AdminFirestore = {
    collection: (name: string): AdminCollection => {
      const col = fs.collection(name);
      return {
        get: async () => {
          const snap = await col.get();
          return { docs: snap.docs.map(wrapSnap), empty: snap.empty };
        },
        doc: (id: string) => wrapRef(col.doc(id)),
        where: (field: string, op: string, value: unknown) =>
          wrapQuery(col.where(field, op as WhereFilterOp, value)),
      };
    },
  };

  const authDeps: AdminAuth = {
    createCustomToken: (uid, claims) => auth.createCustomToken(uid, claims),
    verifyIdToken: async (token) => {
      const decoded = await auth.verifyIdToken(token);
      return { uid: decoded.uid, role: (decoded as { role?: string }).role };
    },
  };

  return { firestore, auth: authDeps };
}

/** Devolve o admin inicializado, ou null quando a variável não existe
 * (ou o JSON é inválido) — nesse caso os endpoints respondem 503. */
export function getAdmin(): AdminDeps | null {
  if (attempted) return cached;
  attempted = true;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;
  let cred: Record<string, unknown>;
  try {
    cred = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  try {
    if (!getApps().length) {
      initializeApp({
        credential: cert(cred as Parameters<typeof cert>[0]),
      });
    }
    cached = toDeps(getApp());
  } catch {
    cached = null;
  }
  return cached;
}
