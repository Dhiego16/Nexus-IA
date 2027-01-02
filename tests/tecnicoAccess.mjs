// Acesso do Técnico (31/12/2026): só OS, Compatibilidade e
// Configurações básicas (trocar a própria senha), na tela e no servidor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSync } from 'esbuild';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const out = join(tmpdir(), 'kactus-role-access-test.mjs');
buildSync({ entryPoints: ['src/roleAccess.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out });
const ra = await import(out + '?v=' + Date.now());
assert.deepEqual([...ra.TECNICO_TABS], ['orders', 'compat', 'notices']);
for (const t of ['orders', 'compat', 'notices']) {
  assert.equal(ra.tabAllowedForRole(t, 'tecnico'), true, `técnico vê ${t}`);
}
for (const t of ['dashboard', 'pos', 'cash', 'stock', 'customers', 'subscriptions', 'devices', 'receivables', 'nfse']) {
  assert.equal(ra.tabAllowedForRole(t, 'tecnico'), false, `técnico não vê ${t}`);
  assert.equal(ra.tabAllowedForRole(t, 'admin'), !['pos', 'devices'].includes(t), `Dono sem Venda/Aparelho: ${t}`);
  assert.equal(ra.tabAllowedForRole(t, 'caixa'), true);
}
assert.equal(ra.tabLabelForRole('notices', 'Avisos e configurações', 'tecnico'), 'Configurações');
assert.equal(ra.tabLabelForRole('notices', 'Avisos e configurações', 'caixa'), 'Avisos pendentes'); // atendente vê pendentes (02/01/2027)
assert.equal(ra.shortTabLabelForRole('notices', 'Avisos', 'tecnico'), 'Config.');

const app = fs.readFileSync('src/App.tsx', 'utf8');
assert.match(fs.readFileSync('src/menuNav.ts', 'utf8'), /\{ id: 'stock', label: 'Estoque', short: 'Estoque', roles: \['admin', 'caixa'\], group: 'loja' \}/, 'estoque fora do técnico');
assert.match(app, /settingsOnlyRole\(user\.role\) \? <TechnicianSettings/, 'técnico cai na configuração básica');
assert.match(app, /user\.role === 'caixa' && <StatusToasts/, 'toast de OS só da atendente (02/01/2027)');

const settings = fs.readFileSync('src/components/TechnicianSettings.tsx', 'utf8');
assert.match(settings, /Trocar minha senha/);
assert.match(settings, /currentPin/);
assert.doesNotMatch(settings, /Avisos de WhatsApp|Dados da loja|Mensagens automáticas|Equipe/);

const mig = fs.readFileSync('supabase/migrations/20261231000022_tecnico_acesso.sql', 'utf8');
for (const t of ['sales', 'expenses', 'cash_sessions', 'subscriptions']) {
  assert.ok(mig.includes(`'${t}'`), `migração fecha ${t}`);
}
assert.match(mig, /admin_caixa_select on public\.device_sales/);
assert.match(mig, /admin_caixa_select on public\.notifications/);
assert.match(mig, /only_admin_or_caixa: tecnico/);
assert.match(mig, /only_admin_or_caixa: tecnico_edita/);
assert.match(mig, /sync_changes_select/);
console.log('tecnicoAccess ok');
