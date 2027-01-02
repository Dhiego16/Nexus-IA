// Menu remodelado (02/01/2027, escolha do Dhiego): PC compacto
// (opção 2) e celular com barrinha flutuante + “Mais”. Cada login
// só vê as abas do seu acesso, sem perder nenhuma função.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const out = join(tmpdir(), 'kactus-menu-nav-test.mjs');
buildSync({ entryPoints: ['src/menuNav.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const menu = await import(out + '?v=' + Date.now());
const ids = (tabs) => tabs.map((t) => t.id);

// Dono: sem Venda (pos) nem Venda de aparelho (devices), pedido do
// Dhiego em 02/01/2027; celular Painel/OS/Caixa/Receber + Mais.
assert.deepEqual(ids(menu.visibleTabsForRole('admin')), [
  'orders', 'customers', 'compat', 'stock', 'subscriptions',
  'dashboard', 'cash', 'receivables', 'nfse', 'notices',
], 'Dono na ordem agrupada atendimento, loja, financeira, sistema');
let bottom = menu.bottomTabsForRole('admin');
assert.deepEqual(ids(bottom.main), ['dashboard', 'orders', 'cash', 'receivables']);
assert.deepEqual(ids(bottom.more), [
  'customers', 'compat', 'stock', 'subscriptions', 'nfse', 'notices',
], 'Mais do Dono na ordem agrupada, sem Venda nem Aparelho');
assert.ok(ids(menu.visibleTabsForRole('caixa')).includes('pos'), 'atendente continua com Venda');
assert.ok(ids(menu.visibleTabsForRole('caixa')).includes('devices'), 'atendente continua com Venda de aparelho');

// Atendente: sem Painel; OS/PDV/Caixa/Aparelho na barrinha e
// Configurações (notices) acessível pelo Mais.
assert.ok(!ids(menu.visibleTabsForRole('caixa')).includes('dashboard'));
bottom = menu.bottomTabsForRole('caixa');
assert.deepEqual(ids(bottom.main), ['orders', 'pos', 'cash', 'devices']);
assert.ok(ids(bottom.more).includes('notices'), 'Configurações da atendente no Mais');
assert.deepEqual(ids(menu.visibleTabsForRole('caixa')), [
  'orders', 'pos', 'devices', 'customers', 'compat', 'stock',
  'subscriptions', 'cash', 'receivables', 'nfse', 'notices',
], 'atendente na ordem agrupada, Venda e Aparelho no atendimento');
assert.deepEqual(ids(bottom.more), [
  'customers', 'compat', 'stock', 'subscriptions', 'receivables', 'nfse', 'notices',
], 'Mais da atendente na ordem agrupada');
assert.ok(ids(bottom.more).includes('nfse') && ids(bottom.more).includes('subscriptions'));

// Técnico: só OS, Compatibilidade e Configurações, todas na barrinha.
assert.deepEqual(ids(menu.visibleTabsForRole('tecnico')), ['orders', 'compat', 'notices']);
bottom = menu.bottomTabsForRole('tecnico');
assert.deepEqual(ids(bottom.main), ['orders', 'compat', 'notices']);
assert.deepEqual(bottom.more, []);

// Nome pequeno embaixo do ícone, sem confundir; completo na dica.
const byId = Object.fromEntries(menu.MENU_TABS.map((t) => [t.id, t]));
assert.equal(byId.devices.short, 'Aparelho');
assert.equal(byId.devices.label, 'Venda de aparelho');
assert.equal(byId.orders.short, 'OS');
assert.equal(byId.subscriptions.short, 'Assin.');
for (const t of menu.MENU_TABS) assert.ok(t.short.length <= 9, `nome curto cabe: ${t.short}`);

const app = fs.readFileSync('src/App.tsx', 'utf8');
assert.match(app, /visibleTabsForRole\(user\.role\)/, 'menu do PC por login');
assert.match(app, /bottomTabsForRole\(user\.role\)/, 'barrinha do celular por login');
assert.match(app, /title=\{tabLabelForRole\(t\.id, t\.label, user\.role\)\}/, 'nome completo ao passar o mouse');
assert.match(app, /<MenuIcon id=\{t\.id\} \/>/, 'ícone no menu do PC');
assert.match(app, /<MenuIcon id=\{t\.id\} size=\{22\} \/>/, 'ícone na barrinha do celular');
assert.match(app, /o\.status === 'Pronto'/, 'contador de OS prontas da amostra');
assert.match(app, /id === 'notices' && attendantNoticesRole\(user\.role\)/, 'selo de avisos pendentes só da atendente; Dono sem');
const notices = fs.readFileSync('src/components/Notifications.tsx', 'utf8');
assert.doesNotMatch(notices, /aviso aguardando envio|avisos aguardando envio/, 'sem linha de aguardando envio nas configurações do Dono');
assert.match(app, /'--nav-count': mainBottomTabs\.length \+ 1/, 'lente acompanha o nº de abas do login');

const icon = fs.readFileSync('src/components/MenuIcon.tsx', 'utf8');
for (const t of menu.MENU_TABS) assert.ok(icon.includes(`${t.id}:`), `ícone da aba ${t.id}`);

const css = fs.readFileSync('src/index.css', 'utf8');
assert.match(css, /\.sidebar \{\n  width: 96px;/, 'barrinha compacta de 96px no PC');
assert.match(css, /bottom: calc\(16px \+ env\(safe-area-inset-bottom\)\)/, 'barra do celular respeita a área segura');
assert.match(css, /calc\(144px \+ env\(safe-area-inset-bottom\)\)/, 'respiro no fim das telas do celular');
assert.match(css, /var\(--nav-count, 5\)/, 'lente usa a contagem de abas do login');

assert.match(app, /menu-sep/, 'espacinho entre grupos no PC');
assert.match(app, /menu-sep-more/, 'espacinho entre grupos no Mais do celular');
assert.match(css, /\.sidebar \{\n  width: 96px;/, 'barrinha não alargou');
console.log('menuNav ok');
