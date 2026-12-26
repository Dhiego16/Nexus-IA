// POST /api/reset-data — limpeza total dos dados da loja (só Dono/admin).
//
// Apaga clientes, produtos, OS, vendas, despesas, sessões de caixa e
// avisos na nuvem, zera a numeração (próxima OS #1001, próxima venda
// #5001) e incrementa a geração dos dados (meta/counters.dataEpoch).
// Preserva usuários, credenciais/PINs (coleção `credentials`, nem é
// tocada) e configurações da loja (meta/settings).
//
// A geração nova é a trava contra ressurreição: aparelho com a versão
// atual descarta a fila offline antiga e aceita os contadores zerados
// (cloudSync.applyRemoteDB / cloud.noteEpoch), e as regras do Firestore
// recusam escrita de dado com geração antiga (firestore.rules).
//
// Autenticação: Authorization: Bearer <idToken> com claim role=admin
// (mesmo caminho de /api/change-pin). O corpo precisa trazer a
// confirmação exata { confirm: 'APAGAR_TODOS_OS_DADOS' } — a tela pede
// confirmação forte com o nome da ação antes de chamar.
import { getAdmin, type AdminDeps } from './_lib/admin.js';
import {
  bearerToken,
  readJsonBody,
  send,
  type ApiRequest,
  type ApiResponse,
} from './_lib/http.js';

export const RESET_CONFIRM = 'APAGAR_TODOS_OS_DADOS';

/** Coleções apagadas. `users`, `credentials` e `meta/settings` ficam. */
export const RESET_COLLECTIONS = [
  'customers',
  'products',
  'orders',
  'sales',
  'expenses',
  'cashSessions',
  'notifications',
] as const;

export function createResetDataHandler(admin: AdminDeps | null) {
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
    if (claims.role !== 'admin') {
      send(res, 403, { error: 'Somente o dono (admin) pode apagar os dados da loja.' });
      return;
    }
    // A claim do token pode estar velha (admin rebaixado/excluído há
    // pouco): para o endpoint mais destrutivo, confere o papel atual.
    const callerSnap = await admin.firestore.collection('users').doc(claims.uid).get();
    const caller = callerSnap.exists
      ? (callerSnap.data() as Record<string, unknown>)
      : null;
    if (!caller || caller.role !== 'admin') {
      send(res, 403, { error: 'Somente o dono (admin) pode apagar os dados da loja.' });
      return;
    }
    const body = readJsonBody(req);
    if (body.confirm !== RESET_CONFIRM) {
      send(res, 400, { error: 'Confirmação da limpeza não confere.' });
      return;
    }

    const countersRef = admin.firestore.collection('meta').doc('counters');
    const countersSnap = await countersRef.get();
    const current = countersSnap.exists
      ? (countersSnap.data() as Record<string, unknown>)
      : {};
    const currentEpoch =
      typeof current.dataEpoch === 'number' && Number.isInteger(current.dataEpoch)
        ? current.dataEpoch
        : 0;
    const dataEpoch = currentEpoch + 1;

    try {
    // Cerca primeiro: geração nova + contadores zerados antes de apagar.
    // A partir daqui, escrita de geração antiga é recusada pelas regras
    // e descartada pelos aparelhos atualizados.
    await countersRef.set(
      {
        nextOrderNumber: 1001,
        nextSaleNumber: 5001,
        dataEpoch,
        resetAt: new Date().toISOString(),
        resetBy: claims.uid,
      },
      { merge: true },
    );

    // Apaga em rodadas até esvaziar: pega também escrita antiga que
    // entrou na janela da limpeza. A tela avisa para não usar o PDV
    // durante a limpeza, então nada legítimo nasce nesse intervalo.
    const deleted: Record<string, number> = {};
    for (const name of RESET_COLLECTIONS) {
      let total = 0;
      for (let round = 0; round < 10; round++) {
        const snap = await admin.firestore.collection(name).get();
        if (snap.empty) break;
        for (const doc of snap.docs) {
          await admin.firestore.collection(name).doc(doc.id).delete();
          total += 1;
        }
      }
      deleted[name] = total;
    }

    // Conferência final: contagens zeradas na nuvem.
    const remaining: Record<string, number> = {};
    for (const name of RESET_COLLECTIONS) {
      const snap = await admin.firestore.collection(name).get();
      remaining[name] = snap.docs.length;
    }

    send(res, 200, {
      ok: true,
      dataEpoch,
      nextOrderNumber: 1001,
      nextSaleNumber: 5001,
      deleted,
      remaining,
    });
    } catch {
      // Falha no meio: a cerca já pode ter subido e parte já apagado.
      // A mensagem não promete que nada aconteceu; rodar de novo é
      // seguro (idempotente nas contagens, geração avança outra vez).
      send(res, 500, {
        error:
          'A limpeza falhou no meio e pode ter sido parcial. Confira as contagens e tente de novo.',
        dataEpoch,
      });
    }
  };
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<void> {
  return createResetDataHandler(getAdmin())(req, res);
}
