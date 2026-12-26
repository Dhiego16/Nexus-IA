// Testes do termo de garantia por categoria e do fim da mão de obra
// separada (25/12/2026): preço da peça/serviço já inclui mão de obra;
// OS antiga com laborCost mantém o total; termo especifica a perda de
// garantia de cada peça/serviço, bateria incluída (molhar ou inchar).
// Roda com: node tests/warrantyTerms.mjs  (ou: npm test)
import { buildSync } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

mkdirSync(tmpdir(), { recursive: true });
const out = join(tmpdir(), 'kactus-warranty-terms-test.mjs');
buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const store = await import(out + '?v=' + Date.now());

let n = 0;
const t = (name, fn) => { n += 1; fn(); console.log(`ok ${n} — ${name}`); };
const eq = assert.equal;
const deep = assert.deepEqual;

t('bateria: cláusula diz perde se molhar ou inchar', () => {
  const lines = store.warrantyTermLines(
    { defect: 'Bateria viciada', serviceDone: 'Troca de bateria', parts: [{ name: 'Bateria Samsung A14' }] },
    3, '25/03/2027',
  );
  assert.ok(lines.some((l) => l.includes('Bateria: perde a garantia se molhar ou inchar')));
  assert.ok(lines[0].includes('3 meses a partir da entrega, válida até 25/03/2027'));
  assert.ok(lines.some((l) => l.startsWith('Em todas as peças e serviços, perde a garantia')));
});

t('tela + bateria na mesma OS combinam sem repetir', () => {
  const cats = store.warrantyCategories({
    defect: '', serviceDone: 'Troca de tela e bateria',
    parts: [{ name: 'Tela A14' }, { name: 'Bateria A14' }],
  });
  deep(cats, ['tela', 'bateria']);
  const lines = store.warrantyTermLines(
    { defect: '', serviceDone: 'Troca de tela e bateria', parts: [{ name: 'Tela A14' }, { name: 'Bateria A14' }] }, 3,
  );
  eq(lines.filter((l) => l.startsWith('Tela:')).length, 1);
  eq(lines.filter((l) => l.startsWith('Bateria:')).length, 1);
});

t('serviço feito manda no termo, não o defeito relatado', () => {
  deep(
    store.warrantyCategories({ defect: 'Tela trincada', serviceDone: 'Troca de bateria', parts: [] }),
    ['bateria'],
  );
});

t('armadilhas de palavra: câmera frontal, placa de carga, power bank, telaio', () => {
  deep(store.warrantyCategories({ defect: '', serviceDone: '', parts: [{ name: 'Câmera frontal' }] }), ['camera']);
  deep(store.warrantyCategories({ defect: '', serviceDone: '', parts: [{ name: 'Placa de carga' }] }), ['conector']);
  deep(store.warrantyCategories({ defect: 'Power bank não carrega o celular', serviceDone: '', parts: [] }), ['geral']);
  deep(store.warrantyCategories({ defect: 'Telaio empenado', serviceDone: '', parts: [] }), ['geral']);
  deep(store.warrantyCategories({ defect: '', serviceDone: 'Limpeza de cache', parts: [] }), ['software']);
});

t('categorias: conector, placa, áudio, botões, software, limpeza', () => {
  deep(store.warrantyCategories({ serviceDone: 'Troca do conector de carga', parts: [] }), ['conector']);
  deep(store.warrantyCategories({ serviceDone: 'Reparo em placa mãe', parts: [] }), ['placa']);
  deep(store.warrantyCategories({ serviceDone: '', parts: [{ name: 'Alto-falante' }] }), ['audio']);
  deep(store.warrantyCategories({ serviceDone: 'Troca do botão power', parts: [] }), ['botoes']);
  deep(store.warrantyCategories({ serviceDone: 'Formatação', parts: [] }), ['software']);
  deep(store.warrantyCategories({ serviceDone: 'Desoxidação e limpeza interna', parts: [] }), ['limpeza']);
});

t('sem categoria reconhecida cai no termo geral com perda especificada', () => {
  const lines = store.warrantyTermLines({ defect: 'Não liga', serviceDone: '', parts: [] }, 3);
  assert.ok(lines.some((l) => l.includes('perde a garantia em caso de dano físico, líquido/oxidação ou mau uso')));
});

t('OS antiga com laborCost mantém o total; OS nova sem mão de obra fecha no item', () => {
  eq(store.orderTotal({ laborCost: 100, parts: [{ price: 200, qty: 1 }], discount: 20 }), 280);
  eq(store.orderTotal({ laborCost: 0, parts: [{ price: 300, qty: 1 }], discount: 0 }), 300);
  eq(store.orderTotal({ laborCost: 0, parts: [{ name: 'Formatação', price: 80, qty: 1 }], discount: 0 }), 80);
});

t('cobrar OS antiga fecha no mesmo total, sem item chamado mão de obra', () => {
  const items = store.orderChargeItems({
    id: 'o1', number: 1001, deviceBrand: 'Samsung', deviceModel: 'A14',
    laborCost: 100, parts: [{ name: 'Tela A14', price: 200, qty: 1 }],
  });
  eq(items.reduce((s, i) => s + i.price * i.qty, 0), 300);
  assert.ok(items.every((i) => !i.name.toLowerCase().includes('mão de obra')));
  assert.ok(items.every((i) => i.orderId === 'o1'));
});

t('cobrar OS nova só com serviço e OS vazia mantém o vínculo', () => {
  const nova = store.orderChargeItems({
    id: 'o2', number: 1002, deviceBrand: 'Apple', deviceModel: 'iPhone 11',
    laborCost: 0, parts: [{ name: 'Troca de bateria', price: 250, qty: 1 }],
  });
  eq(nova.length, 1);
  eq(nova[0].price, 250);
  const vazia = store.orderChargeItems({
    id: 'o3', number: 1003, deviceBrand: 'Xiaomi', deviceModel: 'Redmi',
    laborCost: 0, parts: [],
  });
  eq(vazia.length, 1);
  eq(vazia[0].orderId, 'o3');
  eq(vazia[0].price, 0);
});

t('normalizeDB preserva laborCost antigo e completa ausente com 0', () => {
  const db = store.normalizeDB({
    orders: [
      { id: 'a', number: 1, laborCost: 150, parts: [] },
      { id: 'b', number: 2, parts: [] },
    ],
  });
  eq(db.orders[0].laborCost, 150);
  eq(db.orders[1].laborCost, 0);
});

t('comissão continua sobre o serviço já lançado (sem regra nova)', () => {
  eq(store.orderCommission({ laborCost: 100 }, 0), 0);
  eq(store.orderCommission({ laborCost: 100 }, 20), 20);
  eq(store.orderCommission({ laborCost: 0 }, 20), 0);
});

t('CPF/CNPJ opcional: formata, valida dígito e vazio passa', () => {
  eq(store.formatCpfCnpj('52998224725'), '529.982.247-25');
  eq(store.formatCpfCnpj('11222333000181'), '11.222.333/0001-81');
  eq(store.formatCpfCnpj(''), '');
  eq(store.isValidCpfCnpj(''), true);
  eq(store.isValidCpfCnpj('529.982.247-25'), true);
  eq(store.isValidCpfCnpj('11.222.333/0001-81'), true);
  eq(store.isValidCpfCnpj('529.982.247-24'), false);
  eq(store.isValidCpfCnpj('111.111.111-11'), false);
  eq(store.isValidCpfCnpj('123'), false);
});

t('cliente antigo sem CPF carrega com campo vazio; com CPF preserva', () => {
  const db = store.normalizeDB({
    customers: [
      { id: 'a', name: 'Antigo', phone: '62999990000', createdAt: '2026-12-01' },
      { id: 'b', name: 'Novo', phone: '62999990001', cpf: '529.982.247-25', createdAt: '2026-12-25' },
    ],
  });
  eq(db.customers[0].cpf, '');
  eq(db.customers[1].cpf, '529.982.247-25');
});

t('nova OS com cliente novo: CPF inválido barra, vazio e válido passam', () => {
  const base = { brand: 'Samsung', model: 'A14', defect: 'Tela', customerId: '__new__', newName: 'Cliente', newPhone: '62999990000' };
  assert.ok(store.validateOrderForm({ ...base, newCpf: '123' }));
  eq(store.validateOrderForm({ ...base, newCpf: '' }), null);
  eq(store.validateOrderForm({ ...base, newCpf: '52998224725' }), null);
});

console.log(`\nwarrantyTerms: ${n} testes ok`);
