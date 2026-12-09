// Tipos mínimos do Admin SDK usados pelos endpoints, para que os handlers
// recebam o admin como dependência e os testes injetem um falso em memória
// (tests/serverAuth.mjs) sem precisar de credencial real nem do SDK.
//
// O adaptador real vive em ./admin.ts e traduz estes tipos para o
// firebase-admin; o fake de teste implementa as mesmas interfaces.

export interface AdminDocSnap {
  exists: boolean;
  id: string;
  data(): Record<string, unknown> | undefined;
}

export interface AdminDocRef {
  get(): Promise<AdminDocSnap>;
  set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void>;
  update(data: Record<string, unknown>): Promise<void>;
  delete(): Promise<void>;
}

export interface AdminQueryResult {
  docs: AdminDocSnap[];
  empty: boolean;
}

export interface AdminQuery {
  limit(n: number): AdminQuery;
  get(): Promise<AdminQueryResult>;
}

export interface AdminCollection {
  get(): Promise<AdminQueryResult>;
  doc(id: string): AdminDocRef;
  where(field: string, op: string, value: unknown): AdminQuery;
}

export interface AdminFirestore {
  collection(name: string): AdminCollection;
}

export interface AdminAuth {
  createCustomToken(uid: string, claims: Record<string, unknown>): Promise<string>;
  verifyIdToken(token: string): Promise<{ uid: string; role?: string }>;
}

export interface AdminDeps {
  firestore: AdminFirestore;
  auth: AdminAuth;
}

/**
 * Sentinela para apagar um campo num update()/set(): o adaptador real a
 * traduz para FieldValue.delete(); o fake de teste apaga a chave do
 * documento em memória. Usada para apagar o PIN legado em texto puro do
 * documento do usuário depois da migração.
 */
export const DELETE_FIELD: unique symbol = Symbol('delete-field');
