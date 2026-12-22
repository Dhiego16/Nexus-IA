// Regressão da sincronização em tempo real (relato 22/12/2026: técnico
// mudava pelo celular e no PC não mudava nem chegava aviso).
// Roda com: node tests/syncRealtime.mjs
import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const orders = readFileSync('src/components/Orders.tsx', 'utf8');
const cloud = readFileSync('src/cloud.ts', 'utf8');
const app = readFileSync('src/App.tsx', 'utf8');

// 1. Aviso interno nasce mesmo sem telefone do cliente (telefone só
//    afeta o envio no WhatsApp, não a criação/sincronização do aviso).
assert.ok(!orders.includes('if (!phone) return;'), 'notify não pode barrar sem telefone');
assert.ok(orders.includes('aviso interno nasce SEMPRE'), 'comentário da regra presente');

// 2. Toast chega para atendente/dono mesmo com aviso sem telefone, e
//    nunca para quem fez a mudança.
const out = join(tmpdir(), 'kactus-sync-realtime-test.mjs');
buildSync({ entryPoints: ['src/statusToast.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const t = await import(out + '?v=' + Date.now());
const avisoSemTelefone = {
  id: 'n-sem-fone', orderId: 'o1', orderNumber: 1001, phone: '',
  message: 'status mudou', status: 'pendente',
  createdAt: new Date().toISOString(),
  createdBy: { id: 'u-tecnico', name: 'Técnico' },
};
assert.equal(t.pickNewToasts([], [avisoSemTelefone], new Set(), 'u-caixa', 'caixa').toasts.length, 1, 'atendente recebe');
assert.equal(t.pickNewToasts([], [avisoSemTelefone], new Set(), 'u-admin', 'admin').toasts.length, 1, 'dono recebe');
assert.equal(t.pickNewToasts([], [avisoSemTelefone], new Set(), 'u-tecnico', 'tecnico').toasts.length, 0, 'quem fez não recebe');

// 3. Detalhe da OS a partir da OS atual do banco (ao vivo), não da foto.
assert.ok(orders.includes('const selectedLive = selected ? db.orders.find'), 'detalhe usa OS ao vivo');
assert.ok(orders.includes('order={selectedLive}'), 'OrderDetail recebe OS ao vivo');
assert.ok(orders.includes('prevOrderRef'), 'campos do detalhe acompanham mudança remota');

// 4. Nuvem se recupera: cache persistente falhando cai para instância
//    padrão, listener que cai se reinscreve e o App tenta de novo.
assert.ok(cloud.includes('getFirestore(app)'), 'reserva sem cache persistente');
assert.ok(cloud.includes('listenerTimers'), 'listener reinscreve com espera');
assert.ok(app.includes('startCloud(attempt + 1)'), 'App tenta iniciar a nuvem de novo');
assert.ok(app.includes('Sincronização com problema neste aparelho'), 'estado visível na tela');

// 5. Duas sessões (lógica): técnico muda status e gera aviso sem
//    telefone; o diff sobe, o aparelho do atendente recebe o DB remoto
//    e o toast dispara lá — sem disparar no aparelho do técnico.
const outSync = join(tmpdir(), 'kactus-sync-realtime-cloudsync.mjs');
buildSync({ entryPoints: ['src/cloudSync.ts'], bundle: true, format: 'esm', platform: 'node', outfile: outSync });
const cs = await import(outSync + '?v=' + Date.now());
const { seedDB } = await import(
  (() => {
    const o = join(tmpdir(), 'kactus-sync-realtime-store.mjs');
    buildSync({ entryPoints: ['src/store.ts'], bundle: true, format: 'esm', platform: 'node', outfile: o });
    return o + '?v=' + Date.now();
  })()
);
const sessaoTecnico = seedDB();
sessaoTecnico.customers.push({ id: 'c-teste', name: 'Cliente Teste', phone: '', createdAt: new Date().toISOString() });
sessaoTecnico.orders.push({
  id: 'o-teste', number: 9999, customerId: 'c-teste', technicianId: 'u-tecnico',
  deviceBrand: 'Teste', deviceModel: 'Sync', imei: '', devicePassword: '',
  defect: 'teste de sincronização', diagnosis: '', serviceDone: '', priority: 'Normal',
  status: 'Pronto', expectedDate: '', laborCost: 0, discount: 0, parts: [],
  paid: false, paymentMethod: '', internalNotes: '',
  createdAt: new Date().toISOString(), deliveredAt: '',
});
sessaoTecnico.notifications.unshift({ ...avisoSemTelefone, id: 'n-teste', orderId: 'o-teste', orderNumber: 9999 });
// O que sobe para a nuvem e desce no outro aparelho:
const recebidoNoAtendente = cs.docsToDb(cs.dbToDocs(sessaoTecnico));
assert.equal(recebidoNoAtendente.orders.find((o) => o.id === 'o-teste')?.status, 'Pronto', 'status chegou no outro aparelho');
assert.equal(recebidoNoAtendente.notifications.length, 1, 'aviso chegou no outro aparelho');
assert.equal(
  t.pickNewToasts([], recebidoNoAtendente.notifications, new Set(), 'u-caixa', 'caixa').toasts.length,
  1,
  'toast dispara no atendente',
);
assert.equal(
  t.pickNewToasts([], recebidoNoAtendente.notifications, new Set(), 'u-tecnico', 'tecnico').toasts.length,
  0,
  'toast não dispara em quem fez',
);

console.log('syncRealtime: ok');
