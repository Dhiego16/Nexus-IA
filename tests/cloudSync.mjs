// Testes da sincronização com o Firestore (lógica pura, sem SDK).
// Roda com: node tests/cloudSync.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-cloudsync-test.mjs');
buildSync({ entryPoints: ['src/cloudSync.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const cloud = await import(out + '?v=' + Date.now());

// localStorage falso (em memória) — o store.ts precisa dele no import.
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
  removeItem: (k) => mem.delete(k),
};

const out2 = join(tmpdir(), 'kactus-store2-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out2 });
const { seedDB } = await import(out2 + '?v=' + Date.now());

let n = 0;
const t = (name, fn) => { n += 1; fn(); console.log(`ok ${n} — ${name}`); };

// 1. diff vazio quando nada muda
t('diff vazio sem mudanças', () => {
  const a = seedDB();
  const d = cloud.diffDB(a, structuredClone(a));
  assert.equal(d.upserts.length, 0);
  assert.equal(d.deletes.length, 0);
  assert.equal(d.settings, null);
  assert.equal(cloud.diffIsEmpty(d), true);
});

// 2. Adicionar uma OS gera 1 upsert só na coleção orders
t('diff: OS nova vira 1 upsert em orders', () => {
  const a = seedDB();
  const b = structuredClone(a);
  b.orders.push({
    id: 'o1', number: 1001, customerId: 'c1', technicianId: '', deviceBrand: 'Samsung',
    deviceModel: 'A14', imei: '', devicePassword: '', defect: 'Tela', diagnosis: '',
    serviceDone: '', priority: 'Normal', status: 'Recebido', expectedDate: '2026-12-08',
    laborCost: 100, discount: 0, parts: [], paid: false, paymentMethod: '',
    internalNotes: '', createdAt: '2026-12-08T10:00:00', deliveredAt: '',
  });
  const d = cloud.diffDB(a, b);
  assert.equal(d.upserts.length, 1);
  assert.equal(d.upserts[0].collection, 'orders');
  assert.equal(d.upserts[0].id, 'o1');
  assert.equal(d.deletes.length, 0);
  assert.equal(d.settings, null);
});

// 3. Editar o estoque de um produto gera delta de estoque (não upsert)
// QUEBRA DE PROPÓSITO (Fase 2, item 2e): antes a mudança de estoque ia
// como upsert do doc inteiro com setDoc — dois PCs baixando o mesmo
// produto ao mesmo tempo perdiam um decremento. Agora, quando só o estoque
// mudou, o diff carrega um stockDelta, aplicado na nuvem com
// FieldValue.increment() (atômico).
t('diff: baixa de estoque vira stockDelta, não upsert', () => {
  const a = seedDB();
  a.products = [
    { id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 10, minStock: 2 },
    { id: 'p2', name: 'Tela', category: 'peca', cost: 90, price: 150, stock: 5, minStock: 1 },
  ];
  const b = structuredClone(a);
  b.products[0].stock = 9;
  const d = cloud.diffDB(a, b);
  assert.equal(d.upserts.length, 0);
  assert.equal(d.patches.length, 0);
  assert.equal(d.stockDeltas.length, 1);
  assert.equal(d.stockDeltas[0].id, 'p1');
  assert.equal(d.stockDeltas[0].delta, -1);
  assert.equal(cloud.diffIsEmpty(d), false);
});

// 4. Excluir um cliente gera delete (e o delete chega na nuvem)
t('diff: cliente excluído vira delete', () => {
  const a = seedDB();
  a.customers = [{ id: 'c1', name: 'Maria', phone: '62991282841', createdAt: '2026-12-08' }];
  const b = structuredClone(a);
  b.customers = [];
  const d = cloud.diffDB(a, b);
  assert.equal(d.deletes.length, 1);
  assert.deepEqual(d.deletes[0], { collection: 'customers', id: 'c1' });
});

// 5. Contadores NÃO entram no diff (são da transação de reserva)
t('diff: contadores nunca vão no push', () => {
  const a = seedDB();
  const b = structuredClone(a);
  b.nextOrderNumber = 1002;
  b.nextSaleNumber = 5002;
  const d = cloud.diffDB(a, b);
  assert.equal(cloud.diffIsEmpty(d), true);
});

// 6. Mudança de settings vai como settings (não como upsert de coleção)
t('diff: settings alteradas vão no campo settings', () => {
  const a = seedDB();
  const b = structuredClone(a);
  b.settings.commissionPercent = 25;
  const d = cloud.diffDB(a, b);
  assert.equal(d.upserts.length, 0);
  assert.equal(d.settings.commissionPercent, 25);
});

// 7. Round-trip nuvem → local preserva tudo (OS, venda, settings, contadores)
t('round-trip: db → docs → db preserva os dados', () => {
  const a = seedDB();
  a.orders.push({
    id: 'o1', number: 1001, customerId: 'c1', technicianId: 'u-tecnico', deviceBrand: 'Samsung',
    deviceModel: 'A14', imei: '123', devicePassword: '', defect: 'Tela', diagnosis: 'Trocar tela',
    serviceDone: '', priority: 'Alta', status: 'Pronto', expectedDate: '2026-12-08',
    laborCost: 100, discount: 10, parts: [{ productId: 'p1', name: 'Tela', price: 90, qty: 1 }],
    paid: true, paymentMethod: 'Pix', internalNotes: 'urgente', createdAt: '2026-12-08T10:00:00',
    deliveredAt: '2026-12-08',
  });
  a.nextOrderNumber = 1002;
  a.settings.commissionPercent = 25;
  const back = cloud.docsToDb(cloud.dbToDocs(a));
  assert.equal(back.orders.length, 1);
  assert.equal(back.orders[0].defect, 'Tela');
  assert.equal(back.orders[0].parts[0].price, 90);
  assert.equal(back.orders[0].paid, true);
  assert.equal(back.nextOrderNumber, 1002);
  assert.equal(back.settings.commissionPercent, 25);
  assert.equal(back.users.length, 3);
});

// 8. Doc antigo da nuvem sem deliveredAt/technicianId é normalizado sem perder dados
t('docsToDb normaliza doc legado da nuvem', () => {
  const docs = cloud.emptyCloudDocs();
  docs.collections.orders.o9 = {
    id: 'o9', number: 1001, customerId: 'c1', deviceBrand: 'Samsung', deviceModel: 'A14',
    imei: '', devicePassword: '', defect: 'Tela', diagnosis: '', serviceDone: '',
    priority: 'Normal', status: 'Pronto', expectedDate: '2026-12-08', laborCost: 50,
    discount: 0, parts: [], paid: false, paymentMethod: '', internalNotes: '',
    createdAt: '2026-12-08T10:00:00',
  };
  const back = cloud.docsToDb(docs);
  assert.equal(back.orders[0].deliveredAt, '');
  assert.equal(back.orders[0].technicianId, '');
  assert.equal(back.orders[0].laborCost, 50);
});

// 9. Decisão de migração: nuvem vazia → upload; nuvem com dados → download
t('migração: nuvem vazia sobe, nuvem com dados desce', () => {
  assert.equal(cloud.decideMigration(true), 'upload');
  assert.equal(cloud.decideMigration(false), 'download');
  assert.equal(cloud.cloudIsEmpty(cloud.emptyCloudDocs()), true);
  const docs = cloud.emptyCloudDocs();
  docs.collections.orders.o1 = { id: 'o1' };
  assert.equal(cloud.cloudIsEmpty(docs), false);
  const docs2 = cloud.emptyCloudDocs();
  docs2.settings = { shopName: 'X' };
  assert.equal(cloud.cloudIsEmpty(docs2), false);
});

// 10. localHasData: seed puro não tem dados; com OS, tem
t('localHasData: seed puro não, com OS sim', () => {
  assert.equal(cloud.localHasData(seedDB()), false);
  const a = seedDB();
  a.orders.push({ id: 'o1' });
  assert.equal(cloud.localHasData(a), true);
  const b = seedDB();
  b.nextOrderNumber = 1005;
  assert.equal(cloud.localHasData(b), true);
  const c = seedDB();
  c.settings.shopName = 'Outra loja';
  assert.equal(cloud.localHasData(c), true);
});

// 11. Escrita concorrente em entidades diferentes não se perde no diff
t('concorrência: diffs de 2 aparelhos não se sobrepõem', () => {
  const base = seedDB();
  base.orders.push({
    id: 'o1', number: 1001, customerId: 'c1', technicianId: '', deviceBrand: 'Samsung',
    deviceModel: 'A14', imei: '', devicePassword: '', defect: 'Tela', diagnosis: '',
    serviceDone: '', priority: 'Normal', status: 'Recebido', expectedDate: '2026-12-08',
    laborCost: 100, discount: 0, parts: [], paid: false, paymentMethod: '',
    internalNotes: '', createdAt: '2026-12-08T10:00:00', deliveredAt: '',
  });
  base.orders.push({
    id: 'o2', number: 1002, customerId: 'c1', technicianId: '', deviceBrand: 'Motorola',
    deviceModel: 'G54', imei: '', devicePassword: '', defect: 'Bateria', diagnosis: '',
    serviceDone: '', priority: 'Normal', status: 'Recebido', expectedDate: '2026-12-08',
    laborCost: 80, discount: 0, parts: [], paid: false, paymentMethod: '',
    internalNotes: '', createdAt: '2026-12-08T10:00:00', deliveredAt: '',
  });
  // Aparelho A muda o status da OS o1; aparelho B muda o valor da OS o2.
  const a = structuredClone(base);
  a.orders[0].status = 'Pronto';
  const b = structuredClone(base);
  b.orders[1].laborCost = 120;
  const dA = cloud.diffDB(base, a);
  const dB = cloud.diffDB(base, b);
  // QUEBRA DE PROPÓSITO (Fase 2, item 2e): edição de doc existente não
  // vai mais como upsert do doc inteiro — vai como patch só com os campos
  // alterados (updateDoc), então duas edições em campos diferentes da
  // mesma entidade não se sobrescrevem mais.
  assert.equal(dA.upserts.length, 0);
  assert.equal(dA.patches.length, 1);
  assert.equal(dA.patches[0].id, 'o1');
  assert.deepEqual(dA.patches[0].data, { status: 'Pronto' });
  assert.equal(dB.patches.length, 1);
  assert.equal(dB.patches[0].id, 'o2');
  assert.deepEqual(dB.patches[0].data, { laborCost: 120 });
  // Aplicar os dois diffs no mesmo DB não perde nenhuma das mudanças.
  const merged = structuredClone(base);
  for (const d of [dA, dB]) {
    for (const u of d.upserts) {
      const arr = merged[u.collection];
      const i = arr.findIndex((x) => x.id === u.id);
      if (i >= 0) arr[i] = u.data;
      else arr.push(u.data);
    }
    for (const p of d.patches) {
      const arr = merged[p.collection];
      const i = arr.findIndex((x) => x.id === p.id);
      if (i >= 0) Object.assign(arr[i], p.data);
    }
  }
  assert.equal(merged.orders.find((o) => o.id === 'o1').status, 'Pronto');
  assert.equal(merged.orders.find((o) => o.id === 'o2').laborCost, 120);
});

// 12. applyRemoteDB: nuvem vence nas entidades, contadores ficam com o maior
t('applyRemoteDB: remoto vence, contador fica com o maior', () => {
  const local = seedDB();
  local.nextOrderNumber = 1005; // criou OS offline
  local.orders.push({ id: 'o-local' });
  const remote = seedDB();
  remote.nextOrderNumber = 1003;
  remote.orders.push({ id: 'o-nuvem' });
  const merged = cloud.applyRemoteDB(local, remote);
  assert.equal(merged.orders.length, 1);
  assert.equal(merged.orders[0].id, 'o-nuvem');
  assert.equal(merged.nextOrderNumber, 1005);
  const merged2 = cloud.applyRemoteDB(
    { ...seedDB(), nextOrderNumber: 1002 },
    { ...seedDB(), nextOrderNumber: 1007 },
  );
  assert.equal(merged2.nextOrderNumber, 1007);
});

// 13. deepEqual: compara por valor, não por referência
t('deepEqual compara conteúdo', () => {
  assert.equal(cloud.deepEqual({ a: [1, 2] }, { a: [1, 2] }), true);
  assert.equal(cloud.deepEqual({ a: [1, 2] }, { a: [1, 3] }), false);
  assert.equal(cloud.deepEqual(null, null), true);
  assert.equal(cloud.deepEqual('x', 'x'), true);
});

// 14. O que NÃO pode ser perdido: migração sobe TUDO (usuários, settings,
// contadores, entidades) — nada fica só no aparelho
t('migração sobe o DB inteiro, não só as OS', () => {
  const a = seedDB();
  a.customers.push({ id: 'c1', name: 'Maria', phone: '62991282841', createdAt: '2026-12-08' });
  a.products.push({ id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 9, minStock: 2 });
  a.nextSaleNumber = 5003;
  const docs = cloud.dbToDocs(a);
  assert.equal(Object.keys(docs.collections.users).length, 3);
  assert.equal(docs.collections.customers.c1.name, 'Maria');
  assert.equal(docs.collections.products.p1.stock, 9);
  assert.equal(docs.settings.shopName, "Kactu's Assistência Técnica");
  assert.equal(docs.counters.nextSaleNumber, 5003);
  assert.equal(docs.counters.nextOrderNumber, 1001);
});

// 15. Reserva de número: nunca abaixo do que o aparelho já usou
t('nextCounterValue: maior entre nuvem, local e inicial', () => {
  assert.equal(cloud.nextCounterValue(1003, 1001, 1001), 1003);
  assert.equal(cloud.nextCounterValue(1001, 1005, 1001), 1005);
  assert.equal(cloud.nextCounterValue(null, 1001, 1001), 1001);
  assert.equal(cloud.nextCounterValue(null, 500, 1001), 1001);
  assert.equal(cloud.nextCounterValue(5002, 5001, 5001), 5002);
});

// 16. Concorrência no estoque (Fase 2, item 2e): dois PCs baixam 1 un. do
// mesmo produto a partir do mesmo estoque 10 — os dois diffs são deltas
// de −1; aplicados como incremento sobre o estoque remoto, nenhum
// decremento se perde (10 − 1 − 1 = 8; com setDoc do doc inteiro, o
// segundo setDoc gravaria 9 e um decremento sumiria).
t('concorrência de estoque: dois deltas somam, nenhum se perde', () => {
  const base = seedDB();
  base.products = [
    { id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 10, minStock: 2 },
  ];
  const a = structuredClone(base);
  a.products[0].stock = 9;
  const b = structuredClone(base);
  b.products[0].stock = 9;
  const dA = cloud.diffDB(base, a);
  const dB = cloud.diffDB(base, b);
  assert.equal(dA.stockDeltas[0].delta, -1);
  assert.equal(dB.stockDeltas[0].delta, -1);
  // Simula a aplicação dos incrementos no estoque remoto.
  let remoteStock = 10;
  for (const d of [dA, dB]) {
    for (const w of cloud.diffToWrites(d)) {
      if (w.kind === 'increment') remoteStock += w.delta;
    }
  }
  assert.equal(remoteStock, 8);
});

// 17. diffToWrites: o plano de escritas separa set / update / increment /
// delete — é o que o cloud.ts executa (setDoc / updateDoc /
// FieldValue.increment / deleteDoc).
t('diffToWrites: set para novo, update para patch, increment para estoque', () => {
  const a = seedDB();
  a.products = [
    { id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 10, minStock: 2 },
  ];
  a.orders.push({
    id: 'o1', number: 1001, customerId: 'c1', technicianId: '', deviceBrand: 'Samsung',
    deviceModel: 'A14', imei: '', devicePassword: '', defect: 'Tela', diagnosis: '',
    serviceDone: '', priority: 'Normal', status: 'Recebido', expectedDate: '2026-12-08',
    laborCost: 100, discount: 0, parts: [], paid: false, paymentMethod: '',
    internalNotes: '', createdAt: '2026-12-08T10:00:00', deliveredAt: '',
  });
  const b = structuredClone(a);
  b.products[0].stock = 8; // só estoque → delta
  b.orders[0].status = 'Pronto'; // edição → patch
  b.customers.push({ id: 'c9', name: 'Novo', phone: '62999999999', createdAt: '2026-12-08' }); // novo → set
  const d = cloud.diffDB(a, b);
  const writes = cloud.diffToWrites(d);
  const byKind = (k) => writes.filter((w) => w.kind === k);
  assert.equal(byKind('set').length, 1);
  assert.equal(byKind('set')[0].id, 'c9');
  assert.equal(byKind('update').length, 1);
  assert.equal(byKind('update')[0].id, 'o1');
  assert.deepEqual(byKind('update')[0].data, { status: 'Pronto' });
  assert.equal(byKind('increment').length, 1);
  assert.equal(byKind('increment')[0].id, 'p1');
  assert.equal(byKind('increment')[0].field, 'stock');
  assert.equal(byKind('increment')[0].delta, -2);
  assert.equal(byKind('delete').length, 0);
});

// 18. Produto com estoque E outro campo alterados vai como patch (com o
// estoque junto) — o delta atômico só vale quando só o estoque mudou.
t('diff: produto com preço e estoque alterados vira patch, não delta', () => {
  const a = seedDB();
  a.products = [
    { id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 10, minStock: 2 },
  ];
  const b = structuredClone(a);
  b.products[0].stock = 9;
  b.products[0].price = 25;
  const d = cloud.diffDB(a, b);
  assert.equal(d.stockDeltas.length, 0);
  assert.equal(d.patches.length, 1);
  assert.deepEqual(d.patches[0].data, { price: 25, stock: 9 });
});

// 19. Fila offline persistida (Fase 2, item 2f): serializa e volta igual
// (ordem FIFO preservada); conteúdo inválido volta como fila vazia.
t('outbox: serialize/parse preserva a fila; inválido volta vazio', () => {
  const a = seedDB();
  const b = structuredClone(a);
  b.customers.push({ id: 'c1', name: 'Maria', phone: '62991282841', createdAt: '2026-12-08' });
  const d1 = cloud.diffDB(a, b);
  const c = structuredClone(b);
  c.products = [
    { id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 10, minStock: 2 },
  ];
  const d2 = structuredClone(c);
  d2.products[0].stock = 9;
  const diff2 = cloud.diffDB(c, d2);
  const raw = cloud.serializeOutbox([d1, diff2]);
  const back = cloud.parseOutbox(raw);
  assert.equal(back.length, 2);
  assert.equal(back[0].upserts[0].id, 'c1');
  assert.equal(back[1].stockDeltas[0].delta, -1);
  assert.equal(cloud.parseOutbox(null).length, 0);
  assert.equal(cloud.parseOutbox('').length, 0);
  assert.equal(cloud.parseOutbox('{json quebrado').length, 0);
  assert.equal(cloud.parseOutbox(JSON.stringify({ v: 99, diffs: [] })).length, 0);
  assert.equal(cloud.parseOutbox(JSON.stringify({ v: 1, diffs: 'não-é-lista' })).length, 0);
  assert.equal(cloud.parseOutbox(JSON.stringify({ v: 1, diffs: [{ upserts: [], deletes: [] }] }))[0].patches.length, 0);
  assert.equal(cloud.OUTBOX_STORAGE_KEY, 'kactus-pdv-outbox-v1');
});

// 20. diffIsEmpty conta patches e stockDeltas (não só upserts/deletes).
t('diffIsEmpty: falso com só patch ou só delta', () => {
  const a = seedDB();
  a.products = [
    { id: 'p1', name: 'Película', category: 'acessorio', cost: 8, price: 20, stock: 10, minStock: 2 },
  ];
  const b = structuredClone(a);
  b.products[0].stock = 9;
  assert.equal(cloud.diffIsEmpty(cloud.diffDB(a, b)), false);
  const c = structuredClone(a);
  c.products[0].price = 22;
  assert.equal(cloud.diffIsEmpty(cloud.diffDB(a, c)), false);
  assert.equal(cloud.diffIsEmpty(cloud.diffDB(a, structuredClone(a))), true);
});

// 21. Limpeza total: geração nova manda inteira (contadores zerados, sem
// máximo ressuscitar a numeração antiga); snapshot antigo é ignorado.
t('limpeza: geração nova zera contadores; geração antiga não volta', () => {
  const local = seedDB();
  local.nextOrderNumber = 1009;
  local.nextSaleNumber = 5006;
  local.customers = [{ id: 'c1', name: 'Teste', phone: '62990000000', createdAt: '2026-12-23' }];
  const remote = cloud.clearedDB(local, 1);
  const merged = cloud.applyRemoteDB(local, remote);
  assert.equal(merged.dataEpoch, 1);
  assert.equal(merged.nextOrderNumber, 1001);
  assert.equal(merged.nextSaleNumber, 5001);
  assert.equal(merged.customers.length, 0);
  assert.equal(merged.users.length, local.users.length);
  assert.deepEqual(merged.settings, local.settings);
  // Snapshot atrasado da geração antiga não desfaz a limpeza.
  const stale = cloud.applyRemoteDB(merged, local);
  assert.equal(stale.dataEpoch, 1);
  assert.equal(stale.nextOrderNumber, 1001);
  assert.equal(stale.customers.length, 0);
});

// 22. Diff carrega a geração; doc de dado sobe com dataEpoch e volta sem ele.
t('limpeza: diff e documentos carregam a geração dos dados', () => {
  const a = seedDB();
  a.dataEpoch = 2;
  const b = structuredClone(a);
  b.customers.push({ id: 'c9', name: 'Nova', phone: '62990000001', createdAt: '2026-12-26' });
  const d = cloud.diffDB(a, b);
  assert.equal(d.dataEpoch, 2);
  assert.equal(d.upserts[0].data.dataEpoch, 2);
  const docs = cloud.dbToDocs(b);
  assert.equal(docs.counters.dataEpoch, 2);
  const back = cloud.docsToDb(docs);
  assert.equal(back.dataEpoch, 2);
  assert.equal('dataEpoch' in back.customers[0], false);
  // Fila antiga sem geração parseia como geração 0 (descartável).
  const old = cloud.parseOutbox(JSON.stringify({ v: 1, diffs: [{ upserts: [], deletes: [] }] }));
  assert.equal(old[0].dataEpoch, 0);
});

console.log(`OK — ${n} grupos de asserções passaram.`);
