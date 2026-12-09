// POST /api/login — { username, pin } → { token, user: { id, name, role } }
//
// - Busca o usuário pelo nome (case-insensitive) via Admin SDK.
// - Verifica o PIN contra o hash scrypt em `credentials/{userId}`.
// - Migração (primeiro login via servidor): se não há credencial e o doc
//   do usuário ainda tem o PIN legado em texto puro, confere contra ele;
//   se bater, cria o hash e APAGA o campo `pin` do usuário.
// - Bootstrap de primeira implantação: usuário seedado (u-admin, u-caixa
//   ou u-tecnico) sem credencial e sem PIN legado entra com '1234' e o
//   hash é criado na hora.
// - Bloqueio: após 5 tentativas erradas, o usuário fica bloqueado por
//   15 minutos (failedAttempts/lockedUntil no doc de credencial).
// - Erros sempre genéricos ("Usuário ou senha incorretos."), exceto 503
//   quando a variável FIREBASE_SERVICE_ACCOUNT não existe — e NUNCA há
//   fallback para verificação local de PIN (fail closed).
// - Devolve um custom token com claim { role }; o uid é o id do usuário.
import { getAdmin, type AdminDeps } from './_lib/admin.js';
import { DELETE_FIELD } from './_lib/types.js';
import { hashPin, verifyPin } from './_lib/crypto.js';
import { readJsonBody, send, type ApiRequest, type ApiResponse } from './_lib/http.js';

export const GENERIC_LOGIN_ERROR = 'Usuário ou senha incorretos.';
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;
export const SEED_USER_IDS = ['u-admin', 'u-caixa', 'u-tecnico'];
export const SEED_PIN = '1234';

export const SERVICE_ACCOUNT_MISSING_ERROR =
  'Login indisponível: o servidor não tem a chave da conta de serviço do Firebase (variável FIREBASE_SERVICE_ACCOUNT).';

export function createLoginHandler(admin: AdminDeps | null) {
  return async (req: ApiRequest, res: ApiResponse): Promise<void> => {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'Método não permitido.' });
      return;
    }
    if (!admin) {
      send(res, 503, { error: SERVICE_ACCOUNT_MISSING_ERROR });
      return;
    }
    const body = readJsonBody(req);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
    if (!username || !pin) {
      send(res, 401, { error: GENERIC_LOGIN_ERROR });
      return;
    }

    // A coleção de usuários é pequena (equipe da loja): varredura por nome.
    const snap = await admin.firestore.collection('users').get();
    const userDoc = snap.docs.find((d) => {
      const data = d.data();
      return (
        typeof data?.name === 'string' &&
        data.name.trim().toLocaleLowerCase('pt-BR') === username.toLocaleLowerCase('pt-BR')
      );
    });
    if (!userDoc) {
      send(res, 401, { error: GENERIC_LOGIN_ERROR });
      return;
    }
    const user = userDoc.data() as Record<string, unknown>;
    const userId = userDoc.id;
    const credRef = admin.firestore.collection('credentials').doc(userId);
    const credSnap = await credRef.get();
    const cred = credSnap.exists ? (credSnap.data() as Record<string, unknown>) : null;
    const now = Date.now();

    // Bloqueado: erro genérico, sem revelar o bloqueio.
    if (cred && typeof cred.lockedUntil === 'number' && cred.lockedUntil > now) {
      send(res, 401, { error: GENERIC_LOGIN_ERROR });
      return;
    }

    let ok = false;
    let migrated = false;
    if (cred && typeof cred.salt === 'string' && typeof cred.hash === 'string') {
      ok = verifyPin(pin, cred as { salt: string; hash: string });
    } else if (typeof user.pin === 'string' && user.pin) {
      // Migração do PIN legado (texto puro) — uma única vez.
      ok = user.pin === pin;
      if (ok) migrated = true;
    } else if (SEED_USER_IDS.includes(userId) && pin === SEED_PIN) {
      // Bootstrap dos usuários seedados na primeira implantação.
      ok = true;
      migrated = true;
    }

    if (!ok) {
      const failed = (typeof cred?.failedAttempts === 'number' ? cred.failedAttempts : 0) + 1;
      const patch: Record<string, unknown> = { failedAttempts: failed };
      if (failed >= MAX_FAILED_ATTEMPTS) {
        patch.lockedUntil = now + LOCK_MINUTES * 60 * 1000;
      }
      await credRef.set(patch, { merge: true });
      send(res, 401, { error: GENERIC_LOGIN_ERROR });
      return;
    }

    // Login ok: (re)cria o hash, zera as tentativas e destrava.
    await credRef.set({ ...hashPin(pin), failedAttempts: 0, lockedUntil: 0 }, { merge: true });
    if (migrated && typeof user.pin === 'string') {
      await admin.firestore
        .collection('users')
        .doc(userId)
        .update({ pin: DELETE_FIELD });
    }
    const token = await admin.auth.createCustomToken(userId, { role: user.role });
    send(res, 200, {
      token,
      user: { id: userId, name: user.name, role: user.role },
    });
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  return createLoginHandler(getAdmin())(req, res);
}
