// Testes dos endpoints do servidor (Fase 1 de segurança) com um Admin
// falso em memória — sem credencial real nem rede.
// Roda com: node tests/serverAuth.mjs  (ou: npm test)
//
// Os handlers recebem o admin como dependência (createLoginHandler etc.),
// então o fake implementa as mesmas interfaces de api/_lib/types.ts.
// O firebase-admin real fica fora do bundle (external) e nunca é chamado.
import { buildSync } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const external = ['firebase-admin', 'firebase-admin/*'];
// Os bundles do servidor importam firebase-admin como externo: precisam
// ficar DENTRO do repo para o Node resolver o pacote em node_modules
// (em /tmp o import falharia com ERR_MODULE_NOT_FOUND).
import { mkdirSync } from 'node:fs';
const bundleDir = join(process.cwd(), 'node_modules', '.cache', 'kactus-tests');
mkdirSync(bundleDir, { recursive: true });
function bundle(entry, outName) {
  const out = join(bundleDir, outName);
  buildSync({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    external,
    outfile: out,
  });
  return out;
}

const loginMod = await import(bundle('api/login.ts', 'kactus-login-test.mjs') + '?v=' + Date.now());
const statusMod = await import(bundle('api/status.ts', 'kactus-status-test.mjs') + '?v=' + Date.now());
const changePinMod = await import(bundle('api/change-pin.ts', 'kactus-changepin-test.mjs') + '?v=' + Date.now());
const cryptoMod = await import(bundle('api/_lib/crypto.ts', 'kactus-crypto-test.mjs') + '?v=' + Date.now());
const phoneMod = await import(bundle('api/_lib/phone.ts', 'kactus-phone-test.mjs') + '?v=' + Date.now());
const rateMod = await import(bundle('api/_lib/rateLimit.ts', 'kactus-rate-test.mjs') + '?v=' + Date.now());
const resetMod = await import(bundle('api/reset-data.ts', 'kactus-resetdata-test.mjs') + '?v=' + Date.now());

// ---------- Admin falso em memória ----------
function makeFakeAdmin(seed) {
  const db = {
    users: new Map(Object.entries(seed.users || {})),
    credentials: new Map(Object.entries(seed.credentials || {})),
    customers: new Map(Object.entries(seed.customers || {})),
    products: new Map(Object.entries(seed.products || {})),
    orders: new Map(Object.entries(seed.orders || {})),
    sales: new Map(Object.entries(seed.sales || {})),
    expenses: new Map(Object.entries(seed.expenses || {})),
    cashSessions: new Map(Object.entries(seed.cashSessions || {})),
    notifications: new Map(Object.entries(seed.notifications || {})),
    meta: new Map(Object.entries(seed.meta || {})),
  };
  const snap = (coll, id) => {
    const data = db[coll].get(id);
    return { exists: data !== undefined, id, data: () => (data === undefined ? undefined : { ...data }) };
  };
  const applyData = (coll, id, data) => {
    const cur = db[coll].get(id) || {};
    const next = { ...cur };
    for (const [k, v] of Object.entries(data)) {
      // Qualquer valor symbol é a sentinela DELETE_FIELD do servidor.
      if (typeof v === 'symbol') delete next[k];
      else next[k] = v;
    }
    db[coll].set(id, next);
  };
  const firestore = {
    collection: (name) => ({
      get: async () => ({
        docs: [...db[name].entries()].map(([id]) => snap(name, id)),
        empty: db[name].size === 0,
      }),
      doc: (id) => ({
        get: async () => snap(name, id),
        set: async (data, opts) => {
          if (opts?.merge) applyData(name, id, data);
          else {
            const next = {};
            for (const [k, v] of Object.entries(data)) {
              if (typeof v !== 'symbol') next[k] = v;
            }
            db[name].set(id, next);
          }
        },
        update: async (data) => applyData(name, id, data),
        delete: async () => db[name].delete(id),
      }),
      where: (field, _op, value) => ({
        limit: (n) => ({
          get: async () => {
            const docs = [...db[name].entries()]
              .filter(([, d]) => d[field] === value)
              .slice(0, n)
              .map(([id]) => snap(name, id));
            return { docs, empty: docs.length === 0 };
          },
        }),
      }),
    }),
  };
  const auth = {
    createCustomToken: async (uid, claims) =>
      'tok.' + Buffer.from(JSON.stringify({ uid, role: claims.role })).toString('base64'),
    verifyIdToken: async (token) => {
      if (!token.startsWith('tok.')) throw new Error('token inválido');
      return JSON.parse(Buffer.from(token.slice(4), 'base64').toString('utf8'));
    },
  };
  return { firestore, auth, _db: db };
}

// ---------- req/res falsos ----------
function req(method, body, headers = {}) {
  return { method, headers, body };
}
function res() {
  const r = {
    statusCode: 0,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; },
  };
  return r;
}
async function call(handler, method, body, headers) {
  const r = res();
  await handler(req(method, body, headers), r);
  return r;
}

let n = 0;
const t = async (name, fn) => {
  n += 1;
  await fn();
  console.log(`ok ${n} — ${name}`);
};
const eq = assert.equal;
const deepEq = assert.deepEqual;

// ---------- 1. crypto: hash scrypt ----------
await t('scrypt: hash verifica o PIN certo e rejeita o errado', () => {
  const h = cryptoMod.hashPin('1234');
  eq(h.algo, 'scrypt');
  eq(h.salt.length, 32);
  assert.equal(cryptoMod.verifyPin('1234', h), true);
  assert.equal(cryptoMod.verifyPin('0000', h), false);
  assert.equal(cryptoMod.verifyPin('1234', { salt: '00', hash: '00' }), false);
  // Sal aleatório: dois hashes do mesmo PIN são diferentes.
  assert.notEqual(cryptoMod.hashPin('1234').hash, h.hash);
});

// ---------- 2. login ok com credencial existente ----------
await t('login ok: devolve custom token + perfil sem pin', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-1': { name: 'Dono', role: 'admin' } },
    credentials: { 'u-1': { ...cryptoMod.hashPin('4321'), failedAttempts: 0, lockedUntil: 0 } },
  });
  const r = await call(loginMod.createLoginHandler(admin), 'POST', { username: 'dono', pin: '4321' });
  eq(r.statusCode, 200);
  deepEq(r.body.user, { id: 'u-1', name: 'Dono', role: 'admin' });
  assert.ok(!('pin' in r.body.user));
  const decoded = JSON.parse(Buffer.from(r.body.token.slice(4), 'base64').toString('utf8'));
  deepEq(decoded, { uid: 'u-1', role: 'admin' });
});

// ---------- 3. login: erros genéricos ----------
await t('login: senha errada, usuário inexistente e vazio dão o mesmo 401 genérico', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-1': { name: 'Dono', role: 'admin' } },
    credentials: { 'u-1': { ...cryptoMod.hashPin('4321'), failedAttempts: 0, lockedUntil: 0 } },
  });
  const h = loginMod.createLoginHandler(admin);
  for (const body of [
    { username: 'Dono', pin: '0000' },
    { username: 'Zé', pin: '4321' },
    { username: '', pin: '4321' },
    { username: 'Dono', pin: '' },
  ]) {
    const r = await call(h, 'POST', body);
    eq(r.statusCode, 401);
    eq(r.body.error, 'Usuário ou senha incorretos.');
  }
  // Método errado não autentica.
  eq((await call(h, 'GET', {})).statusCode, 405);
});

// ---------- 4. login sem admin (sem FIREBASE_SERVICE_ACCOUNT) ----------
await t('login sem chave da conta de serviço: 503 e nada de fallback local', async () => {
  const r = await call(loginMod.createLoginHandler(null), 'POST', { username: 'Dono', pin: '1234' });
  eq(r.statusCode, 503);
  assert.match(r.body.error, /FIREBASE_SERVICE_ACCOUNT/);
});

// ---------- 5. migração do PIN legado ----------
await t('migração: PIN legado confere, hash é criado e o campo pin é apagado', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-1': { name: 'Dono', role: 'admin', pin: '1234' } },
  });
  const r = await call(loginMod.createLoginHandler(admin), 'POST', { username: 'Dono', pin: '1234' });
  eq(r.statusCode, 200);
  const cred = admin._db.credentials.get('u-1');
  assert.ok(cred && cred.algo === 'scrypt' && cryptoMod.verifyPin('1234', cred));
  eq(admin._db.users.get('u-1').pin, undefined);
  // Segundo login já usa o hash (o PIN legado não existe mais).
  const r2 = await call(loginMod.createLoginHandler(admin), 'POST', { username: 'Dono', pin: '1234' });
  eq(r2.statusCode, 200);
});

// ---------- 6. bootstrap do usuário seedado ----------
await t('bootstrap: seed sem pin e sem credencial entra com 1234 e ganha hash', async () => {
  const admin = makeFakeAdmin({ users: { 'u-admin': { name: 'Dono', role: 'admin' } } });
  const h = loginMod.createLoginHandler(admin);
  eq((await call(h, 'POST', { username: 'Dono', pin: '0000' })).statusCode, 401);
  assert.equal(admin._db.credentials.get('u-admin')?.hash, undefined);
  eq((await call(h, 'POST', { username: 'Dono', pin: '1234' })).statusCode, 200);
  assert.ok(cryptoMod.verifyPin('1234', admin._db.credentials.get('u-admin')));
  // Usuário comum (não seedado) sem pin e sem credencial NÃO entra com 1234.
  const admin2 = makeFakeAdmin({ users: { 'u-x': { name: 'Fulano', role: 'caixa' } } });
  eq((await call(loginMod.createLoginHandler(admin2), 'POST', { username: 'Fulano', pin: '1234' })).statusCode, 401);
});

// ---------- 7. bloqueio após 5 erros ----------
await t('bloqueio: 5 erros travam por 15 min; depois do prazo o login volta', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-1': { name: 'Dono', role: 'admin' } },
    credentials: { 'u-1': { ...cryptoMod.hashPin('4321'), failedAttempts: 0, lockedUntil: 0 } },
  });
  const h = loginMod.createLoginHandler(admin);
  const realNow = Date.now;
  let now = 1700000000000;
  Date.now = () => now;
  try {
    for (let i = 0; i < 5; i++) {
      eq((await call(h, 'POST', { username: 'Dono', pin: '0000' })).statusCode, 401);
    }
    const cred = admin._db.credentials.get('u-1');
    eq(cred.failedAttempts, 5);
    eq(cred.lockedUntil, now + 15 * 60 * 1000);
    // Senha certa durante o bloqueio continua 401 (genérico).
    eq((await call(h, 'POST', { username: 'Dono', pin: '4321' })).statusCode, 401);
    // 14 min depois ainda bloqueado; 16 min depois libera e zera contador.
    now += 14 * 60 * 1000;
    eq((await call(h, 'POST', { username: 'Dono', pin: '4321' })).statusCode, 401);
    now += 2 * 60 * 1000;
    eq((await call(h, 'POST', { username: 'Dono', pin: '4321' })).statusCode, 200);
    eq(admin._db.credentials.get('u-1').failedAttempts, 0);
  } finally {
    Date.now = realNow;
  }
});

// ---------- 8. /api/status: só campos seguros ----------
const statusSeed = {
  users: {},
  customers: { 'c-1': { name: 'Maria', phone: '(62) 99999-1111', cpf: '529.982.247-25' } },
  orders: {
    'o-1': {
      number: 1001, customerId: 'c-1', deviceBrand: 'Samsung', deviceModel: 'A14',
      imei: '123456789012345', devicePassword: 'senha-do-aparelho', defect: 'Tela',
      diagnosis: 'Tela trincada', serviceDone: 'Troca de tela', status: 'Entregue',
      expectedDate: '2026-12-09', laborCost: 100, discount: 10,
      parts: [{ price: 50, qty: 2 }], paid: true, internalNotes: 'cliente chato',
      deliveredAt: '2026-12-08', createdAt: '2026-12-07',
    },
  },
  meta: { settings: { warrantyMonths: 3, phone: '(62) 99128-2841' } },
};
await t('/api/status: devolve só campos seguros, com total e garantia', async () => {
  const admin = makeFakeAdmin(statusSeed);
  const r = await call(
    statusMod.createStatusHandler(admin), 'POST',
    { number: 1001, phone: '(62) 99999-1111' }, { 'x-forwarded-for': '10.0.0.1' },
  );
  eq(r.statusCode, 200);
  deepEq(Object.keys(r.body).sort(), [
    'deviceBrand', 'deviceModel', 'diagnosis', 'expectedDate', 'number', 'paid',
    'serviceDone', 'shopPhone', 'status', 'total', 'warrantyMonths', 'warrantyValidUntil',
  ]);
  eq(r.body.total, 190); // 100 + 2×50 − 10
  eq(r.body.warrantyMonths, 3);
  eq(r.body.warrantyValidUntil, '2027-03-08');
  eq(r.body.shopPhone, '(62) 99128-2841');
  assert.ok(!JSON.stringify(r.body).includes('529.982.247-25'), 'CPF vazou na consulta pública');
  for (const forbidden of ['imei', 'devicePassword', 'internalNotes', 'defect', 'customerId', 'cpf', 'name', 'phone']) {
    assert.ok(!(forbidden in r.body), `campo proibido vazou: ${forbidden}`);
  }
});

await t('/api/status: telefone errado e OS inexistente dão o mesmo 404', async () => {
  const admin = makeFakeAdmin(statusSeed);
  const h = statusMod.createStatusHandler(admin);
  const ip = { 'x-forwarded-for': '10.0.0.2' };
  const r1 = await call(h, 'POST', { number: 1001, phone: '(62) 98888-2222' }, ip);
  const r2 = await call(h, 'POST', { number: 9999, phone: '(62) 99999-1111' }, ip);
  const r3 = await call(h, 'POST', { number: 1001, phone: '' }, ip);
  for (const r of [r1, r2, r3]) {
    eq(r.statusCode, 404);
    eq(r.body.error, 'OS não encontrada ou telefone não confere.');
  }
  // Telefone com só os últimos 8 dígitos confere (mesma regra do cliente).
  eq((await call(h, 'POST', { number: 1001, phone: '999991111' }, ip)).statusCode, 200);
  // Sem admin: 503.
  eq((await call(statusMod.createStatusHandler(null), 'POST', { number: 1001, phone: 'x' }, ip)).statusCode, 503);
});

await t('/api/status: limite por IP (20/min) — a 21ª consulta é 429', async () => {
  const admin = makeFakeAdmin(statusSeed);
  const h = statusMod.createStatusHandler(admin);
  const ip = { 'x-forwarded-for': '10.0.0.3' };
  let last;
  for (let i = 0; i < 21; i++) {
    last = await call(h, 'POST', { number: 1001, phone: '(62) 99999-1111' }, ip);
  }
  eq(last.statusCode, 429);
});

// ---------- 9. rate limit unitário ----------
await t('rateLimited: janela e contagem', () => {
  rateMod.resetRateLimits();
  const { rateLimited } = rateMod;
  assert.equal(rateLimited('k', 2, 60000, 1000), false);
  assert.equal(rateLimited('k', 2, 60000, 2000), false);
  assert.equal(rateLimited('k', 2, 60000, 3000), true);
  assert.equal(rateLimited('k', 2, 60000, 1000 + 60000), false); // janela nova
});

// ---------- 10. phoneMatches (cópia do servidor) ----------
await t('phoneMatches do servidor: mesmas regras do cliente', () => {
  const { phoneMatches } = phoneMod;
  assert.equal(phoneMatches('(62) 99999-1111', '(62) 99999-1111'), true);
  assert.equal(phoneMatches('(62) 99999-1111', '999991111'), true);
  assert.equal(phoneMatches('(62) 99999-1111', ''), false);
  assert.equal(phoneMatches('(62) 99999-1111', '1234'), false);
  assert.equal(phoneMatches('', '(62) 99999-1111'), false);
});

// ---------- 11. /api/change-pin ----------
async function adminToken(admin, uid, role) {
  return admin.auth.createCustomToken(uid, { role });
}
await t('change-pin: admin define a senha e o login passa a usá-la', async () => {
  const admin = makeFakeAdmin({ users: { 'u-1': { name: 'Dono', role: 'admin' }, 'u-2': { name: 'Ana', role: 'caixa' } } });
  const h = changePinMod.createChangePinHandler(admin);
  const token = await adminToken(admin, 'u-1', 'admin');
  const r = await call(h, 'POST', { userId: 'u-2', newPin: '7777' }, { authorization: `Bearer ${token}` });
  eq(r.statusCode, 200);
  assert.ok(cryptoMod.verifyPin('7777', admin._db.credentials.get('u-2')));
  eq((await call(loginMod.createLoginHandler(admin), 'POST', { username: 'Ana', pin: '7777' })).statusCode, 200);
});

await t('change-pin: self troca a própria senha com a atual; sem ela, 401', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-2': { name: 'Ana', role: 'caixa' } },
    credentials: { 'u-2': { ...cryptoMod.hashPin('1111'), failedAttempts: 0, lockedUntil: 0 } },
  });
  const h = changePinMod.createChangePinHandler(admin);
  const token = await adminToken(admin, 'u-2', 'caixa');
  const headers = { authorization: `Bearer ${token}` };
  eq((await call(h, 'POST', { userId: 'u-2', currentPin: '0000', newPin: '2222' }, headers)).statusCode, 401);
  eq((await call(h, 'POST', { userId: 'u-2', newPin: '2222' }, headers)).statusCode, 401);
  eq((await call(h, 'POST', { userId: 'u-2', currentPin: '1111', newPin: '2222' }, headers)).statusCode, 200);
  assert.ok(cryptoMod.verifyPin('2222', admin._db.credentials.get('u-2')));
});

await t('change-pin: não-admin não troca a senha de outro nem apaga credencial', async () => {
  const admin = makeFakeAdmin({ users: { 'u-1': { name: 'Dono', role: 'admin' }, 'u-2': { name: 'Ana', role: 'caixa' } } });
  const h = changePinMod.createChangePinHandler(admin);
  const token = await adminToken(admin, 'u-2', 'caixa');
  const headers = { authorization: `Bearer ${token}` };
  eq((await call(h, 'POST', { userId: 'u-1', newPin: '9999' }, headers)).statusCode, 403);
  eq((await call(h, 'POST', { userId: 'u-1', deleteCredentials: true }, headers)).statusCode, 403);
  eq((await call(h, 'POST', { userId: 'u-2', newPin: '12' }, headers)).statusCode, 400);
  eq((await call(h, 'POST', { userId: 'u-2', newPin: '5555' }, {})).statusCode, 401);
  eq((await call(h, 'POST', { userId: 'u-2', newPin: '5555' }, { authorization: 'Bearer lixo' })).statusCode, 401);
});

await t('change-pin: admin apaga credencial e o login do usuário morre', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-1': { name: 'Dono', role: 'admin' }, 'u-2': { name: 'Ana', role: 'caixa' } },
    credentials: { 'u-2': { ...cryptoMod.hashPin('7777'), failedAttempts: 0, lockedUntil: 0 } },
  });
  const h = changePinMod.createChangePinHandler(admin);
  const token = await adminToken(admin, 'u-1', 'admin');
  eq((await call(h, 'POST', { userId: 'u-2', deleteCredentials: true }, { authorization: `Bearer ${token}` })).statusCode, 200);
  assert.equal(admin._db.credentials.get('u-2'), undefined);
  eq((await call(loginMod.createLoginHandler(admin), 'POST', { username: 'Ana', pin: '7777' })).statusCode, 401);
  eq((await call(changePinMod.createChangePinHandler(null), 'POST', { userId: 'u-2', newPin: '1' }, { authorization: `Bearer ${token}` })).statusCode, 503);
});

// ---------- 12. cliente nunca mais guarda/envia PIN ----------
const storeOut = join(tmpdir(), 'kactus-store-sec-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: storeOut });
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
  removeItem: (k) => mem.delete(k),
};
const store = await import(storeOut + '?v=' + Date.now());
const cloudOut = join(tmpdir(), 'kactus-cloudsync-sec-test.mjs');
buildSync({ entryPoints: ['src/cloudSync.ts'], bundle: true, format: 'esm', platform: 'node', outfile: cloudOut });
const cloud = await import(cloudOut + '?v=' + Date.now());

await t('cliente: seed sem pin; normalizeDB descarta pin de backup antigo; dbToDocs não envia pin', () => {
  assert.ok(store.seedDB().users.every((u) => !('pin' in u)));
  const legacy = store.seedDB();
  legacy.users[0] = { ...legacy.users[0], pin: '1234' };
  const normalized = store.normalizeDB(legacy);
  assert.ok(normalized.users.every((u) => !('pin' in u)));
  assert.equal(typeof store.findUserForLogin, 'undefined');
  const docs = cloud.dbToDocs(legacy);
  assert.ok(Object.values(docs.collections.users).every((u) => !('pin' in u)));
});

// ---------- 13. limpeza total dos dados (só admin) ----------
await t('reset-data: só admin com confirmação apaga dados, zera numeração e preserva equipe/config', async () => {
  const admin = makeFakeAdmin({
    users: { 'u-1': { name: 'Dono', role: 'admin' }, 'u-2': { name: 'Ana', role: 'caixa' } },
    credentials: { 'u-1': { ...cryptoMod.hashPin('4321') }, 'u-2': { ...cryptoMod.hashPin('7777') } },
    customers: { c1: { id: 'c1', name: 'Teste' } },
    products: { p1: { id: 'p1', name: 'Capa' } },
    orders: { o1: { id: 'o1', number: 1008 } },
    sales: { s1: { id: 's1', number: 5005 } },
    expenses: { e1: { id: 'e1' } },
    cashSessions: { k1: { id: 'k1' } },
    notifications: { n1: { id: 'n1' }, n2: { id: 'n2' } },
    meta: {
      settings: { shopName: "Kactu's", warrantyMonths: 3 },
      counters: { nextOrderNumber: 1009, nextSaleNumber: 5006 },
    },
  });
  const h = resetMod.createResetDataHandler(admin);
  const adminTok = await adminToken(admin, 'u-1', 'admin');
  const caixaTok = await adminToken(admin, 'u-2', 'caixa');
  // Sem token, token de caixa e confirmação errada: nada apaga.
  eq((await call(h, 'POST', { confirm: resetMod.RESET_CONFIRM })).statusCode, 401);
  eq((await call(h, 'POST', { confirm: resetMod.RESET_CONFIRM }, { authorization: `Bearer ${caixaTok}` })).statusCode, 403);
  eq((await call(h, 'POST', { confirm: 'sim' }, { authorization: `Bearer ${adminTok}` })).statusCode, 400);
  eq(admin._db.orders.size, 1);
  // Admin com confirmação exata: limpa tudo e zera.
  const r = await call(h, 'POST', { confirm: resetMod.RESET_CONFIRM }, { authorization: `Bearer ${adminTok}` });
  eq(r.statusCode, 200);
  eq(r.body.dataEpoch, 1);
  eq(r.body.nextOrderNumber, 1001);
  eq(r.body.nextSaleNumber, 5001);
  for (const coll of resetMod.RESET_COLLECTIONS) {
    eq(admin._db[coll].size, 0, coll);
    eq(r.body.remaining[coll], 0, coll);
  }
  eq(r.body.deleted.notifications, 2);
  // Equipe, credenciais e configurações preservadas.
  eq(admin._db.users.size, 2);
  eq(admin._db.credentials.size, 2);
  eq(admin._db.meta.get('settings').shopName, "Kactu's");
  const counters = admin._db.meta.get('counters');
  eq(counters.nextOrderNumber, 1001);
  eq(counters.nextSaleNumber, 5001);
  eq(counters.dataEpoch, 1);
  // Segunda limpeza: idempotente nas contagens, geração avança de novo.
  const r2 = await call(h, 'POST', { confirm: resetMod.RESET_CONFIRM }, { authorization: `Bearer ${adminTok}` });
  eq(r2.statusCode, 200);
  eq(r2.body.dataEpoch, 2);
  eq((await call(resetMod.createResetDataHandler(null), 'POST', { confirm: resetMod.RESET_CONFIRM }, { authorization: `Bearer ${adminTok}` })).statusCode, 503);
});

console.log(`OK — ${n} grupos de asserções passaram.`);
