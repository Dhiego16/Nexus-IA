// Testes da Fase 3 (itens menores) — fuso America/Sao_Paulo, entrega sem
// pagamento, garantia no modelo de mensagem, diagnóstico e senha do
// aparelho por perfil. A lógica vive em funções puras em store.ts (e, no
// caso da consulta pública, em api/status.ts) para ser testada aqui sem
// navegador; o comportamento dos componentes (popup, campo travado) usa
// essas mesmas funções.
// Roda com: node tests/phase3.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-phase3-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const store = await import(out + '?v=' + Date.now());

// localStorage falso (em memória)
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
  removeItem: (k) => mem.delete(k),
};

let n = 0;
const t = async (name, fn) => { n += 1; await fn(); console.log(`ok ${n} — ${name}`); };
const eq = assert.equal;

// ---- 3a. Fuso America/Sao_Paulo ----

// 09/12 00:30 UTC = 08/12 21:30 em Brasília. Com toISOString() (UTC) o
// "hoje" já era 09/12 — era o bug do Caixa do dia à noite.
await t('3a: todayISO é o dia de Brasília, não o dia UTC', () => {
  eq(store.todayISO(new Date('2026-12-09T00:30:00.000Z')), '2026-12-08');
  eq(store.todayISO(new Date('2026-12-09T02:59:59.000Z')), '2026-12-08');
  eq(store.todayISO(new Date('2026-12-09T03:00:00.000Z')), '2026-12-09');
  eq(store.todayISO(new Date('2026-12-09T23:00:00.000Z')), '2026-12-09');
});

await t('3a: dayISO converte timestamp UTC para o dia local; só-data volta intacto', () => {
  // Venda das 22h (08/12 local, 09/12 01:00 UTC) conta no dia 08/12.
  eq(store.dayISO('2026-12-09T01:00:00.000Z'), '2026-12-08');
  eq(store.dayISO('2026-12-09T12:00:00.000Z'), '2026-12-09');
  // Valores antigos só com data (deliveredAt, expectedDate) não mudam.
  eq(store.dayISO('2026-12-09'), '2026-12-09');
  eq(store.dayISO(''), '');
});

await t('3a: garantia aceita deliveredAt antigo só-data e o formato com hora', () => {
  eq(store.warrantyEndDate('2026-12-08', 3), '2027-03-08');
  eq(store.warrantyEndDate('2026-12-08T15:40', 3), '2027-03-08');
  eq(store.warrantyEndDate('2026-12-08', 6), '2027-06-08');
  eq(store.warrantyEndDate('', 3), '');
});

// ---- 3b. Entrega sem pagamento ----

const unpaid = { number: 1001, status: 'Entregue', paid: false };
const paid = { number: 1001, status: 'Entregue', paid: true };
const ready = { number: 1001, status: 'Pronto', paid: false };

await t('3b: isDeliveredUnpaid só é verdade para Entregue sem pagamento', () => {
  eq(store.isDeliveredUnpaid(unpaid), true);
  eq(store.isDeliveredUnpaid(paid), false);
  eq(store.isDeliveredUnpaid(ready), false);
});

await t('3b: aviso de entrega sem pagamento traz nº da OS e valor; sem aviso quando paga', () => {
  const warn = store.deliveredUnpaidWarning(unpaid, 250);
  assert.ok(warn && warn.includes('#1001'), 'aviso cita a OS');
  assert.ok(warn.includes('250,00'), 'aviso cita o valor');
  assert.ok(warn.includes('Cobrar OS'), 'aviso explica que some da lista');
  eq(store.deliveredUnpaidWarning(paid, 250), null);
  eq(store.deliveredUnpaidWarning(ready, 250), null);
});

// ---- 3c. Garantia no modelo de mensagem ----

function deliveredOrder() {
  return {
    number: 1001, deviceBrand: 'Samsung', deviceModel: 'A14',
    expectedDate: '2026-12-09', laborCost: 100, parts: [], discount: 0,
  };
}

await t('3c: mensagem de Entregue usa warrantyMonths, não "3 meses" fixo', () => {
  assert.ok(store.DEFAULT_TEMPLATES['Entregue'].includes('{garantia}'));
  const s6 = { ...store.defaultSettings(), warrantyMonths: 6 };
  const m6 = store.buildNotificationMessage(s6, deliveredOrder(), 'Maria', 'Entregue');
  assert.ok(m6.includes('6 meses'), m6);
  assert.ok(!m6.includes('3 meses'), m6);
  const s1 = { ...store.defaultSettings(), warrantyMonths: 1 };
  assert.ok(store.buildNotificationMessage(s1, deliveredOrder(), 'Maria', 'Entregue').includes('1 mês'));
  // O padrão (3) continua igual ao texto antigo.
  const m3 = store.buildNotificationMessage(store.defaultSettings(), deliveredOrder(), 'Maria', 'Entregue');
  assert.ok(m3.includes('3 meses'), m3);
});

await t('3c: renderTemplate substitui {garantia}', () => {
  eq(
    store.renderTemplate('Garantia de {garantia}.', {
      nome: '', aparelho: '', os: '', status: '', valor: '', previsao: '',
      garantia: '12 meses', loja: '', endereco: '', whatsapp: '',
    }),
    'Garantia de 12 meses.',
  );
});

await t('3c: normalizeDB migra o modelo antigo guardado; modelo editado fica intacto', () => {
  const db = store.seedDB();
  db.settings.templates['Entregue'] = store.OLD_ENTREGUE_TEMPLATE;
  store.saveDB(db);
  const loaded = store.loadDB();
  eq(loaded.settings.templates['Entregue'], store.DEFAULT_TEMPLATES['Entregue']);
  assert.ok(loaded.settings.templates['Entregue'].includes('{garantia}'));

  const db2 = store.seedDB();
  db2.settings.templates['Entregue'] = 'Texto meu com 3 meses, editado na loja.';
  store.saveDB(db2);
  eq(store.loadDB().settings.templates['Entregue'], 'Texto meu com 3 meses, editado na loja.');
});

// ---- 3d. Diagnóstico só por técnico/admin ----

await t('3d: diagnóstico travado para caixa, liberado para técnico e admin', () => {
  eq(store.canEditDiagnosis('caixa'), false);
  eq(store.canEditDiagnosis('tecnico'), true);
  eq(store.canEditDiagnosis('admin'), true);
});

// ---- 3f. Senha do aparelho só para técnico/admin ----

await t('3f: senha do aparelho oculta para caixa, visível para técnico e admin', () => {
  eq(store.canSeeDevicePassword('caixa'), false);
  eq(store.canSeeDevicePassword('tecnico'), true);
  eq(store.canSeeDevicePassword('admin'), true);
});

// ---- 3f. Consulta pública não devolve a senha (nem IMEI) ----
// Reaproveita o padrão de tests/serverAuth.mjs: bundle do handler com um
// admin falso em memória, sem credencial real nem rede.
const bundleDir = join(process.cwd(), 'node_modules', '.cache', 'kactus-tests');
mkdirSync(bundleDir, { recursive: true });
const statusOut = join(bundleDir, 'kactus-status-phase3-test.mjs');
buildSync({
  entryPoints: ['api/status.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  external: ['firebase-admin', 'firebase-admin/*'],
  outfile: statusOut,
});
const statusMod = await import(statusOut + '?v=' + Date.now());

function makeFakeAdmin(seed) {
  const db = {
    customers: new Map(Object.entries(seed.customers || {})),
    orders: new Map(Object.entries(seed.orders || {})),
    meta: new Map(Object.entries(seed.meta || {})),
  };
  const snap = (coll, id) => {
    const data = db[coll].get(id);
    return { exists: data !== undefined, id, data: () => (data === undefined ? undefined : { ...data }) };
  };
  return {
    firestore: {
      collection: (name) => ({
        doc: (id) => ({ get: async () => snap(name, id) }),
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
    },
  };
}

async function callStatus(admin, body) {
  const r = {
    statusCode: 0,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; },
  };
  await statusMod.createStatusHandler(admin)(
    { method: 'POST', headers: { 'x-forwarded-for': '10.9.9.9' }, body },
    r,
  );
  return r;
}

await t('3f: /api/status não devolve senha do aparelho, IMEI nem notas internas', async () => {
  const admin = makeFakeAdmin({
    customers: { 'c-1': { name: 'Maria', phone: '(62) 99999-1111' } },
    orders: {
      'o-1': {
        number: 1001, customerId: 'c-1', deviceBrand: 'Samsung', deviceModel: 'A14',
        imei: '123456789012345', devicePassword: 'senha-do-aparelho', defect: 'Tela',
        diagnosis: 'Tela trincada', serviceDone: 'Troca de tela', status: 'Entregue',
        expectedDate: '2026-12-09', laborCost: 100, discount: 0,
        parts: [], paid: false, internalNotes: 'cliente chato',
        deliveredAt: '2026-12-08', createdAt: '2026-12-07',
      },
    },
    meta: { settings: { warrantyMonths: 3, phone: '(62) 99128-2841' } },
  });
  const r = await callStatus(admin, { number: 1001, phone: '(62) 99999-1111' });
  eq(r.statusCode, 200);
  for (const forbidden of ['devicePassword', 'imei', 'internalNotes', 'defect', 'customerId']) {
    assert.ok(!(forbidden in r.body), `campo proibido vazou: ${forbidden}`);
  }
  // A garantia continua calculada a partir do deliveredAt antigo só-data.
  eq(r.body.warrantyValidUntil, '2027-03-08');
});

console.log(`OK — ${n} grupos de asserções passaram.`);
