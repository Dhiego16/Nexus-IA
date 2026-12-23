// Instalação como app com a logo oficial (pedido do Dhiego em 23/12/2026):
// manifest válido + ícones PNG 192/512/maskable + favicon/apple-touch-icon.
// Roda com: node tests/pwaManifest.mjs
import { readFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';

const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'));
assert.equal(manifest.name, "Kactu's Assistência Técnica — PDV");
assert.ok(manifest.short_name, 'short_name presente');
assert.equal(manifest.start_url, '/');
assert.equal(manifest.display, 'standalone');
assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);

function pngSize(path) {
  const buf = readFileSync(path);
  assert.equal(buf.subarray(1, 4).toString(), 'PNG', `${path} é PNG`);
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

const byPurpose = {};
for (const icon of manifest.icons) {
  const path = 'public' + icon.src;
  assert.ok(existsSync(path), `${path} existe`);
  const [w, h] = pngSize(path);
  assert.equal(icon.sizes, `${w}x${h}`, `${icon.src} declara o tamanho real`);
  assert.equal(icon.type, 'image/png');
  byPurpose[icon.purpose] = byPurpose[icon.purpose] || [];
  byPurpose[icon.purpose].push(w);
}
assert.ok(byPurpose.any.includes(192), 'ícone any 192');
assert.ok(byPurpose.any.includes(512), 'ícone any 512');
assert.ok(byPurpose.maskable.includes(512), 'ícone maskable 512');

assert.deepEqual(pngSize('public/icons/apple-touch-icon.png'), [180, 180]);
assert.deepEqual(pngSize('public/icons/favicon-32.png'), [32, 32]);

const html = readFileSync('index.html', 'utf8');
assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
assert.match(html, /rel="icon" type="image\/png" sizes="32x32" href="\/icons\/favicon-32\.png"/);
assert.match(html, /rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png"/);
assert.doesNotMatch(html, /data:image\/svg\+xml/, 'favicon genérico com a letra K saiu');

console.log('pwaManifest: ok');
