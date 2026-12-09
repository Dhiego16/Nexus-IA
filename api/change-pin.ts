// POST /api/change-pin — gerencia as credenciais (hash scrypt) em
// `credentials/{userId}`. Nenhum cliente lê/escreve nessa coleção
// (ver firestore.rules); só o Admin SDK.
//
// Autenticação: Authorization: Bearer <idToken> (verifyIdToken + claim
// role). Formas de uso:
//   - admin: { userId, newPin } — define a senha de qualquer usuário.
//   - próprio usuário: { userId, currentPin, newPin } — troca a própria
//     senha (precisa da senha atual; o admin trocando a própria também
//     pode usar este formato, mas o formato admin não exige currentPin).
//   - admin: { userId, deleteCredentials: true } — apaga as credenciais
//     (usado ao excluir o usuário; o login dele passa a falhar até que
//     um admin defina uma senha nova, ou via bootstrap se for seedado).
//
// A senha nova precisa ter pelo menos 4 caracteres. Ao trocar, o PIN
// legado em texto puro (se ainda existir no doc do usuário) é apagado.
import { getAdmin, type AdminDeps } from './_lib/admin.js';
import { DELETE_FIELD } from './_lib/types.js';
import { hashPin, verifyPin } from './_lib/crypto.js';
import {
  bearerToken,
  readJsonBody,
  send,
  type ApiRequest,
  type ApiResponse,
} from './_lib/http.js';
import { GENERIC_LOGIN_ERROR, SEED_PIN, SEED_USER_IDS } from './login.js';

export const CHANGE_PIN_MIN_LENGTH = 4;

/** Confere a senha atual de um usuário (hash, PIN legado ou bootstrap do
 * seed). Não conta tentativa errada — o bloqueio por tentativas é feito
 * no login. */
async function verifyCurrentPin(
  admin: AdminDeps,
  userId: string,
  userData: Record<string, unknown>,
  currentPin: string,
): Promise<boolean> {
  const credSnap = await admin.firestore.collection('credentials').doc(userId).get();
  const cred = credSnap.exists ? (credSnap.data() as Record<string, unknown>) : null;
  if (cred && typeof cred.salt === 'string' && typeof cred.hash === 'string') {
    return verifyPin(currentPin, cred as { salt: string; hash: string });
  }
  if (typeof userData.pin === 'string' && userData.pin) return userData.pin === currentPin;
  if (SEED_USER_IDS.includes(userId) && currentPin === SEED_PIN) return true;
  return false;
}

export function createChangePinHandler(admin: AdminDeps | null) {
  return async (req: ApiRequest, res: ApiResponse): Promise<void> => {
    if (req.method !== 'POST') {
      send(res, 405, { error: 'Método não permitido.' });
      return;
    }
    if (!admin) {
      send(res, 503, {
        error:
          'Serviço indisponível: o servidor não tem a chave da conta de serviço do Firebase (variável FIREBASE_SERVICE_ACCOUNT).',
      });
      return;
    }
    const token = bearerToken(req);
    if (!token) {
      send(res, 401, { error: 'Não autorizado.' });
      return;
    }
    let claims: { uid: string; role?: string };
    try {
      claims = await admin.auth.verifyIdToken(token);
    } catch {
      send(res, 401, { error: 'Não autorizado.' });
      return;
    }
    const body = readJsonBody(req);
    const userId = typeof body.userId === 'string' ? body.userId : '';
    if (!userId) {
      send(res, 400, { error: 'Informe o usuário.' });
      return;
    }
    const isAdmin = claims.role === 'admin';
    const isSelf = claims.uid === userId;

    if (body.deleteCredentials === true) {
      if (!isAdmin) {
        send(res, 403, { error: 'Somente o dono (admin) pode fazer isso.' });
        return;
      }
      await admin.firestore.collection('credentials').doc(userId).delete();
      send(res, 200, { ok: true });
      return;
    }

    const newPin = typeof body.newPin === 'string' ? body.newPin.trim() : '';
    if (newPin.length < CHANGE_PIN_MIN_LENGTH) {
      send(res, 400, { error: 'A nova senha precisa ter pelo menos 4 dígitos.' });
      return;
    }
    if (!isSelf && !isAdmin) {
      send(res, 403, { error: 'Somente o dono (admin) pode fazer isso.' });
      return;
    }
    if (isSelf && !isAdmin) {
      const currentPin = typeof body.currentPin === 'string' ? body.currentPin.trim() : '';
      const userSnap = await admin.firestore.collection('users').doc(userId).get();
      if (!userSnap.exists) {
        send(res, 404, { error: 'Usuário não encontrado.' });
        return;
      }
      const ok = await verifyCurrentPin(
        admin,
        userId,
        userSnap.data() as Record<string, unknown>,
        currentPin,
      );
      if (!ok) {
        send(res, 401, { error: GENERIC_LOGIN_ERROR });
        return;
      }
    }

    await admin.firestore
      .collection('credentials')
      .doc(userId)
      .set({ ...hashPin(newPin), failedAttempts: 0, lockedUntil: 0 }, { merge: true });
    // Apaga um eventual PIN legado em texto puro que ainda esteja no doc.
    try {
      await admin.firestore.collection('users').doc(userId).update({ pin: DELETE_FIELD });
    } catch {
      // O doc pode não existir (usuário apagado no meio do caminho);
      // a credencial já foi gravada, então não falha a requisição.
    }
    send(res, 200, { ok: true });
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  return createChangePinHandler(getAdmin())(req, res);
}
