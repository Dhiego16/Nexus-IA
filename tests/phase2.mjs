// Testes da Fase 2 — bugs de lógica do PDV (caixa em dinheiro, duas OS no
// carrinho, cliente órfão, venda acima do estoque). A lógica de componentes
// (Pos/Orders/CashRegister) vive em funções puras em store.ts para poder
// ser testada aqui sem navegador; o sync (2e/2f) é testado em
// tests/cloudSync.mjs.
// Roda com: node tests/phase2.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-phase2-test.mjs');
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
const t = (name, fn) => { n += 1; fn(); console.log(`ok ${n} — ${name}`); };

// ---- 2a. Caixa do dia: saldo esperado só em dinheiro ----

t('2a: Pix e cartão não entram no saldo esperado', () => {
  const sales = [
    { total: 200, paymentMethod: 'Dinheiro' },
    { total: 150, paymentMethod: 'Pix' },
    { total: 50, paymentMethod: 'Cartão de crédito' },
  ];
  const expenses = [
    { amount: 30, kind: 'despesa' },
    { amount: 20, kind: 'sangria' },
    { amount: 50, kind: 'suprimento' },
  ];
  // Abertura 100 + dinheiro 200 + suprimento 50 − despesa 30 − sangria 20 = 300.
  // Antes somava TODAS as vendas (200+150+50) e o esperado dava 500.
  assert.equal(store.expectedCashBalance(100, sales, expenses), 300);
  assert.equal(store.cashSalesTotal(sales), 200);
  assert.equal(store.nonCashSalesTotal(sales), 200);
});

t('2a: sem venda em dinheiro, só abertura + suprimento − saídas', () => {
  const sales = [{ total: 100, paymentMethod: 'Pix' }];
  const expenses = [
    { amount: 5, kind: 'despesa' },
    { amount: 10, kind: 'suprimento' },
  ];
  assert.equal(store.expectedCashBalance(50, sales, expenses), 55);
  assert.equal(store.cashSalesTotal(sales), 0);
  assert.equal(store.nonCashSalesTotal(sales), 100);
});

t('2a: caixa vazio (sem vendas, sem saídas) = abertura', () => {
  assert.equal(store.expectedCashBalance(80, [], []), 80);
  assert.equal(store.isCashPayment('Dinheiro'), true);
  assert.equal(store.isCashPayment('Pix'), false);
});

// ---- 2b. Duas OS no mesmo carrinho ----

t('2b: collectSaleOrderIds junta as OS sem repetir, na ordem', () => {
  const items = [
    { productId: null, name: 'OS #1001 — mão de obra', price: 100, qty: 1, orderId: 'o1' },
    { productId: null, name: 'Tela (peça da OS #1001)', price: 90, qty: 1, orderId: 'o1' },
    { productId: null, name: 'OS #1002 — mão de obra', price: 80, qty: 1, orderId: 'o2' },
    { productId: 'p1', name: 'Película', price: 20, qty: 1 },
  ];
  assert.deepEqual(store.collectSaleOrderIds(items), ['o1', 'o2']);
  assert.deepEqual(store.collectSaleOrderIds([{ name: 'x', qty: 1 }]), []);
});

t('2b: saleOrderIds prefere a lista; sem lista, usa orderId', () => {
  assert.deepEqual(store.saleOrderIds({ orderId: 'o1', orderIds: ['o1', 'o2'] }), ['o1', 'o2']);
  assert.deepEqual(store.saleOrderIds({ orderId: 'o1' }), ['o1']);
  assert.deepEqual(store.saleOrderIds({ orderId: null, orderIds: [] }), []);
  assert.deepEqual(store.saleOrderIds({ orderId: null }), []);
});

t('2b: saleOrderNumbers resolve os números para o cupom', () => {
  const orders = [
    { id: 'o1', number: 1001 },
    { id: 'o2', number: 1002 },
  ];
  assert.deepEqual(
    store.saleOrderNumbers({ orderId: 'o1', orderIds: ['o1', 'o2'] }, orders),
    [1001, 1002],
  );
  // Id desconhecido (OS apagada) some do cupom em vez de quebrar.
  assert.deepEqual(
    store.saleOrderNumbers({ orderId: 'oX', orderIds: ['oX', 'o2'] }, orders),
    [1002],
  );
});

t('2b: normalizeDB migra orderId número-string para id', () => {
  const db = store.seedDB();
  db.orders.push(
    { id: 'o1', number: 1001, customerId: 'c1' },
    { id: 'o2', number: 1002, customerId: 'c2' },
  );
  db.sales.push(
    // Venda antiga: orderId era o NÚMERO como string.
    { id: 's1', number: 5001, orderId: '1001', items: [], total: 100 },
    // Número sem OS correspondente: perde o vínculo, a venda continua.
    { id: 's2', number: 5002, orderId: '9999', items: [], total: 50 },
    // Venda nova: lista preservada na ordem.
    { id: 's3', number: 5003, orderId: 'o2', orderIds: ['o2', 'o1'], items: [], total: 180 },
    // Sem OS: fica null/[].
    { id: 's4', number: 5004, orderId: null, items: [], total: 20 },
  );
  const back = store.normalizeDB(db);
  assert.equal(back.sales[0].orderId, 'o1');
  assert.deepEqual(back.sales[0].orderIds, ['o1']);
  assert.equal(back.sales[1].orderId, null);
  assert.deepEqual(back.sales[1].orderIds, []);
  assert.equal(back.sales[2].orderId, 'o2');
  assert.deepEqual(back.sales[2].orderIds, ['o2', 'o1']);
  assert.equal(back.sales[3].orderId, null);
  assert.deepEqual(back.sales[3].orderIds, []);
});

// ---- 2c. Cliente duplicado/órfão: validar antes de criar ----

t('2c: marca/modelo/defeito falham antes do cliente novo', () => {
  // Sem marca E sem nome do cliente novo: o erro tem que ser o do aparelho
  // (antes o cliente era criado primeiro e ficava órfão).
  assert.equal(
    store.validateOrderForm({ brand: '', model: 'A14', defect: 'Tela', customerId: '__new__', newName: '', newPhone: '' }),
    'Informe marca, modelo e defeito do aparelho.',
  );
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: '', defect: '', customerId: '__new__', newName: 'Maria', newPhone: '62999999999' }),
    'Informe marca, modelo e defeito do aparelho.',
  );
});

t('2c: aparelho ok, cliente novo incompleto → erro do cliente', () => {
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: 'A14', defect: 'Tela', customerId: '__new__', newName: '', newPhone: '' }),
    'Informe nome e telefone do cliente.',
  );
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: 'A14', defect: 'Tela', customerId: '__new__', newName: 'Maria', newPhone: '' }),
    'Informe nome e telefone do cliente.',
  );
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: 'A14', defect: 'Tela', customerId: '__new__', newName: 'Maria', newPhone: '62999999999' }),
    null,
  );
});

t('2c: cliente existente ou nenhum selecionado', () => {
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: 'A14', defect: 'Tela', customerId: 'c1', newName: '', newPhone: '' }),
    null,
  );
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: 'A14', defect: '', customerId: 'c1', newName: '', newPhone: '' }),
    'Informe marca, modelo e defeito do aparelho.',
  );
  assert.equal(
    store.validateOrderForm({ brand: 'Samsung', model: 'A14', defect: 'Tela', customerId: '', newName: '', newPhone: '' }),
    'Selecione ou cadastre um cliente.',
  );
});

// ---- 2d. Venda acima do estoque ----

t('2d: estoque suficiente (inclusive exato) não bloqueia', () => {
  const products = [{ id: 'p1', name: 'Película', stock: 2 }];
  assert.equal(store.cartStockProblem([{ productId: 'p1', name: 'Película', qty: 2 }], products), null);
  assert.equal(store.cartStockProblem([{ productId: 'p1', name: 'Película', qty: 1 }], products), null);
  assert.equal(store.cartStockProblem([], products), null);
});

t('2d: acima do estoque retorna disponível e necessário', () => {
  const products = [{ id: 'p1', name: 'Película', stock: 1 }];
  const problem = store.cartStockProblem([{ productId: 'p1', name: 'Película', qty: 3 }], products);
  assert.equal(problem.productId, 'p1');
  assert.equal(problem.name, 'Película');
  assert.equal(problem.available, 1);
  assert.equal(problem.needed, 3);
});

t('2d: mesmo produto duas vezes no carrinho soma as quantidades', () => {
  const products = [{ id: 'p1', name: 'Película', stock: 3 }];
  const items = [
    { productId: 'p1', name: 'Película', qty: 2 },
    { productId: 'p1', name: 'Película', qty: 2 },
  ];
  const problem = store.cartStockProblem(items, products);
  assert.equal(problem.available, 3);
  assert.equal(problem.needed, 4);
});

t('2d: item avulso e peça de OS não têm estoque; produto removido trava', () => {
  const products = [{ id: 'p1', name: 'Película', stock: 5 }];
  // productId null (avulso e peças de OS) é ignorado.
  assert.equal(store.cartStockProblem([
    { productId: null, name: 'Item avulso', qty: 10 },
    { productId: null, name: 'Tela (peça da OS #1001)', qty: 2 },
    { productId: 'p1', name: 'Película', qty: 1 },
  ], products), null);
  // Produto que não existe mais no estoque: disponível 0.
  const problem = store.cartStockProblem([{ productId: 'p9', name: 'Sumido', qty: 1 }], products);
  assert.equal(problem.productId, 'p9');
  assert.equal(problem.available, 0);
  assert.equal(problem.needed, 1);
});

console.log(`OK — ${n} grupos de asserções passaram.`);
