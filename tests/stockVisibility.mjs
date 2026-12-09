// Testes do estoque separado por perfil (filtro de visão, sem duplicar dados).
// Roda com: node tests/stockVisibility.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const out = join(tmpdir(), 'kactus-stockvisibility-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const store = await import(out + '?v=' + Date.now());

// localStorage falso (em memória) — o store.ts precisa dele no import.
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, v),
  removeItem: (k) => mem.delete(k),
};

// Produtos de exemplo: 2 peças (1 com estoque baixo) e 2 acessórios (1 baixo).
const products = [
  { id: 'p1', name: 'Tela A14', category: 'peca', cost: 100, price: 200, stock: 1, minStock: 2 },
  { id: 'p2', name: 'Bateria A14', category: 'peca', cost: 50, price: 120, stock: 5, minStock: 2 },
  { id: 'p3', name: 'Película 3D', category: 'acessorio', cost: 5, price: 25, stock: 0, minStock: 2 },
  { id: 'p4', name: 'Capinha', category: 'acessorio', cost: 8, price: 30, stock: 10, minStock: 2 },
];

// 1. Categorias visíveis por perfil
assert.deepEqual(store.visibleCategories('tecnico'), ['peca']);
assert.deepEqual(store.visibleCategories('caixa'), ['acessorio']);
assert.deepEqual(store.visibleCategories('admin'), ['peca', 'acessorio']);
assert.deepEqual(store.visibleCategories('outro'), ['peca', 'acessorio']);

// 2. Tipo travado ao cadastrar produto novo
assert.equal(store.lockedCategory('tecnico'), 'peca');
assert.equal(store.lockedCategory('caixa'), 'acessorio');
assert.equal(store.lockedCategory('admin'), null);

// 3. canSeeProduct: matriz perfil x categoria
assert.equal(store.canSeeProduct(products[0], 'tecnico'), true);
assert.equal(store.canSeeProduct(products[2], 'tecnico'), false);
assert.equal(store.canSeeProduct(products[0], 'caixa'), false);
assert.equal(store.canSeeProduct(products[2], 'caixa'), true);
assert.equal(store.canSeeProduct(products[0], 'admin'), true);
assert.equal(store.canSeeProduct(products[2], 'admin'), true);

// 4. Filtro de visão (aba Estoque / PDV): o que cada perfil vê na lista
const seen = (role) => products.filter((p) => store.canSeeProduct(p, role)).map((p) => p.id);
assert.deepEqual(seen('tecnico'), ['p1', 'p2']);
assert.deepEqual(seen('caixa'), ['p3', 'p4']);
assert.deepEqual(seen('admin'), ['p1', 'p2', 'p3', 'p4']);

// 5. Selo de estoque baixo conta só os itens visíveis para o perfil
const lowSeen = (role) => products.filter((p) => p.stock <= p.minStock && store.canSeeProduct(p, role)).length;
assert.equal(lowSeen('tecnico'), 1); // só a Tela A14
assert.equal(lowSeen('caixa'), 1); // só a Película 3D
assert.equal(lowSeen('admin'), 2);

// 6. O modelo não muda: filtrar não duplica nem remove produtos do banco
assert.equal(products.length, 4);
assert.equal(seen('tecnico').length + seen('caixa').length, 4);

console.log('stockVisibility: 6 grupos OK');
