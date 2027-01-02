// Testes da sincronização automática SHOficina → PDV (30/12/2026):
// baseline por hash, só novo/alterado entra, lançamento do PDV nunca é
// sobrescrito, divergência dos dois lados vira conflito visível, OS é
// histórico sem venda. Filtro do Dhiego: só clientes/OS de 2026 em
// diante e produto do pacote ignorado sempre.
import { buildSync } from 'esbuild';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

mkdirSync(tmpdir(), { recursive: true });
const out = join(tmpdir(), 'kactus-shoficina-sync-test.mjs');
buildSync({ entryPoints: ['src/shoficina.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const shof = await import(out + '?v=' + Date.now());

let n = 0;
const t = (name, fn) => { n += 1; fn(); console.log(`ok ${n} — ${name}`); };

const pacote = {
  formato: 'kactus-pdv-shoficina-v1',
  geradoEm: '2026-12-30',
  origem: 'teste',
  clientes: [
    { legacyId: '1', name: 'Cliente Um', phone: '62999998888', cpf: '12345678901', createdAt: '2026-01-10' },
    // Mesmo telefone sem o nono dígito: duplicado mesclado na importação.
    { legacyId: '2', name: 'Cliente Um (dup)', phone: '6299998888', cpf: '', createdAt: '2026-02-01' },
    { legacyId: '3', name: 'Sem Telefone', phone: '', cpf: '', createdAt: '' },
  ],
  produtos: [
    { legacyId: '10', name: 'Tela X', group: 'Peças', cost: 50, price: 150, stock: 3, minStock: 1, barcode: '' },
    { legacyId: '11', name: 'Serviço genérico', group: '', cost: 0, price: 30, stock: 4867, minStock: 0, barcode: '' },
  ],
  ordens: [
    {
      legacyId: '6001', legacyCustomerId: '2', entrada: '2026-03-01', saida: '2026-03-03',
      pronto: '', previsto: '', situacao: 'Equipamento entregue reparado',
      aparelho: 'Celular', marca: 'Marca', modelo: 'Modelo', serie: '', defeito: 'Não liga',
      laudo: '', obsServico: '',
      parts: [{ legacyProductId: '10', name: 'Tela X', price: 150, qty: 1 }],
      totalPecas: 240, totalMao: 0, totalOutros: 0, somaParts: 150,
    },
    {
      legacyId: '6002', legacyCustomerId: '1', entrada: '2026-12-20', saida: '',
      pronto: '', previsto: '', situacao: 'Aguardando autorização do orçamento',
      aparelho: '', marca: 'Marca', modelo: 'Outro', serie: '', defeito: 'Tela quebrada',
      laudo: '', obsServico: '', parts: [], totalPecas: 0, totalMao: 0, totalOutros: 0, somaParts: 0,
    },
    {
      legacyId: '6003', legacyCustomerId: '3', entrada: '2026-01-15', saida: '',
      pronto: '', previsto: '', situacao: 'Aguardando autorização do orçamento',
      aparelho: '', marca: '', modelo: '', serie: '', defeito: '', laudo: '', obsServico: '',
      parts: [], totalPecas: 100, totalMao: 0, totalOutros: 0, somaParts: 0,
    },
  ],
};

const opts = { today: '2026-12-30', nowISO: '2026-12-30T12:00:00.000Z' };
const clone = (x) => structuredClone(x);
// Base como ficou depois da importação manual de 29/12.
const base = shof.mergeShofImport(
  { customers: [], products: [], orders: [] },
  pacote,
  opts,
);
const primeira = shof.mergeShofSync(base, pacote, {}, opts);
const estado = primeira.novoEstado;

t('primeira sincronização sobre base já importada: 0 novos, 0 atualizados, 0 conflitos', () => {
  const st = primeira.stats;
  assert.equal(st.clientesNovos + st.produtosNovos + st.osNovas, 0);
  assert.equal(st.clientesAtualizados + st.produtosAtualizados + st.osAtualizadas, 0);
  assert.equal(st.conflitos, 0);
  assert.deepEqual(primeira.conflitos, []);
  // Nada muda nas coleções: só o baseline é gravado.
  assert.equal(JSON.stringify(primeira.customers), JSON.stringify(base.customers));
  assert.equal(JSON.stringify(primeira.products), JSON.stringify(base.products));
  // Produto do pacote é ignorado: nem entra, nem ganha baseline.
  assert.deepEqual(base.products, []);
  assert.ok(!estado['produto:10'] && !estado['produto:11']);
  assert.equal(JSON.stringify(primeira.orders), JSON.stringify(base.orders));
  for (const chave of ['cliente:1', 'cliente:2', 'cliente:3', 'os:6001', 'os:6002', 'os:6003']) {
    assert.ok(estado[chave]?.shof && estado[chave]?.pdv, `baseline de ${chave}`);
  }
});

t('segunda sincronização do mesmo pacote também é zero a zero', () => {
  const r = shof.mergeShofSync(primeira, pacote, estado, opts);
  assert.equal(r.stats.clientesNovos + r.stats.produtosNovos + r.stats.osNovas, 0);
  assert.equal(r.stats.clientesAtualizados + r.stats.produtosAtualizados + r.stats.osAtualizadas, 0);
  assert.equal(r.stats.conflitos, 0);
});

t('registro novo entra (cliente e OS ligada nele), produto é ignorado, sem gerar venda', () => {
  const p = clone(pacote);
  p.clientes.push({ legacyId: '4', name: 'Cliente Novo', phone: '62988887777', cpf: '', createdAt: '2026-12-30' });
  p.produtos.push({ legacyId: '13', name: 'Bateria Y', group: 'Peças', cost: 40, price: 120, stock: 5000, minStock: 2, barcode: '7890001' });
  p.ordens.push({
    legacyId: '6004', legacyCustomerId: '4', entrada: '2026-12-30', saida: '2026-12-30',
    pronto: '', previsto: '', situacao: 'Equipamento entregue reparado',
    aparelho: 'Celular', marca: 'Marca', modelo: 'Novo', serie: '', defeito: 'Bateria',
    laudo: '', obsServico: '',
    parts: [{ legacyProductId: '13', name: 'Bateria Y', price: 120, qty: 1 }],
    totalPecas: 120, totalMao: 0, totalOutros: 0, somaParts: 120,
  });
  const r = shof.mergeShofSync(base, p, estado, opts);
  assert.equal(r.stats.clientesNovos, 1);
  assert.equal(r.stats.produtosNovos, 0);
  assert.deepEqual(r.products, []);
  assert.equal(r.stats.osNovas, 1);
  assert.equal(r.stats.conflitos, 0);
  const os = r.orders.find((o) => o.legacyId === '6004');
  assert.equal(os.customerId, r.customers.find((c) => c.legacyId === '4').id);
  // Peça fica pelo nome, sem produto criado a partir do pacote.
  assert.equal(os.parts[0].productId, '');
  assert.equal(os.parts[0].name, 'Bateria Y');
  assert.equal(os.status, 'Entregue');
  // OS sincronizada é histórico: nenhuma venda/caixa é produzida.
  assert.ok(!('sales' in r) && !('cashSessions' in r));
  assert.deepEqual(r.stats.estoqueSuspeito, []);
  assert.ok(r.novoEstado['os:6004']);
});

t('alterado no SHOficina com PDV intacto atualiza; produto ignorado e campos só-do-PDV ficam', () => {
  const db = clone(base);
  const osBase = db.orders.find((o) => o.legacyId === '6001');
  osBase.photos = [{ id: 'f1', dataUrl: 'data:,', createdAt: '2026-12-01' }];
  osBase.technicianId = 'tec1';
  osBase.devicePassword = '1234';
  osBase.serviceDone = 'Troca feita aqui';
  osBase.priority = 'Alta';
  osBase.discount = 10;
  osBase.paymentMethod = 'pix';
  const p = clone(pacote);
  p.clientes[0].phone = '62977776666';
  p.produtos[0].price = 180;
  p.produtos[0].stock = 99; // produto/estoque do sistema antigo é ignorado
  p.ordens[0].defeito = 'Não liga e não carrega';
  const r = shof.mergeShofSync(db, p, estado, opts);
  assert.equal(r.stats.clientesAtualizados, 1);
  assert.equal(r.stats.produtosAtualizados, 0);
  assert.deepEqual(r.products, []);
  assert.equal(r.stats.osAtualizadas, 1);
  assert.equal(r.stats.conflitos, 0);
  assert.equal(r.customers.find((c) => c.legacyId === '1').phone, '62977776666');
  const os = r.orders.find((o) => o.legacyId === '6001');
  assert.equal(os.defect, 'Não liga e não carrega');
  assert.equal(os.photos.length, 1);
  assert.equal(os.technicianId, 'tec1');
  assert.equal(os.devicePassword, '1234');
  assert.equal(os.serviceDone, 'Troca feita aqui');
  assert.equal(os.priority, 'Alta');
  assert.equal(os.discount, 10);
  assert.equal(os.paymentMethod, 'pix');
  assert.equal(os.paid, true);
});

t('alterado nos dois lados vira conflito e o PDV é preservado', () => {
  const db = clone(base);
  db.customers.find((c) => c.legacyId === '1').name = 'Nome corrigido no PDV';
  db.orders.find((o) => o.legacyId === '6001').defect = 'Defeito corrigido no PDV';
  const p = clone(pacote);
  p.clientes[0].phone = '62977776666';
  p.produtos[0].price = 180;
  p.ordens[0].laudo = 'Laudo novo do sistema antigo';
  const r = shof.mergeShofSync(db, p, estado, opts);
  assert.equal(r.stats.conflitos, 2);
  assert.equal(r.stats.clientesAtualizados + r.stats.produtosAtualizados + r.stats.osAtualizadas, 0);
  assert.equal(r.customers.find((c) => c.legacyId === '1').name, 'Nome corrigido no PDV');
  assert.equal(r.customers.find((c) => c.legacyId === '1').phone, '62999998888');
  assert.equal(r.orders.find((o) => o.legacyId === '6001').defect, 'Defeito corrigido no PDV');
  // Conflito carrega os dois hashes para o programinha resolver 'pdv'.
  for (const c of r.conflitos) {
    assert.ok(c.chave && c.tipo && c.legacyId && c.rotulo && c.detalhe);
    assert.match(c.shofHash, /^[0-9a-f]+$/);
    assert.match(c.pdvHash, /^[0-9a-f]+$/);
    // Baseline do registro em conflito não é atualizado.
    assert.deepEqual(r.novoEstado[c.chave], estado[c.chave]);
  }
  // Resolução "manter o do PDV": baseline gravado com os hashes do
  // conflito aceita a divergência e o conflito some na próxima.
  const estadoResolvido = clone(r.novoEstado);
  for (const c of r.conflitos) estadoResolvido[c.chave] = { shof: c.shofHash, pdv: c.pdvHash };
  const depois = shof.mergeShofSync(r, p, estadoResolvido, opts);
  assert.equal(depois.stats.conflitos, 0);
  assert.equal(depois.customers.find((c) => c.legacyId === '1').name, 'Nome corrigido no PDV');
});

t('edição só no PDV com pacote igual é preservada, sem conflito', () => {
  const db = clone(base);
  db.customers.find((c) => c.legacyId === '1').name = 'Nome corrigido no PDV';
  db.orders.find((o) => o.legacyId === '6001').defect = 'Defeito corrigido no PDV';
  const r = shof.mergeShofSync(db, pacote, estado, opts);
  assert.equal(r.stats.conflitos, 0);
  assert.equal(r.stats.clientesAtualizados + r.stats.produtosAtualizados + r.stats.osAtualizadas, 0);
  assert.equal(r.customers.find((c) => c.legacyId === '1').name, 'Nome corrigido no PDV');
  assert.equal(r.orders.find((o) => o.legacyId === '6001').defect, 'Defeito corrigido no PDV');
});

t('sem baseline, divergente é conflito (primeira sincronização não sobrescreve)', () => {
  const db = clone(base);
  db.customers.find((c) => c.legacyId === '1').name = 'Nome corrigido no PDV';
  const r = shof.mergeShofSync(db, pacote, {}, opts);
  assert.equal(r.stats.conflitos, 1);
  assert.equal(r.conflitos[0].chave, 'cliente:1');
  assert.equal(r.customers.find((c) => c.legacyId === '1').name, 'Nome corrigido no PDV');
  assert.ok(!r.novoEstado['cliente:1']);
});

t('forcar (resolução "usar o do SHOficina") aplica mesmo divergente', () => {
  const db = clone(base);
  db.customers.find((c) => c.legacyId === '1').name = 'Nome corrigido no PDV';
  const p = clone(pacote);
  p.clientes[0].phone = '62977776666';
  p.produtos[0].price = 180;
  const r = shof.mergeShofSync(db, p, estado, {
    ...opts,
    // Forçar produto antigo também não traz produto de volta.
    forcar: new Set(['cliente:1', 'produto:10']),
  });
  assert.equal(r.stats.conflitos, 0);
  assert.equal(r.customers.find((c) => c.legacyId === '1').name, 'Cliente Um');
  assert.equal(r.customers.find((c) => c.legacyId === '1').phone, '62977776666');
  assert.deepEqual(r.products, []);
  // Depois de forçar, o baseline novo deixa a próxima sincronização limpa.
  const depois = shof.mergeShofSync(r, p, r.novoEstado, opts);
  assert.equal(depois.stats.conflitos, 0);
  assert.equal(depois.stats.clientesAtualizados + depois.stats.produtosAtualizados, 0);
});

t('registro que sumiu do pacote é ignorado, nunca apagado', () => {
  const p = clone(pacote);
  p.clientes = p.clientes.filter((c) => c.legacyId !== '3');
  p.ordens = p.ordens.filter((o) => o.legacyId !== '6003');
  const r = shof.mergeShofSync(base, p, estado, opts);
  assert.equal(r.customers.length, base.customers.length);
  assert.equal(r.orders.length, base.orders.length);
  assert.equal(r.stats.conflitos, 0);
  assert.ok(r.novoEstado['cliente:3'] && r.novoEstado['os:6003']);
});

t('cliente que já existia no PDV casa por telefone sem duplicar e ganha legacyId', () => {
  const db = {
    customers: [{ id: 'c1', name: 'Cliente Um', phone: '62999998888', cpf: '123.456.789-01', createdAt: '2026-01-01' }],
    products: [],
    orders: [],
  };
  const p = { ...clone(pacote), produtos: [], ordens: [] };
  p.clientes = [p.clientes[0]];
  const r = shof.mergeShofSync(db, p, {}, opts);
  assert.equal(r.customers.length, 1);
  assert.equal(r.customers[0].legacyId, '1');
  assert.equal(r.stats.conflitos, 0);
  assert.ok(r.novoEstado['cliente:1']);
});

t('OS aguardando autorização não muda de status só porque o tempo passou', () => {
  const r = shof.mergeShofSync(base, pacote, {}, { today: '2027-06-01', nowISO: '2027-06-01T12:00:00.000Z' });
  assert.equal(r.stats.conflitos, 0);
  assert.equal(r.stats.osAtualizadas, 0);
  assert.equal(r.orders.find((o) => o.legacyId === '6002').status, 'Aguard. aprovação');
});

t('OS que passa a Entregue no SHOficina vira paga; pago do PDV é preservado nos outros casos', () => {
  const p = clone(pacote);
  p.ordens[1].situacao = 'Equipamento entregue reparado';
  p.ordens[1].saida = '2026-12-30';
  const r = shof.mergeShofSync(base, p, estado, opts);
  const os = r.orders.find((o) => o.legacyId === '6002');
  assert.equal(os.status, 'Entregue');
  assert.equal(os.paid, true);
  assert.equal(os.deliveredAt, '2026-12-30T12:00:00');

  const db = clone(base);
  db.orders.find((o) => o.legacyId === '6001').paid = false;
  const p2 = clone(pacote);
  p2.ordens[0].defeito = 'Não liga e não carrega';
  const r2 = shof.mergeShofSync(db, p2, estado, opts);
  assert.equal(r2.orders.find((o) => o.legacyId === '6001').paid, false);
});

t('OS alterada acha cliente/produto já existentes mesmo se não vieram no pacote', () => {
  const db = clone(base);
  db.products.push({
    id: 'p10', name: 'Tela X', category: 'peca', cost: 50, price: 150,
    stock: 3, minStock: 1, barcode: '', legacyId: '10',
  });
  const p = clone(pacote);
  p.clientes = [];
  p.produtos = [];
  p.ordens = [p.ordens[0]];
  p.ordens[0].defeito = 'Não liga e não carrega';
  const r = shof.mergeShofSync(db, p, estado, opts);
  assert.equal(r.stats.osAtualizadas, 1);
  const os = r.orders.find((o) => o.legacyId === '6001');
  assert.equal(os.customerId, base.customers[0].id);
  assert.equal(os.parts[0].productId, 'p10');
});

t('filtro 2026 na sincronização: antigo não entra, não atualiza e não gera conflito', () => {
  const p = clone(pacote);
  p.clientes = [
    { legacyId: '20', name: 'Antigo Sem OS Nova', phone: '62911110000', cpf: '', createdAt: '2023-01-01' },
    { legacyId: '21', name: 'Antigo Com OS Nova', phone: '62922220000', cpf: '', createdAt: '2023-01-01' },
    { legacyId: '22', name: 'Novo Sem OS', phone: '62933330000', cpf: '', createdAt: '2026-06-01' },
  ];
  p.ordens = [
    { ...clone(pacote.ordens[0]), legacyId: '6020', legacyCustomerId: '20', entrada: '2025-12-31', saida: '2025-12-31', pronto: '' },
    { ...clone(pacote.ordens[0]), legacyId: '6021', legacyCustomerId: '21', entrada: '2026-01-01' },
    // OS 10524 (31/12/2026): fechada no SHOficina sem entrada legível
    // entra pela saída recente, senão some do PDV e da fila de notas.
    { ...clone(pacote.ordens[0]), legacyId: '10524', legacyCustomerId: '21', entrada: '', saida: '2026-12-31', situacao: 'Fechada' },
  ];
  const r = shof.mergeShofSync({ customers: [], products: [], orders: [] }, p, {}, opts);
  assert.deepEqual(r.customers.map((c) => c.legacyId).sort(), ['21', '22']);
  assert.deepEqual(r.orders.map((o) => o.legacyId), ['6021', '10524']);
  assert.deepEqual(r.products, []);
  assert.equal(r.stats.conflitos, 0);
  assert.ok(!r.novoEstado['cliente:20'] && !r.novoEstado['os:6020']);
  assert.ok(r.novoEstado['cliente:21'] && r.novoEstado['cliente:22'] && r.novoEstado['os:6021'] && r.novoEstado['os:10524']);

  // Registro antigo que já está no PDV (importação anterior) não é
  // atualizado nem vira conflito quando muda no sistema antigo.
  const db = clone(base);
  const pAntigo = clone(pacote);
  pAntigo.clientes[0].createdAt = '2024-01-01';
  pAntigo.clientes[0].phone = '62900001111';
  pAntigo.ordens = pAntigo.ordens.filter((o) => o.legacyCustomerId !== '1');
  const r2 = shof.mergeShofSync(db, pAntigo, estado, opts);
  assert.equal(r2.stats.clientesAtualizados, 0);
  assert.equal(r2.stats.conflitos, 0);
  assert.equal(r2.customers.find((c) => c.legacyId === '1').phone, '62999998888');
  // Baseline antigo fica guardado, intocado.
  assert.deepEqual(r2.novoEstado['cliente:1'], estado['cliente:1']);
});


t('data que volta do Supabase (ISO Z) não gera conflito falso em massa', () => {
  // Regressão 30/12/2026: construtor grava 2026-..T12:00:00 local e o
  // Supabase devolve timestamptz como ..T15:00:00.000Z — mesmo dia.
  // Comparar string crua deu conflito em 2.199 de 2.199 OS reais.
  const db = clone(base);
  for (const o of db.orders) {
    const iso = (v) => (v ? new Date(v + '-03:00').toISOString() : '');
    o.createdAt = iso(o.createdAt);
    o.deliveredAt = iso(o.deliveredAt);
  }
  const r = shof.mergeShofSync(db, clone(pacote), {}, opts);
  assert.equal(r.stats.conflitos, 0);
  assert.equal(r.stats.osAtualizadas, 0);
});


t('aparelho: entra uma vez, segunda sincronização 0 novos/0 conflitos, apagado não ressuscita', () => {
  const p = clone(pacote);
  p.aparelhos = [
    { legacyId: '101:2', legacyVendaId: '101', legacyCustomerId: '1', data: '2026-12-27', descricao: 'APARELHO A21S 64GB', imei: '222222222222222', imeiStatus: 'ok', valor: 499 },
    { legacyId: '102:3', legacyVendaId: '102', legacyCustomerId: '1', data: '2026-12-28', descricao: 'MOTO E7 64GB', imei: '', imeiStatus: 'invalido', valor: 450 },
  ];
  const r1 = shof.mergeShofSync(clone(base), p, estado, opts);
  assert.equal(r1.stats.aparelhosNovos, 2);
  assert.equal(r1.stats.aparelhosConferir, 1);
  assert.equal(r1.stats.conflitos, 0);
  // Data voltando do Supabase em ISO Z não vira conflito falso.
  const db2 = clone(r1);
  for (const d of db2.deviceSales) d.createdAt = new Date(d.createdAt + '-03:00').toISOString();
  const r2 = shof.mergeShofSync(db2, clone(p), r1.novoEstado, opts);
  assert.equal(r2.stats.aparelhosNovos, 0);
  assert.equal(r2.stats.aparelhosAtualizados, 0);
  assert.equal(r2.stats.conflitos, 0);
  assert.equal(r2.deviceSales.length, r1.deviceSales.length);
  // Apagado no PDV não ressuscita.
  const db3 = clone(r2);
  db3.deviceSales = db3.deviceSales.filter((d) => d.legacyId !== '101:2');
  const r3 = shof.mergeShofSync(db3, clone(p), r2.novoEstado, opts);
  assert.equal(r3.stats.aparelhosNovos, 0);
  assert.ok(!r3.deviceSales.some((d) => d.legacyId === '101:2'));
  // Mudança só no SHOficina aplica; dos dois lados conflita e PDV ganha.
  const p2 = clone(p); p2.aparelhos[0].valor = 449;
  const r4 = shof.mergeShofSync(clone(r2), p2, r2.novoEstado, opts);
  assert.equal(r4.stats.aparelhosAtualizados, 1);
  assert.equal(r4.deviceSales.find((d) => d.legacyId === '101:2').price, 449);
  const db5 = clone(r2);
  db5.deviceSales.find((d) => d.legacyId === '101:2').price = 399;
  const r5 = shof.mergeShofSync(db5, p2, r2.novoEstado, opts);
  assert.equal(r5.stats.conflitos, 1);
  assert.equal(r5.conflitos[0].tipo, 'aparelho');
  assert.equal(r5.deviceSales.find((d) => d.legacyId === '101:2').price, 399);
});

console.log(`\n${n} testes da sincronização do SHOficina verdes.`);

t('número livre de manual excluída: OS real do SHOficina entra mesmo com baseline (10544)', () => {
  // Caso 02/01/2027: 10544 foi teste manual excluído (número na fila
  // de livres) e a sincronização já tinha baseline da OS real, então
  // a trava anti-ressurreição pulava ela para sempre.
  const p = clone(pacote);
  p.ordens = [{ ...clone(pacote.ordens[0]), legacyId: '10544', legacyCustomerId: '1', entrada: '2027-01-02', saida: '' }];
  const estadoComBaseline = { ...estado, 'os:10544': { shof: 'x', pdv: 'y' } };
  // Sem número livre: continua sem ressuscitar.
  const sem = shof.mergeShofSync(clone(base), clone(p), estadoComBaseline, opts);
  assert.ok(!sem.orders.some((o) => o.number === 10544));
  // Com o número na fila de livres: importação vence e entra uma só.
  const com = shof.mergeShofSync(clone(base), clone(p), estadoComBaseline,
    { ...opts, numerosLivres: new Set([10544]) });
  assert.equal(com.orders.filter((o) => o.number === 10544).length, 1);
  assert.equal(com.orders.find((o) => o.number === 10544).legacyId, '10544');
  assert.equal(com.stats.osNovas, 1);
  assert.equal(com.stats.conflitos, 0);
});

t('número ocupado por OS manual: não duplica, conflita e não grava baseline', () => {
  const p = clone(pacote);
  p.ordens = [{ ...clone(pacote.ordens[0]), legacyId: '10544', legacyCustomerId: '1', entrada: '2027-01-02', saida: '' }];
  const db = clone(base);
  db.orders.push({ ...clone(base.orders[0]), id: 'manual-teste', number: 10544, legacyId: undefined });
  const r = shof.mergeShofSync(db, clone(p), estado, opts);
  assert.equal(r.orders.filter((o) => o.number === 10544).length, 1);
  assert.equal(r.orders.find((o) => o.number === 10544).id, 'manual-teste');
  assert.equal(r.stats.osNovas, 0);
  assert.equal(r.stats.conflitos, 1);
  assert.ok(!r.novoEstado['os:10544'], 'sem baseline: próxima passada tenta de novo');
  // Manual excluída (número livre): a real entra na passada seguinte.
  const db2 = clone(r);
  db2.orders = db2.orders.filter((o) => o.id !== 'manual-teste');
  const r2 = shof.mergeShofSync(db2, clone(p), r.novoEstado,
    { ...opts, numerosLivres: new Set([10544]) });
  assert.equal(r2.orders.filter((o) => o.number === 10544).length, 1);
  assert.equal(r2.orders.find((o) => o.number === 10544).legacyId, '10544');
});
