// NFS-e nacional (31/12/2026): configuração, separação peça x serviço,
// DPS assinada, cancelamento e endpoint com deps falsas. Sintético:
// nenhum certificado real, nenhuma rede, nenhuma nota de verdade.
import { buildSync } from 'esbuild';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import forge from 'node-forge';

const bundleDir = join(process.cwd(), 'node_modules', '.cache', 'kactus-tests');
mkdirSync(bundleDir, { recursive: true });
function bundle(entry, name) {
  const out = join(bundleDir, name);
  buildSync({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile: out, external: ['node-forge'] });
  return import(out + '?v=' + Date.now());
}
const front = await bundle('src/nfse.ts', 'nfse-front.mjs');
const server = await bundle('api/_lib/nfse.ts', 'nfse-server.mjs');
const handlerMod = await bundle('api/nfse.ts', 'nfse-handler.mjs');
const certMod = await bundle('api/_lib/nfseCertificate.ts', 'nfse-cert.mjs');
const supabaseMod = await bundle('api/_lib/supabase.ts', 'nfse-sb.mjs');

let n = 0;
const t = async (name, fn) => { await fn(); n += 1; console.log(`ok ${n} — ${name}`); };

const settings = {
  shopName: 'Loja Teste', address: 'Rua 1', phone: '', cnpj: '11.222.333/0001-81',
  warrantyMonths: 3, commissionPercent: 0, templates: {},
  fiscal: {
    ...front.defaultFiscalConfig(),
    enabled: true, regime: 'simples', totalTaxPercent: 6, accountantConfirmed: true,
  },
};

await t('configuração completa passa; sem conferência do Dono/regime/certificado trava', () => {
  assert.deepEqual(front.fiscalConfigMissing(settings), []);
  const semContador = { ...settings, fiscal: { ...settings.fiscal, accountantConfirmed: false } };
  assert.match(front.fiscalConfigMissing(semContador).join(' '), /confirmação do Dono/);
  const producao = { ...settings, fiscal: { ...settings.fiscal, environment: 'producao' } };
  assert.match(front.fiscalConfigMissing(producao).join(' '), /produção/);
  assert.equal(server.certificateInstalled({}), false);
  assert.equal(server.certificateFromEnv({}), null);
});

await t('padrões da nota real da loja, sem liberar produção', () => {
  const d = front.defaultFiscalConfig();
  assert.equal(d.enabled, false);
  assert.equal(d.environment, 'homologacao');
  assert.equal(d.accountantConfirmed, false);
  assert.equal(d.regime, 'simples');
  assert.equal(d.simplesCashBasis, true);
  assert.equal(d.nationalCode, '140201');
  assert.equal(d.municipalCode, '');
  assert.equal(d.issRate, 2.09);
  assert.equal(d.totalTaxPercent, 2.09);
  assert.equal(d.nbs, '120017000');
  assert.ok(d.series >= 1 && d.series <= 49999);
  // Configuração antiga não confirmada migra a sugestão errada.
  const antiga = front.normalizeFiscalConfig({ nationalCode: '140101', issRate: 3, regime: '', nbs: '' });
  assert.equal(antiga.nationalCode, '140201');
  assert.equal(antiga.issRate, 2.09);
  assert.equal(antiga.regime, 'simples');
  assert.equal(antiga.totalTaxPercent, 2.09);
  assert.equal(server.parseFiscalConfig({ totalTaxPercent: 0 }).totalTaxPercent, 2.09);
  assert.equal(front.normalizeFiscalConfig({ totalTaxPercent: 5 }).totalTaxPercent, 5);
  // Código municipal de 6 dígitos trava: na DPS são 3 ou branco.
  const mun = { ...settings, fiscal: { ...settings.fiscal, municipalCode: '140201' } };
  assert.match(front.fiscalConfigMissing(mun).join(' '), /3 dígitos/);
  assert.match(server.fiscalMissing(server.parseFiscalConfig(mun.fiscal), '11222333000181').join(' '), /3 dígitos/);
});

await t('peça do estoque fica fora; avulso e mão de obra são serviço', () => {
  const order = {
    id: 'o1', number: 1001, customerId: 'c1', deviceBrand: 'Samsung', deviceModel: 'A54',
    serviceDone: 'Troca de tela', defect: 'Tela quebrada', laborCost: 50, discount: 10,
    createdAt: '2026-12-01T12:00:00Z', deliveredAt: '2026-12-10T12:00:00Z',
    parts: [
      { productId: 'p1', name: 'Tela A54', price: 300, qty: 1 },
      { productId: 'avulso-1', name: 'Formatação', price: 80, qty: 1 },
    ],
  };
  const draft = front.nfseDraftFromOrder(order, { id: 'c1', name: 'Maria', phone: '', cpf: '' }, [{ id: 'p1' }]);
  assert.equal(draft.serviceAmount, 130);
  assert.equal(draft.partsAmount, 300);
  assert.equal(draft.hasStockParts, true);
  assert.match(front.nfseDraftError(draft), /nome.*CPF\/CNPJ|CPF\/CNPJ.*nome/);
  // Padrão SEM retenção (decisão do Dono 31/12/2026): CPF, CNPJ e
  // sem documento nascem não retidos; retenção só explícita na prévia.
  assert.equal(draft.issRetention, 1);
  assert.equal(front.nfseDraftFromOrder(order, { id: 'c1', name: 'Empresa', phone: '', cpf: '11222333000181' }, [{ id: 'p1' }]).issRetention, 1); // CNPJ: sem retenção
  assert.match(front.nfseDraftError({ ...draft, takerName: '', issRetention: 2 }), /Retenção do ISS pelo tomador exige/);
  assert.equal(front.nfseDraftError({ ...draft, takerName: '', issRetention: 1 }), null);
  // E0237: retenção exige endereço nacional completo do tomador.
  const comDoc = { ...draft, takerName: 'Maria', takerDoc: '52998224725', issRetention: 2 };
  assert.match(front.nfseDraftError(comDoc), /E0237/);
  assert.equal(front.nfseDraftError({
    ...comDoc, takerAddress: 'Rua 23, 130', takerDistrict: 'Conjunto Uirapuru', takerCep: '75261208',
  }), null);
  // E0244 (02/01/2027): tomador da prova com retenção tem CNPJ
  // real e município do cadastro (Brasília/DF), não fictício.
  const prova = front.NFSE_PROVA_RETENCAO_TOMADOR;
  assert.equal(prova.takerDoc, '00000000000191');
  assert.equal(prova.takerCityCode, '5300108');
  assert.equal(prova.takerCep, '70040912');
  assert.equal(front.nfseDraftError({ ...draft, ...prova, issRetention: 2 }), null);
  assert.match(front.nfseDraftError({ ...draft, serviceAmount: 0 }), /valor do serviço/);
  assert.match(front.nfseDraftError({ ...draft, takerDoc: '11111111111' }), /inválido/);
  // Competência = saída/entrega da OS, não o dia de lançar a nota.
  assert.equal(draft.competenceDate, '2026-12-10');
  assert.match(draft.description, /OS #1001.*OS aberta em 01\/12\/2026; serviço concluído\/entregue em 10\/12\/2026/);
  assert.equal(front.nfseCompetenceFromOrder({ ...order, deliveredAt: '', statusChangedAt: '2026-12-09T12:00:00Z' }), '2026-12-09');
  assert.match(front.nfseDraftError({ ...draft, takerName: '', competenceDate: '2999-01-01' }), /E0015|futura/);
  assert.match(front.nfseCompetenceWarning('2020-01-15') || '', /mês anterior.*DAS/);
});

function testCertificate() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 86400000);
  const attrs = [{ name: 'commonName', value: 'Loja Teste' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey),
    certificatePem: forge.pki.certificateToPem(cert),
  };
}

await t('DPS 1.02 monta na ordem, assina e compacta; cancelamento e101101', () => {
  const cfg = server.parseFiscalConfig(settings.fiscal);
  const inf = server.buildInfDps({
    environment: 'homologacao', cnpj: '11222333000181', series: 900, number: 7,
    issuedAt: '2026-12-31T12:00:00-03:00', competence: '2026-12-31', config: cfg,
    takerName: 'Maria & Filhos', takerDoc: '52998224725', issRetention: 1,
    description: 'Conserto <tela>', serviceAmount: 130, discount: 10,
  });
  assert.equal(inf.id.length, 45);
  assert.match(inf.xml, /<tpAmb>2<\/tpAmb>/);
  assert.match(inf.xml, /<finNFSe>0<\/finNFSe>/);
  assert.match(inf.xml, /<opSimpNac>3<\/opSimpNac><regApTribSN>1<\/regApTribSN>/);
  assert.match(inf.xml, /<cTribNac>140201<\/cTribNac>/);
  assert.match(inf.xml, /<cNBS>120017000<\/cNBS>/);
  assert.doesNotMatch(inf.xml, /<cTribMun>/);
  assert.match(inf.xml, /Maria &amp; Filhos/);
  assert.match(inf.xml, /<pTotTribSN>6\.00<\/pTotTribSN>/);
  assert.doesNotMatch(inf.xml, /<pAliq>/);
  assert.match(inf.xml, /<tpRetISSQN>1<\/tpRetISSQN>/);
  // Retenção pelo tomador (nota manual 11): pAliq obrigatória + contato/endereço.
  const retida = server.buildInfDps({
    environment: 'homologacao', cnpj: '11222333000181', series: 900, number: 9,
    issuedAt: '2026-12-31T12:00:00-03:00', competence: '2026-12-31', config: cfg,
    takerName: 'Cliente Teste', takerDoc: '52998224725', takerPhone: '62999998888',
    takerEmail: 'cliente@teste.com', takerAddress: 'Rua JC 8, SN', takerDistrict: 'Centro',
    takerCep: '75250335', takerCityCode: '5220454', issRetention: 2,
    description: 'Conserto', serviceAmount: 900, discount: 0,
  });
  assert.match(retida.xml, /<pAliq>2\.09<\/pAliq>/);
  // Ordem do XSD 1.02: tpRetISSQN antes de pAliq (invertida = E1235).
  assert.match(retida.xml, /<tribMun><tribISSQN>1<\/tribISSQN><tpRetISSQN>2<\/tpRetISSQN><pAliq>2\.09<\/pAliq><\/tribMun>/);
  // Sem informar retenção, o padrão da loja é NÃO retido (sem pAliq).
  const padrao = server.buildInfDps({
    environment: 'homologacao', cnpj: '11222333000181', series: 900, number: 10,
    issuedAt: '2026-12-31T12:00:00-03:00', competence: '2026-12-31', config: cfg,
    takerName: 'Cliente Teste', takerDoc: '52998224725',
    description: 'Conserto', serviceAmount: 300, discount: 0,
  });
  assert.match(padrao.xml, /<tpRetISSQN>1<\/tpRetISSQN>/);
  assert.doesNotMatch(padrao.xml, /<pAliq>/);
  assert.match(retida.xml, /<tpRetISSQN>2<\/tpRetISSQN>/);
  assert.match(retida.xml, /<end><endNac><cMun>5220454<\/cMun><CEP>75250335<\/CEP><\/endNac><xLgr>Rua JC 8<\/xLgr><nro>SN<\/nro><xBairro>Centro<\/xBairro><\/end>/);
  assert.match(retida.xml, /<fone>62999998888<\/fone><email>cliente@teste\.com<\/email>/);
  const signed = server.signEnveloped('DPS', inf, testCertificate());
  assert.match(signed, /^<\?xml version="1\.0" encoding="UTF-8"\?><DPS /);
  assert.match(signed, /<Signature xmlns="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#"><SignedInfo>/);
  assert.match(signed, /rsa-sha1/);
  assert.equal(server.gunzipB64(server.gzipB64(signed)), signed);

  const semTomador = server.buildInfDps({ environment: 'homologacao', cnpj: '11222333000181', series: 900, number: 8, issuedAt: '2026-12-31T12:00:00-03:00', competence: '2026-12-31', config: cfg, takerName: 'Maria', takerDoc: '', description: 'Conserto', serviceAmount: 100, discount: 0 });
  assert.doesNotMatch(semTomador.xml, /<toma>/);
  const cancel = server.buildCancelInf({
    environment: 'homologacao', cnpj: '11222333000181',
    accessKey: '5'.repeat(50), reasonCode: 2,
    reason: 'Serviço não prestado ao cliente', eventAt: '2026-12-31T13:00:00-03:00',
  });
  assert.match(cancel.xml, /<e101101>/);
  assert.match(cancel.xml, /<cMotivo>2<\/cMotivo>/);
});

await t('endpoint: técnico barrado, rascunho idempotente, sem certificado não emite', async () => {
  const users = {
    'u-admin': { id: 'u-admin', authUuid: '00000000-0000-4000-8000-000000000001', name: 'Dono', role: 'admin', active: true },
    'u-caixa': { id: 'u-caixa', authUuid: '00000000-0000-4000-8000-000000000002', name: 'Atendente', role: 'caixa', active: true },
    'u-tecnico': { id: 'u-tecnico', authUuid: '00000000-0000-4000-8000-000000000003', name: 'Técnico', role: 'tecnico', active: true },
  };
  const invoices = [];
  const deps = {
    jwtSecret: 'segredo-teste',
    async rpc(name, args) {
      if (name === 'auth_lookup_user_by_id') {
        const user = users[args.p_user_id];
        return user ? { user, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } } : null;
      }
      throw new Error(name);
    },
    async rest(path, init = {}) {
      if (path.startsWith('settings?')) return [{ cnpj: settings.cnpj, fiscal_config: settings.fiscal }];
      if (path.startsWith('orders?')) return [{ id: 'o1', number: 1001 }];
      if (path.startsWith('nfse_invoices?order_id=')) return invoices;
      if (path === 'nfse_invoices' && init.method === 'POST') {
        const row = {
          ...init.body, status: 'rascunho', dps_number: null, dps_id: '', access_key: '',
          nfse_number: '', dps_xml: '', nfse_xml: '', rejection: '', cancel_reason: '',
          created_at: '2026-12-31T12:00:00Z', updated_at: '2026-12-31T12:00:00Z', authorized_at: null,
        };
        invoices.push(row);
        return [row];
      }
      if (path.startsWith('nfse_invoices?id=') && init.method === 'PATCH') {
        const row = invoices[0];
        Object.assign(row, init.body);
        return [row];
      }
      throw new Error(path);
    },
  };
  const handler = handlerMod.createNfseHandler(deps, {});
  const call = async (user, body) => {
    const { token } = supabaseMod.signStaffJwt(deps, user, 1);
    let status = 0; let payload = null;
    await handler(
      { method: 'POST', headers: { authorization: `Bearer ${token}` }, body },
      { status(c) { status = c; return this; }, json(b) { payload = b; } },
    );
    return { status, payload };
  };
  const draft = {
    takerName: '', takerDoc: '', competenceDate: '2026-12-10', description: 'Conserto de celular',
    serviceAmount: 130, partsAmount: 300, discount: 0,
  };
  assert.equal((await call(users['u-tecnico'], { action: 'state', orderId: 'o1' })).status, 403);
  const first = await call(users['u-admin'], { action: 'draft', orderId: 'o1', draft });
  const second = await call(users['u-admin'], { action: 'draft', orderId: 'o1', draft });
  assert.equal(first.status, 200);
  assert.equal(first.payload.invoice.issRetention, 1); // sem documento: sem retenção
  assert.equal(first.payload.invoice.competenceDate, '2026-12-10'); // guardada no rascunho
  assert.equal(second.payload.invoice.id, first.payload.invoice.id);
  // CNPJ sem retenção é o padrão: atendente salva sem confirmação.
  const semRet = { ...draft, takerName: 'Empresa Prova', takerDoc: '11222333000181', issRetention: 1 };
  const caixa = await call(users['u-caixa'], { action: 'draft', orderId: 'o1', draft: semRet });
  assert.equal(caixa.status, 200);
  assert.equal(caixa.payload.invoice.issRetention, 1);
  // Sem o campo, servidor também nasce sem retenção.
  const semCampo = { ...semRet }; delete semCampo.issRetention;
  const padrao = await call(users['u-admin'], { action: 'draft', orderId: 'o1', draft: semCampo });
  assert.equal(padrao.payload.invoice.issRetention, 1);
  await call(users['u-admin'], { action: 'draft', orderId: 'o1', draft });
  assert.equal(invoices.length, 1);
  const emit = await call(users['u-admin'], {
    action: 'emit', orderId: 'o1',
    draft: { ...draft, takerName: 'Empresa Prova', takerDoc: '11222333000181', issRetention: 2 },
  });
  assert.equal(emit.status, 400);
  // Retenção sem endereço completo barra antes do certificado (E0237).
  assert.match(emit.payload.error, /E0237/);
  assert.equal(invoices[0].status, 'rascunho');
  // Nota presa em "enviando" (sem retenção guardada): a prévia da
  // tela com retenção não barra a consulta/reuso da mesma DPS.
  invoices[0].status = 'enviando';
  invoices[0].iss_retention = 1;
  invoices[0].dps_number = 9;
  const reuse = await call(users['u-admin'], {
    action: 'emit', orderId: 'o1',
    draft: { ...draft, takerName: 'Empresa Prova', takerDoc: '11222333000181', issRetention: 2 },
  });
  assert.doesNotMatch(String(reuse.payload.error || ''), /E0237/);
  assert.equal(invoices[0].iss_retention, 1); // guardada não muda
});


// --- Certificado A1 sintético: CA + folha e-CNPJ em .pfx ---
function makePfx({ cnpj = '11222333000181', cn = null, san = null, password = 'senha-teste', expired = false, selfSigned = false } = {}) {
  const caKeys = forge.pki.rsa.generateKeyPair(2048);
  const ca = forge.pki.createCertificate();
  ca.publicKey = caKeys.publicKey;
  ca.serialNumber = '0a';
  ca.validity.notBefore = new Date(Date.now() - 86400000);
  ca.validity.notAfter = new Date(Date.now() + 365 * 86400000);
  const caAttrs = [{ name: 'commonName', value: 'AC Teste RFB' }];
  ca.setSubject(caAttrs); ca.setIssuer(caAttrs);
  ca.setExtensions([{ name: 'basicConstraints', cA: true }]);
  ca.sign(caKeys.privateKey, forge.md.sha256.create());

  const keys = forge.pki.rsa.generateKeyPair(2048);
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = keys.publicKey;
  leaf.serialNumber = '0b';
  leaf.validity.notBefore = new Date(Date.now() - (expired ? 400 : 1) * 86400000);
  leaf.validity.notAfter = new Date(Date.now() + (expired ? -1 : 365) * 86400000);
  leaf.setSubject([{ name: 'commonName', value: cn || `LOJA TESTE LTDA:${cnpj}` }]);
  leaf.setIssuer(selfSigned ? [{ name: 'commonName', value: cn || `LOJA TESTE LTDA:${cnpj}` }] : caAttrs);
  if (san) {
    const asn1 = forge.asn1;
    const otherName = (oid, val) => asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
      asn1.create(asn1.Class.UNIVERSAL, asn1.Type.OID, false, asn1.oidToDer(oid).getBytes()),
      asn1.create(asn1.Class.CONTEXT_SPECIFIC, 0, true, [
        asn1.create(asn1.Class.UNIVERSAL, asn1.Type.UTF8, false, val),
      ]),
    ]);
    const seq = asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true,
      san.map(([oid, val]) => otherName(oid, val)));
    leaf.setExtensions([{ id: '2.5.29.17', value: asn1.toDer(seq).getBytes() }]);
  }
  leaf.sign(selfSigned ? keys.privateKey : caKeys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, selfSigned ? [leaf] : [leaf, ca], password, { algorithm: '3des' });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

await t('certificado: valida CNPJ/validade/cadeia/chave e criptografa sem vazar', () => {
  const env = { NFSE_CERT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };
  const pfx = makePfx();
  const ok = certMod.validateCertificate(pfx, 'senha-teste', '11222333000181');
  assert.equal(ok.ok, true);
  assert.equal(ok.info.cnpj, '11222333000181');
  assert.equal(ok.info.chainCount, 1);
  assert.match(certMod.validateCertificate(pfx, 'errada', '11222333000181').error, /senha incorreta/);
  const other = certMod.validateCertificate(makePfx({ cnpj: '12345678000195' }), 'senha-teste', '11222333000181');
  assert.match(other.error, /diferente do CNPJ da loja/);
  assert.match(other.error, /12\.\*\*\*\.\*\*\*\/0001-95/);
  assert.match(other.error, /11\.\*\*\*\.\*\*\*\/0001-81/);
  assert.equal(other.error.includes('12345678000195'), false);
  // e-CPF do responsável legal: sem declarar vínculo recusa explicando; declarando, aceita.
  const cpfPfx = makePfx({ cn: 'RESPONSAVEL TESTE:12345678909' });
  assert.match(certMod.validateCertificate(cpfPfx, 'senha-teste', '11222333000181').error, /e-CPF.*responsável legal/);
  const cpfOk = certMod.validateCertificate(cpfPfx, 'senha-teste', '11222333000181', new Date(), 'responsavel_legal');
  assert.equal(cpfOk.ok, true);
  assert.equal(cpfOk.info.holderKind, 'cpf');
  assert.equal(cpfOk.info.relationship, 'responsavel_legal');
  // Mesma raiz (filial) e procurador de outra empresa, com declaração.
  const branch = makePfx({ cnpj: '11222333000262' });
  assert.match(certMod.validateCertificate(branch, 'senha-teste', '11222333000181').error, /mesma raiz/);
  assert.equal(certMod.validateCertificate(branch, 'senha-teste', '11222333000181', new Date(), 'mesma_raiz').ok, true);
  assert.equal(certMod.validateCertificate(makePfx({ cnpj: '12345678000195' }), 'senha-teste', '11222333000181', new Date(), 'procurador').ok, true);
  assert.equal(certMod.validCnpj('28814302000112'), true);
  assert.equal(certMod.validCpf('12345678909'), true);
  // SAN OtherName ICP-Brasil: .3 é o CNPJ do titular; .4 (responsável) não vira titular.
  const sanPfx = makePfx({ cn: 'LOJA SEM DOC NO CN', san: [['2.16.76.1.3.3', '11222333000181'], ['2.16.76.1.3.4', '0101199012345678909']] });
  const sanOk = certMod.validateCertificate(sanPfx, 'senha-teste', '11222333000181');
  assert.equal(sanOk.ok, true);
  assert.equal(sanOk.info.holderKind, 'cnpj');
  // e-CPF pelo SAN .1 (nascimento + CPF).
  const sanCpf = makePfx({ cn: 'RESPONSAVEL SEM DOC', san: [['2.16.76.1.3.1', '0101199012345678909']] });
  assert.equal(certMod.validateCertificate(sanCpf, 'senha-teste', '11222333000181', new Date(), 'responsavel_legal').ok, true);
  assert.match(certMod.validateCertificate(makePfx({ expired: true }), 'senha-teste', '11222333000181').error, /venceu/);
  assert.match(certMod.validateCertificate(makePfx({ selfSigned: true }), 'senha-teste', '11222333000181').error, /autoassinado/);
  const cipher = certMod.encryptSecret(env, certMod.CERT_PFX_AAD, pfx);
  assert.ok(cipher && !cipher.includes(pfx.toString('base64').slice(0, 40)));
  assert.deepEqual(certMod.decryptSecret(env, certMod.CERT_PFX_AAD, cipher), pfx);
  assert.equal(certMod.decryptSecret(env, certMod.CERT_PASSWORD_AAD, cipher), null);
  assert.equal(certMod.encryptSecret({}, certMod.CERT_PFX_AAD, pfx), null);
  const pub = certMod.publicCertificate({ pfx_ciphertext: cipher, cnpj: '11222333000181', subject: 'LOJA', valid_to: ok.info.validTo });
  assert.equal(pub.cnpjMasked, '11.***.***/0001-81');
  assert.equal(JSON.stringify(pub).includes('ciphertext'), false);
});

await t('endpoint certificado: só Dono instala/troca/remove; guardado criptografado', async () => {
  const users = {
    'u-admin': { id: 'u-admin', authUuid: '00000000-0000-4000-8000-000000000001', name: 'Dono', role: 'admin', active: true },
    'u-caixa': { id: 'u-caixa', authUuid: '00000000-0000-4000-8000-000000000002', name: 'Atendente', role: 'caixa', active: true },
    'u-tecnico': { id: 'u-tecnico', authUuid: '00000000-0000-4000-8000-000000000003', name: 'Técnico', role: 'tecnico', active: true },
  };
  let certRow = null;
  const deps = {
    jwtSecret: 'segredo-teste',
    async rpc(name, args) {
      if (name === 'auth_lookup_user_by_id') {
        const user = users[args.p_user_id];
        return user ? { user, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } } : null;
      }
      throw new Error(name);
    },
    async rest(path, init = {}) {
      if (path.startsWith('settings?')) return [{ cnpj: settings.cnpj, fiscal_config: settings.fiscal }];
      if (path.startsWith('nfse_certificate?on_conflict=')) { certRow = { ...init.body }; return [certRow]; }
      if (path.startsWith('nfse_certificate?') && init.method === 'DELETE') { certRow = null; return null; }
      if (path.startsWith('nfse_certificate?')) return certRow ? [certRow] : [];
      if (path.startsWith('nfse_invoices?order_id=')) return [];
      throw new Error(path);
    },
  };
  const env = { NFSE_CERT_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64') };
  const handler = handlerMod.createNfseHandler(deps, env);
  const call = async (user, body) => {
    const { token } = supabaseMod.signStaffJwt(deps, user, 1);
    let status = 0; let payload = null;
    await handler(
      { method: 'POST', headers: { authorization: `Bearer ${token}` }, body },
      { status(c) { status = c; return this; }, json(b) { payload = b; } },
    );
    return { status, payload };
  };
  const pfx = makePfx();
  const install = { action: 'certInstall', pfxBase64: pfx.toString('base64'), password: 'senha-teste' };
  assert.equal((await call(users['u-caixa'], install)).status, 403);
  assert.equal((await call(users['u-tecnico'], install)).status, 403);
  assert.equal((await call(users['u-caixa'], { action: 'certState' })).status, 403);
  const wrong = await call(users['u-admin'], { ...install, password: 'errada' });
  assert.equal(wrong.status, 400);
  assert.equal(certRow, null);
  const ok = await call(users['u-admin'], install);
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.certificate.cnpjMasked, '11.***.***/0001-81');
  assert.ok(certRow.pfx_ciphertext.startsWith('v1.'));
  assert.equal(JSON.stringify(certRow).includes('senha-teste'), false);
  assert.equal(JSON.stringify(ok.payload).includes('ciphertext'), false);
  const state = await call(users['u-admin'], { action: 'certState' });
  assert.equal(state.payload.certificate.installed, true);
  assert.equal(state.payload.encryptionReady, true);
  const osState = await call(users['u-caixa'], { action: 'state', orderId: 'o1' });
  assert.equal(osState.payload.certificateInstalled, true);
  // Troca sem confirmação trava; com confirmação substitui.
  assert.equal((await call(users['u-admin'], install)).status, 409);
  assert.equal((await call(users['u-admin'], { ...install, confirmReplace: true })).status, 200);
  // Remoção exige confirmação e papel de Dono.
  assert.equal((await call(users['u-admin'], { action: 'certRemove' })).status, 400);
  assert.equal((await call(users['u-caixa'], { action: 'certRemove', confirm: true })).status, 403);
  assert.equal((await call(users['u-admin'], { action: 'certRemove', confirm: true })).status, 200);
  assert.equal(certRow, null);
  // Representante sem confirmação do vínculo não instala; com, instala.
  const cpfInstall = { action: 'certInstall', pfxBase64: makePfx({ cn: 'RESPONSAVEL TESTE:12345678909' }).toString('base64'), password: 'senha-teste', relationship: 'responsavel_legal' };
  assert.equal((await call(users['u-admin'], cpfInstall)).status, 400);
  const cpfOk2 = await call(users['u-admin'], { ...cpfInstall, confirmRelationship: true });
  assert.equal(cpfOk2.status, 200);
  assert.equal(cpfOk2.payload.certificate.holderKind, 'cpf');
  assert.equal(cpfOk2.payload.certificate.cnpjMasked, '***.***.789-09');
  assert.equal(certRow.relationship, 'responsavel_legal');
  assert.equal((await call(users['u-admin'], { action: 'certRemove', confirm: true })).status, 200);
  // Sem chave de criptografia no servidor, nada é guardado.
  const noKey = handlerMod.createNfseHandler(deps, {});
  const { token } = supabaseMod.signStaffJwt(deps, users['u-admin'], 1);
  let status = 0; let payload = null;
  await noKey(
    { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: install },
    { status(c) { status = c; return this; }, json(b) { payload = b; } },
  );
  assert.equal(status, 503);
  assert.match(payload.error, /chave de criptografia/);
  assert.equal(certRow, null);
});


await t('semiautomático: entregue+paga recente e SHOficina fechada no dia entra, histórico antigo não', () => {
  const base = { id: 'o9', number: 2001, customerId: 'c1', status: 'Entregue', paid: true,
    paymentMethod: 'Cartão de crédito',
    statusChangedAt: '2026-12-31T17:00:00.000Z', deliveredAt: '2026-12-31' };
  // Só cartão gera automático (31/12/2026): débito e dividido com
  // cartão entram; dinheiro, Pix e sem forma não — manual continua.
  assert.equal(front.nfseEligibleAuto({ ...base, paymentMethod: 'Cartão de débito' }), true);
  assert.equal(front.nfseEligibleAuto({ ...base, paymentMethod: 'Pix + Cartão de crédito' }), true);
  assert.equal(front.nfseEligibleAuto({ ...base, paymentMethod: 'Cartao' }), true);
  assert.equal(front.nfseEligibleAuto({ ...base, paymentMethod: 'Dinheiro' }), false);
  assert.equal(front.nfseEligibleAuto({ ...base, paymentMethod: 'Pix' }), false);
  assert.equal(front.nfseEligibleAuto({ ...base, paymentMethod: '' }), false);
  assert.equal(front.nfseEligibleManual({ ...base, paymentMethod: 'Dinheiro' }), true);
  assert.equal(front.nfseEligibleManual({ ...base, paymentMethod: 'Pix' }), true);
  assert.equal(front.nfseEligibleAuto(base), true);
  assert.equal(front.nfseEligibleAuto({ ...base, paid: false }), false);
  assert.equal(front.nfseEligibleAuto({ ...base, status: 'Pronto' }), false);
  assert.equal(front.nfseEligibleAuto({ ...base, statusChangedAt: '2026-12-30T17:00:00.000Z' }), false);
  // SHOficina fecha pelo dia (meio-dia local): OS de 31/12/2026 entra
  // mesmo com statusChangedAt antes das 13:33 da ativação.
  const shofHoje = { ...base, legacyId: '10543', statusChangedAt: '2026-12-31T15:00:00.000Z', deliveredAt: '2026-12-31T15:00:00.000Z' };
  assert.equal(front.nfseEligibleAuto(shofHoje), true);
  assert.equal(front.nfseRecentShofClosed(shofHoje), true);
  assert.equal(front.nfseEligibleAuto({ ...shofHoje, deliveredAt: '2026-12-30T15:00:00.000Z', statusChangedAt: '2026-12-30T15:00:00.000Z' }), false);
  assert.equal(front.nfseEligibleManual({ ...base, legacyId: 'shof-1' }), true);
  assert.equal(front.nfseEligibleManual({ ...base, status: 'Pronto' }), true);
  const invoices = [
    { id: 'i1', orderId: 'o9', environment: 'producao', status: 'rascunho' },
    { id: 'i2', orderId: 'ox', environment: 'producao', status: 'rejeitada' },
    { id: 'i3', orderId: 'oy', environment: 'homologacao', status: 'rascunho' },
  ];
  // Rascunho + rejeitada de produção = 2; OS o9 já tem nota, não soma de novo.
  assert.equal(front.nfsePendingCount([base], invoices, 'producao'), 2);
  assert.equal(front.nfsePendingCount([base], [], 'producao'), 1);
});

await t('fila de notas: emitir avança para a próxima pendente sem repetir', () => {
  const fila = ['o1', 'o2', 'o3'];
  assert.deepEqual(front.nfseQueueNav(fila, 'o1'),
    { position: 1, total: 3, previousOrderId: null, nextOrderId: 'o2' });
  assert.deepEqual(front.nfseQueueNav(fila, 'o2'),
    { position: 2, total: 3, previousOrderId: 'o1', nextOrderId: 'o3' });
  // Última da fila: sem próxima, a aba volta para a lista atualizada.
  assert.deepEqual(front.nfseQueueNav(fila, 'o3'),
    { position: 3, total: 3, previousOrderId: 'o2', nextOrderId: null });
  // Duplicado na fila não reabre a mesma OS nem duplica emissão.
  assert.deepEqual(front.nfseQueueNav(['o1', 'o1', 'o2'], 'o1'),
    { position: 1, total: 2, previousOrderId: null, nextOrderId: 'o2' });
  assert.deepEqual(front.nfseQueueNav([], 'o1'),
    { position: 0, total: 0, previousOrderId: null, nextOrderId: null });
});

await t('exportação do mês: CSV e ZIP de XMLs', async () => {
  const invoices = [{
    id: 'i1', orderId: 'o9', environment: 'producao', status: 'autorizada',
    takerName: 'Cliente', takerDoc: '', nfseNumber: '7', accessKey: '123',
    serviceAmount: 300, discount: 0, partsAmount: 0,
    authorizedAt: '2026-12-31T18:00:00.000Z', createdAt: '2026-12-31T18:00:00.000Z',
  }];
  const csv = front.nfseMonthCsv(invoices, [{ id: 'o9', number: 2001 }], '2026-12');
  assert.match(csv, /2001/);
  assert.match(csv, /300,00/);
  const blob = front.zipStore([{ filename: 'nfse-7.xml', content: '<NFSe/>' }]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual([...bytes.slice(0, 2)], [0x50, 0x4b]); // PK
  assert.ok(new TextDecoder().decode(bytes).includes('nfse-7.xml'));
});

await t('endpoint lista/XMLs do mês e rascunho automático incompleto', async () => {
  const users = {
    'u-admin': { id: 'u-admin', authUuid: '00000000-0000-4000-8000-000000000001', name: 'Dono', role: 'admin', active: true },
    'u-caixa': { id: 'u-caixa', authUuid: '00000000-0000-4000-8000-000000000002', name: 'Atendente', role: 'caixa', active: true },
    'u-tecnico': { id: 'u-tecnico', authUuid: '00000000-0000-4000-8000-000000000003', name: 'Técnico', role: 'tecnico', active: true },
  };
  const rows = [{
    id: 'i1', order_id: 'o9', environment: 'producao', status: 'autorizada',
    taker_name: 'Cliente', taker_doc: '', description: 'Serviço', service_amount: 300,
    parts_amount: 0, discount: 0, nfse_number: '7', access_key: '123',
    nfse_xml: '<NFSe/>', authorized_at: '2026-12-31T18:00:00.000Z',
    created_at: '2026-12-31T18:00:00.000Z', updated_at: '2026-12-31T18:00:00.000Z',
  }];
  let inserted = null;
  const deps = {
    jwtSecret: 'segredo-teste',
    async rpc(name, args) {
      if (name === 'auth_lookup_user_by_id') {
        const user = users[args.p_user_id];
        return user ? { user, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } } : null;
      }
      throw new Error(name);
    },
    async rest(path, init = {}) {
      if (path.startsWith('settings?')) return [{ cnpj: settings.cnpj, fiscal_config: settings.fiscal }];
      if (path.startsWith('nfse_certificate?')) return [];
      if (path.startsWith('orders?')) return [{ id: 'o9', number: 2001 }];
      if (path.startsWith('nfse_invoices?order_id=')) return inserted ? [inserted] : [];
      if (path.startsWith('nfse_invoices?status=')) return rows;
      if (path.startsWith('nfse_invoices?order=')) return rows;
      if (path === 'nfse_invoices' && init.method === 'POST') { inserted = { ...init.body }; return [inserted]; }
      throw new Error(path);
    },
  };
  const handler = handlerMod.createNfseHandler(deps, {});
  const call = async (user, body) => {
    const { token } = supabaseMod.signStaffJwt(deps, user, 1);
    let status = 0; let payload = null;
    await handler(
      { method: 'POST', headers: { authorization: `Bearer ${token}` }, body },
      { status(c) { status = c; return this; }, json(b) { payload = b; } },
    );
    return { status, payload };
  };
  assert.equal((await call(users['u-tecnico'], { action: 'list' })).status, 403);
  const list = await call(users['u-caixa'], { action: 'list' });
  assert.equal(list.status, 200);
  assert.equal(list.payload.invoices.length, 1);
  // Ideia 4 (02/01/2027): exportar XMLs do mês e cancelar nota é só
  // do Dono; atendente continua listando, rascunhando e emitindo.
  const xmlsCaixa = await call(users['u-caixa'], { action: 'xmls', month: '2026-12' });
  assert.equal(xmlsCaixa.status, 403, 'atendente não exporta XMLs do mês');
  const cancelCaixa = await call(users['u-caixa'], {
    action: 'cancel', invoiceId: 'i1', reasonCode: 1,
    reason: 'nota emitida em duplicidade para a mesma OS',
  });
  assert.equal(cancelCaixa.status, 403, 'atendente não cancela nota');
  const xmls = await call(users['u-admin'], { action: 'xmls', month: '2026-12' });
  assert.equal(xmls.status, 200);
  assert.equal(xmls.payload.files.length, 1);
  assert.equal(xmls.payload.files[0].xml, '<NFSe/>');
  // Rascunho automático incompleto (só nome, serviço zerado) entra na fila.
  const draft = await call(users['u-caixa'], {
    action: 'draft', orderId: 'o9',
    draft: { takerName: 'Cliente', takerDoc: '', description: 'Serviço', serviceAmount: 0, partsAmount: 300, discount: 0 },
  });
  assert.equal(draft.status, 200);
  assert.equal(draft.payload.invoice.status, 'rascunho');
  // Emitir incompleto continua barrado.
  const emit = await call(users['u-caixa'], {
    action: 'emit', orderId: 'o9',
    draft: { takerName: 'Cliente', takerDoc: '', description: 'Serviço', serviceAmount: 0, partsAmount: 300, discount: 0 },
  });
  assert.equal(emit.status, 400);
});


await t('IBS/CBS 2027: fora antes de 01/03, dentro depois e no manual', () => {
  const cfg = server.parseFiscalConfig(settings.fiscal);
  assert.equal(cfg.ibsCbsMode, 'auto');
  assert.equal(cfg.ibsCbsCst, '000');
  assert.equal(cfg.ibsCbsClassTrib, '000001');
  assert.equal(cfg.ibsCbsIndOp, '050101');
  const mk = (competence, config = cfg) => server.buildInfDps({
    environment: 'homologacao', cnpj: '11222333000181', series: 900, number: 9,
    issuedAt: `${competence}T12:00:00-03:00`, competence, config,
    takerName: '', takerDoc: '', description: 'Conserto', serviceAmount: 100, discount: 0,
  }).xml;
  assert.doesNotMatch(mk('2027-02-28'), /<IBSCBS>/);
  const depois = mk('2027-03-01');
  assert.match(depois, /<IBSCBS>/);
  assert.match(depois, /<cIndOp>050101<\/cIndOp>/);
  assert.match(depois, /<CST>000<\/CST><cClassTrib>000001<\/cClassTrib>/);
  assert.match(mk('2026-12-31', { ...cfg, ibsCbsMode: 'manual' }), /<IBSCBS>/);
  assert.doesNotMatch(mk('2027-03-01', { ...cfg, ibsCbsMode: 'off' }), /<IBSCBS>/);
  const frontCfg = front.normalizeFiscalConfig(settings.fiscal);
  assert.equal(front.ibsCbsActive ? front.ibsCbsActive(frontCfg, '2027-03-01') : true, true);
});


await t('DANFSe no padrão nacional a partir do XML autorizado', () => {
  const xml = '<NFSe><infNFSe Id="NFS52204541122233300018100090000000000126010100000001">'
    + '<xLocEmi>Senador Canedo - GO</xLocEmi><xLocPrestacao>Senador Canedo - GO</xLocPrestacao>'
    + '<nNFSe>1</nNFSe><xTribNac>Assistência técnica.</xTribNac><xNBS>Serviços de manutenção</xNBS>'
    + '<dhProc>2026-12-31T13:27:00-03:00</dhProc>'
    + '<emit><CNPJ>11222333000181</CNPJ><xNome>LOJA TESTE LTDA</xNome>'
    + '<enderNac><xLgr>RUA 23</xLgr><nro>130</nro><xBairro>CONJUNTO UIRAPURU</xBairro><CEP>75261208</CEP></enderNac>'
    + '<fone>6291282841</fone><email>loja@teste.com</email></emit><vLiq>300.00</vLiq>'
    + '<DPS><infDPS><dhEmi>2026-12-31T13:26:00-03:00</dhEmi><serie>900</serie><nDPS>1</nDPS>'
    + '<dCompet>2026-12-31</dCompet><prest><regTrib><opSimpNac>3</opSimpNac><regApTribSN>1</regApTribSN></regTrib></prest>'
    + '<toma><CPF>11144477735</CPF><xNome>CLIENTE TESTE</xNome></toma>'
    + '<serv><cServ><cTribNac>140201</cTribNac><cNBS>120017000</cNBS><xDescServ>Conserto de tela</xDescServ></cServ></serv>'
    + '<valores><vServPrest><vServ>300.00</vServ></vServPrest>'
    + '<trib><totTrib><pTotTribSN>2.09</pTotTribSN></totTrib></trib></valores>'
    + '</infDPS></DPS></infNFSe></NFSe>';
  const invoice = {
    id: 'i1', orderId: 'o1', environment: 'homologacao', status: 'autorizada',
    takerName: 'CLIENTE TESTE', takerDoc: '11144477735', description: 'Conserto de tela',
    serviceAmount: 300, partsAmount: 0, discount: 0, dpsSeries: 900, dpsNumber: 1,
    dpsId: '', accessKey: '52204541122233300018100090000000000126010100000001',
    nfseNumber: '1', rejection: '', cancelReason: '', hasXml: true,
    createdAt: '2026-12-31T16:26:00Z', updatedAt: '', authorizedAt: '2026-12-31T16:27:00Z',
  };
  const html = front.danfseHtml(settings, { number: 123 }, invoice, xml);
  for (const trecho of ['Documento Auxiliar da NFS-e', 'DANFSe v2.0', 'PRESTADOR / FORNECEDOR',
    'TOMADOR / ADQUIRENTE', 'DESTINATÁRIO DA OPERAÇÃO NÃO IDENTIFICADO',
    'INTERMEDIÁRIO DA OPERAÇÃO NÃO IDENTIFICADO', 'SERVIÇO PRESTADO', '14.02.01', '1.2001.70.00',
    'TRIBUTAÇÃO MUNICIPAL (ISSQN)', 'TRIBUTAÇÃO FEDERAL (EXCETO CBS)', 'TRIBUTAÇÃO IBS / CBS',
    'VALOR TOTAL DA NFS-E', 'INFORMAÇÕES COMPLEMENTARES', 'Alíquota no Simples Nacional: 2,09%', 'Ambiente Gerador: Ambiente de Homologação', 'BC ISSQN', 'Não Retido', 'NFS-e Regular', '5220454 / 75.261-208', '(62) 9128-2841',
    'SEM VALIDADE JURÍDICA', '3 - Optante - ME/EPP', '1 - Regime de apuração dos tributos federais e municipal pelo SN']) {
    assert.match(html, new RegExp(trecho.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), trecho);
  }
  assert.doesNotMatch(html, /Signature|X509Certificate/);
  // Com retenção pelo tomador, igual à manual 11: BC, alíquota,
  // ISS apurado, total de retenções e líquido menor.
  const xmlRetida = xml
    .replace('<toma><CPF>11144477735</CPF><xNome>CLIENTE TESTE</xNome></toma>',
      '<toma><CPF>11144477735</CPF><xNome>CLIENTE TESTE</xNome>'
      + '<end><endNac><cMun>5220454</cMun><CEP>75250335</CEP></endNac>'
      + '<xLgr>R JC 8</xLgr><nro>SN</nro><xBairro>RESIDENCIAL JARDIM CANEDO II</xBairro></end></toma>')
    .replace('<vLiq>300.00</vLiq>', '<vLiq>293.73</vLiq>')
    .replace('<trib><totTrib>', '<trib><tribMun><tpRetISSQN>2</tpRetISSQN><pAliq>2.09</pAliq>'
      + '<vBC>300.00</vBC><vISSQN>6.27</vISSQN></tribMun><totTrib>');
  const htmlRetida = front.danfseHtml(settings, { number: 124 },
    { ...invoice, issRetention: 2, takerAddress: 'R JC 8, SN', takerDistrict: 'RESIDENCIAL JARDIM CANEDO II', takerCep: '75250335' },
    xmlRetida);
  for (const trecho of ['Retido pelo Tomador', 'R$ 300,00', '2,09', 'R$ 6,27', 'R$ 293,73',
    'Senador Canedo / GO', '5220454 / 75.250-335', 'PIS/COFINS/CSLL Não Retidos']) {
    assert.match(htmlRetida, new RegExp(trecho.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), trecho);
  }
});


await t('conferir cancelamentos: portal cancela, PDV atualiza e OS libera', async () => {
  const users = {
    'u-admin': { id: 'u-admin', authUuid: '00000000-0000-4000-8000-000000000001', name: 'Dono', role: 'admin', active: true },
    'u-caixa': { id: 'u-caixa', authUuid: '00000000-0000-4000-8000-000000000002', name: 'Atendente', role: 'caixa', active: true },
  };
  const rows = [
    { id: 'i15', order_id: 'o15', environment: 'producao', status: 'autorizada', nfse_number: '15',
      access_key: '1'.repeat(50), service_amount: 240, discount: 0, parts_amount: 0,
      taker_name: 'Cliente', taker_doc: '', description: 'Serviço', nfse_xml: '<NFSe/>', event_xml: '',
      cancel_reason: '', rejection: '', authorized_at: '2026-12-31T16:51:52Z',
      created_at: '2026-12-31T16:51:36Z', updated_at: '2026-12-31T16:51:52Z' },
    { id: 'i19', order_id: 'o19', environment: 'producao', status: 'autorizada', nfse_number: '19',
      access_key: '2'.repeat(50), service_amount: 240, discount: 0, parts_amount: 0,
      taker_name: 'Cliente', taker_doc: '', description: 'Serviço', nfse_xml: '<NFSe/>', event_xml: '',
      cancel_reason: '', rejection: '', authorized_at: '2026-12-31T18:28:32Z',
      created_at: '2026-12-31T18:28:20Z', updated_at: '2026-12-31T18:28:32Z' },
  ];
  const deps = {
    jwtSecret: 'segredo-teste',
    async rpc(name, args) {
      if (name === 'auth_lookup_user_by_id') {
        const user = users[args.p_user_id];
        return user ? { user, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } } : null;
      }
      throw new Error(name);
    },
    async rest(path, init = {}) {
      if (path.startsWith('settings?')) return [{ cnpj: settings.cnpj, fiscal_config: { ...settings.fiscal, environment: 'producao', productionUnlocked: true } }];
      if (path.startsWith('nfse_certificate?')) return [];
      if (path.startsWith('nfse_invoices?status=eq.autorizada')) return rows.filter((r) => r.status === 'autorizada');
      if (path.startsWith('nfse_invoices?id=') && init.method === 'PATCH') {
        const row = rows.find((r) => path.includes(encodeURIComponent(r.id)));
        Object.assign(row, init.body);
        return [row];
      }
      throw new Error(path);
    },
  };
  const eventXml = '<evento><infEvento><e101101><xDesc>Cancelamento de NFS-e</xDesc>'
    + '<cMotivo>1</cMotivo><xMotivo>Cancelada no Portal Contribuinte pelo dono</xMotivo></e101101></infEvento></evento>';
  const calls = [];
  const fakeSefin = async (env, method, path) => {
    calls.push(`${env} ${method} ${path}`);
    if (path.includes('/eventos/101101/1') && path.includes('1'.repeat(50))) {
      return { status: 200, networkError: false, json: { eventos: [{ tipoEvento: '101101', eventoXmlGZipB64: server.gzipB64(eventXml) }] } };
    }
    return { status: 404, networkError: false, json: null };
  };
  const pfx = makePfx();
  const handler = handlerMod.createNfseHandler(deps, {
    NFSE_ALLOW_PRODUCTION: '1',
    NFSE_CERT_PFX_BASE64: pfx.toString('base64'),
    NFSE_CERT_PASSWORD: 'senha-teste',
  }, fakeSefin);
  const call = async (user, body) => {
    const { token } = supabaseMod.signStaffJwt(deps, user, 1);
    let status = 0; let payload = null;
    await handler(
      { method: 'POST', headers: { authorization: `Bearer ${token}` }, body },
      { status(c) { status = c; return this; }, json(b) { payload = b; } },
    );
    return { status, payload };
  };
  assert.equal((await call(users['u-caixa'], { action: 'syncCancellations' })).status, 403);
  const sync = await call(users['u-admin'], { action: 'syncCancellations' });
  assert.equal(sync.status, 200);
  assert.equal(sync.payload.checked, 2);
  assert.equal(sync.payload.updated.length, 1);
  assert.equal(sync.payload.updated[0].nfseNumber, '15');
  assert.equal(sync.payload.updated[0].status, 'cancelada');
  assert.equal(sync.payload.unchanged, 1);
  assert.equal(rows[0].status, 'cancelada');
  assert.match(rows[0].cancel_reason, /Portal Contribuinte/);
  assert.equal(rows[0].event_xml, eventXml);
  assert.equal(rows[0].nfse_xml, '<NFSe/>'); // XML original preservado
  assert.equal(rows[1].status, 'autorizada');
  assert.ok(calls.some((c) => c.includes('/eventos/101101/1')));
  // OS da nota cancelada volta a ficar sem nota viva (pode emitir nova).
  assert.equal(front.nfseInvoiceFor(
    rows.map((r) => ({ id: r.id, orderId: r.order_id, environment: r.environment, status: r.status })),
    'o15', 'producao',
  ), undefined);
});


await t('rejeitada reemitida sai das rejeitadas; duplicada antiga não conta', async () => {
  const mk = (id, orderId, status, updatedAt) => ({
    id, orderId, environment: 'producao', status, serviceAmount: 200, discount: 0,
    createdAt: '2026-12-31T15:00:00.000Z', updatedAt,
    authorizedAt: status === 'autorizada' ? updatedAt : '',
  });
  // Duplicidade já gravada: mesma OS autorizada + rejeitada antiga.
  const duplicadas = [
    mk('a1', 'o1', 'autorizada', '2026-12-31T18:00:00.000Z'),
    mk('r1', 'o1', 'rejeitada', '2026-12-31T16:00:00.000Z'),
    mk('r2', 'o2', 'rejeitada', '2026-12-31T16:00:00.000Z'),
    mk('r3', 'o2', 'rejeitada', '2026-12-31T17:00:00.000Z'),
  ];
  const visiveis = front.nfseOperationalInvoices(duplicadas);
  assert.deepEqual(visiveis.map((i) => i.id).sort(), ['a1', 'r3']);
  assert.equal(front.nfseInvoiceFor(duplicadas, 'o1', 'producao').status, 'autorizada');
  assert.equal(front.nfsePendingCount([], duplicadas, 'producao'), 1);
  const totais = front.nfseTotals(duplicadas, '2026-12-31');
  assert.equal(totais.lancadas, 2);
  assert.equal(totais.autorizadas, 1);
  assert.equal(totais.rejeitadasPendentes, 1);

  // Servidor: reemitir/salvar rejeitada reusa a MESMA linha (sem
  // criar outra), volta para rascunho e guarda o motivo anterior.
  const users = {
    'u-admin': { id: 'u-admin', authUuid: '00000000-0000-4000-8000-000000000001', name: 'Dono', role: 'admin', active: true },
  };
  const rows = [{
    id: 'rej1', order_id: 'o1', environment: 'homologacao', status: 'rejeitada',
    taker_name: 'Cliente', taker_doc: '', description: 'Conserto', service_amount: 200,
    parts_amount: 0, discount: 0, dps_series: 900, dps_number: 4, dps_id: 'DPSx',
    access_key: '', nfse_number: '', dps_xml: '<DPS/>', nfse_xml: '',
    rejection: 'E0237: endereço do tomador obrigatório', cancel_reason: '',
    created_at: '2026-12-31T16:00:00.000Z', updated_at: '2026-12-31T16:00:00.000Z', authorized_at: null,
  }];
  const deps = {
    jwtSecret: 'segredo-teste',
    async rpc(name, args) {
      if (name === 'auth_lookup_user_by_id') {
        const user = users[args.p_user_id];
        return user ? { user, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } } : null;
      }
      throw new Error(name);
    },
    async rest(path, init = {}) {
      if (path.startsWith('settings?')) return [{ cnpj: settings.cnpj, fiscal_config: settings.fiscal }];
      if (path.startsWith('nfse_certificate?')) return [];
      if (path.startsWith('orders?')) return [{ id: 'o1', number: 1001, created_at: '2026-12-01T12:00:00Z' }];
      if (path.startsWith('nfse_invoices?order_id=')) return rows;
      if (path === 'nfse_invoices' && init.method === 'POST') throw new Error('não pode criar outra linha');
      if (path.startsWith('nfse_invoices?id=') && init.method === 'PATCH') {
        Object.assign(rows[0], init.body);
        return [rows[0]];
      }
      throw new Error(path);
    },
  };
  const handler = handlerMod.createNfseHandler(deps, {});
  const { token } = supabaseMod.signStaffJwt(deps, users['u-admin'], 1);
  let status = 0; let payload = null;
  await handler(
    { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: {
      action: 'draft', orderId: 'o1',
      draft: { takerName: '', takerDoc: '', competenceDate: '2026-12-10', description: 'Conserto corrigido', serviceAmount: 200, partsAmount: 0, discount: 0, issRetention: 1 },
    } },
    { status(c) { status = c; return this; }, json(b) { payload = b; } },
  );
  assert.equal(status, 200);
  assert.equal(rows.length, 1);
  assert.equal(payload.invoice.id, 'rej1');
  assert.equal(payload.invoice.status, 'rascunho');
  assert.match(payload.invoice.rejection, /Tentativa anterior rejeitada: E0237/);
  assert.equal(rows[0].dps_number, 4); // mesma DPS, sem duplicar número
});

await t('totais hoje/mês: lançadas, autorizadas, canceladas e valor sem cancelada', () => {
  const mk = (status, valor, dia = '2026-12-31T18:00:00.000Z') => ({
    id: Math.random().toString(), orderId: Math.random().toString(), environment: 'producao', status,
    serviceAmount: valor, discount: 0, authorizedAt: dia, createdAt: dia,
  });
  const rows = [mk('autorizada', 240), mk('cancelada', 240), mk('rejeitada', 180),
    mk('rascunho', 100), mk('autorizada', 350, '2026-12-30T18:00:00.000Z')];
  assert.deepEqual(front.nfseTotals(rows, '2026-12-31'), {
    lancadas: 4, autorizadas: 1, canceladas: 1, rejeitadasPendentes: 2, valorAutorizado: 240, valorCancelado: 240, valorLancado: 760,
  });
  assert.deepEqual(front.nfseTotals(rows, '2026-12'), {
    lancadas: 5, autorizadas: 2, canceladas: 1, rejeitadasPendentes: 2, valorAutorizado: 590, valorCancelado: 240, valorLancado: 1110,
  });
});


await t('auditoria duplicadas: OS, cliente+valor+data e histórico fora', () => {
  const mk = (id, orderId, extra = {}) => ({
    id, orderId, environment: 'producao', status: 'autorizada',
    takerName: 'Cliente', takerDoc: '12345678901', description: 'Troca de tela',
    serviceAmount: 240, discount: 0, competenceDate: '2026-12-10',
    dpsSeries: 900, dpsNumber: Number(id.replace(/\D/g, '')) || 1,
    accessKey: `chave-${id}`, nfseNumber: id.replace(/\D/g, ''),
    authorizedAt: '2026-12-31T18:00:00.000Z', createdAt: '2026-12-31T18:00:00.000Z',
    ...extra,
  });
  const rows = [
    mk('n1', 'os1'), mk('n2', 'os1', { takerDoc: '98765432100', serviceAmount: 300 }),
    mk('n3', 'os2'), mk('n4', 'os3', { status: 'cancelada' }),
    mk('n5', 'os4', { status: 'rejeitada' }),
    mk('n6', 'os5', { takerDoc: '11122233344', serviceAmount: 180, competenceDate: '2026-12-11' }),
  ];
  const suspects = front.nfseDuplicateSuspects(rows);
  assert.ok(suspects.get('n1').some((r) => r.includes('mesma OS')));
  assert.ok(suspects.get('n3').some((r) => r.includes('mesmo cliente')));
  assert.equal(suspects.has('n4'), false);
  assert.equal(suspects.has('n5'), false);
  assert.equal(suspects.has('n6'), false);
});

await t('descartar rascunho: só rascunho não emitido, OS volta sem nota e automático não recria', async () => {
  const users = {
    'u-admin': { id: 'u-admin', authUuid: '00000000-0000-4000-8000-000000000001', name: 'Dono', role: 'admin', active: true },
  };
  const mkRow = (id, orderId, status, extra = {}) => ({
    id, order_id: orderId, environment: 'homologacao', status,
    taker_name: 'Cliente', taker_doc: '', description: 'Conserto', service_amount: 200,
    parts_amount: 0, discount: 0, dps_series: 900, dps_number: null, dps_id: '',
    access_key: '', nfse_number: '', dps_xml: '', nfse_xml: '',
    rejection: '', cancel_reason: '',
    created_at: '2026-12-31T16:00:00.000Z', updated_at: '2026-12-31T16:00:00.000Z', authorized_at: null,
    ...extra,
  });
  const rows = [
    mkRow('d1', 'o1', 'rascunho'),
    mkRow('a1', 'o2', 'autorizada', { access_key: 'chave', nfse_number: '10' }),
    mkRow('r1', 'o3', 'rejeitada', { rejection: 'E0237' }),
  ];
  const deps = {
    jwtSecret: 'segredo-teste',
    async rpc(name, args) {
      if (name === 'auth_lookup_user_by_id') {
        const user = users[args.p_user_id];
        return user ? { user, credential: { tokenVersion: 1, hash: 'h', salt: 's', mustChangePin: false } } : null;
      }
      throw new Error(name);
    },
    async rest(path, init = {}) {
      if (path.startsWith('settings?')) return [{ cnpj: settings.cnpj, fiscal_config: settings.fiscal }];
      if (path.startsWith('nfse_certificate?')) return [];
      const idMatch = path.match(/^nfse_invoices\?id=eq\.([^&]+)/);
      if (idMatch && init.method === 'PATCH') {
        // Filtro atômico por status, igual ao PostgREST real.
        const row = rows.find((r) => r.id === idMatch[1]
          && (!path.includes('status=eq.rascunho') || r.status === 'rascunho'));
        if (!row) return [];
        Object.assign(row, init.body);
        return [row];
      }
      if (idMatch) return rows.filter((r) => r.id === idMatch[1]);
      throw new Error(path);
    },
  };
  const handler = handlerMod.createNfseHandler(deps, {});
  const { token } = supabaseMod.signStaffJwt(deps, users['u-admin'], 1);
  const call = async (body) => {
    let status = 0; let payload = null;
    await handler(
      { method: 'POST', headers: { authorization: `Bearer ${token}` }, body },
      { status(c) { status = c; return this; }, json(b) { payload = b; } },
    );
    return { status, payload };
  };
  // Sem confirmação não descarta.
  assert.equal((await call({ action: 'discardDraft', invoiceId: 'd1' })).status, 400);
  assert.equal(rows[0].status, 'rascunho');
  // Autorizada e rejeitada nunca descartam por aqui.
  assert.equal((await call({ action: 'discardDraft', invoiceId: 'a1', confirm: true })).status, 400);
  assert.equal((await call({ action: 'discardDraft', invoiceId: 'r1', confirm: true })).status, 400);
  assert.equal(rows[1].status, 'autorizada');
  assert.equal(rows[2].status, 'rejeitada');
  // Rascunho descarta e some do operacional/pendentes.
  const ok = await call({ action: 'discardDraft', invoiceId: 'd1', confirm: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.invoice.status, 'descartado');
  const frontRows = rows.map((r) => ({
    id: r.id, orderId: r.order_id, environment: r.environment, status: r.status,
    serviceAmount: 200, discount: 0, createdAt: r.created_at, updatedAt: r.updated_at,
  }));
  assert.equal(front.nfseInvoiceFor(frontRows, 'o1', 'homologacao'), undefined); // OS volta sem nota
  assert.equal(front.nfseDraftDiscarded(frontRows, 'o1', 'homologacao'), true); // automático não recria
  assert.equal(front.nfseOperationalInvoices(frontRows).some((i) => i.id === 'd1'), false);
  // Descartar de novo recusa (não é mais rascunho).
  assert.equal((await call({ action: 'discardDraft', invoiceId: 'd1', confirm: true })).status, 400);
});

console.log(`nfse: ${n} testes ok`);

// Regressão 02/01/2027: rota fiscal 503 na Edge por 'node-forge'
// pelado (Deno não resolve). O deploy da Edge tem que reescrever
// para npm: e a mensagem de exclusão não pode culpar a internet.
{
  const deploy = readFileSync('scripts/deploy-edge.py', 'utf8');
  assert.match(deploy, /npm:node-forge@1\.7\.0\/lib\/index\.js/);
  const orders = readFileSync('src/components/Orders.tsx', 'utf8');
  assert.doesNotMatch(orders, /conferir a nota fiscal desta OS agora\. Tente de novo com internet/);
  assert.match(orders, /servidor de notas não respondeu/);
}

// Regressão 02/01/2027: na Edge (Deno), node:https com pfx quebrava o
// isolate ("Bad file descriptor", 503, nota presa em "enviando").
// Com Deno.createHttpClient presente, o envio tem que ir pelo cliente
// nativo com cert/cadeia e chave em PEM, sem tocar no node:https.
{
  const seen = {};
  const realFetch = globalThis.fetch;
  globalThis.Deno = {
    createHttpClient: (opts) => { seen.opts = opts; return { close() { seen.closed = true; } }; },
  };
  globalThis.fetch = async (url, init) => {
    seen.url = url; seen.init = init;
    return { status: 201, text: async () => JSON.stringify({ chaveAcesso: 'x' }) };
  };
  try {
    const r = await server.sefinRequest('homologacao', 'POST', '/nfse', {
      pfx: Buffer.alloc(0), passphrase: 'x',
      privateKeyPem: 'KEY-PEM', certificatePem: 'LEAF-PEM', chainPem: 'LEAF+CHAIN-PEM',
    }, { dpsXmlGZipB64: 'abc' });
    assert.equal(r.status, 201);
    assert.equal(r.networkError, false);
    assert.equal(seen.opts.cert, 'LEAF+CHAIN-PEM');
    assert.equal(seen.opts.key, 'KEY-PEM');
    // Sefin derruba HTTP/2 do Deno: cliente tem que forçar HTTP/1.1.
    assert.equal(seen.opts.http1, true);
    assert.equal(seen.opts.http2, false);
    assert.equal(seen.init.headers['Content-Length'], String(Buffer.byteLength(JSON.stringify({ dpsXmlGZipB64: 'abc' }))));
    assert.ok(seen.init.client);
    assert.equal(seen.closed, true);
    assert.match(seen.url, /producaorestrita/);
  } finally {
    delete globalThis.Deno;
    globalThis.fetch = realFetch;
  }
}

// Regressão 02/01/2027 (2ª): mesmo forçando HTTP/1.1, o cliente
// fetch/hyper da Edge tomava "Connection reset by peer" da Sefin.
// Com Deno.connectTls presente, o envio vai por socket TLS direto
// (mTLS + ALPN http/1.1) com HTTP/1.1 manual, sem fetch.
{
  const seen = {};
  const resposta = Buffer.from(
    'HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n'
    + '13\r\n{"chaveAcesso":"x"}\r\n0\r\n\r\n', 'utf8');
  globalThis.Deno = {
    connectTls: async (opts) => {
      seen.opts = opts;
      let lido = false;
      return {
        write: async (b) => { seen.req = Buffer.concat([seen.req || Buffer.alloc(0), Buffer.from(b)]); return b.length; },
        read: async (buf) => {
          if (lido) return null;
          lido = true;
          buf.set(resposta);
          return resposta.length;
        },
        close() { seen.closed = true; },
      };
    },
  };
  try {
    const r = await server.sefinRequest('homologacao', 'POST', '/nfse', {
      pfx: Buffer.alloc(0), passphrase: 'x',
      privateKeyPem: 'KEY-PEM', certificatePem: 'LEAF-PEM', chainPem: 'LEAF+CHAIN-PEM',
    }, { dpsXmlGZipB64: 'abc' });
    assert.equal(r.status, 201);
    assert.equal(r.networkError, false);
    assert.equal(r.json.chaveAcesso, 'x');
    assert.equal(seen.opts.hostname, 'sefin.producaorestrita.nfse.gov.br');
    assert.equal(seen.opts.cert, 'LEAF+CHAIN-PEM');
    assert.deepEqual(seen.opts.alpnProtocols, ['http/1.1']);
    assert.match(seen.req.toString('utf8'), /^POST \/SefinNacional\/nfse HTTP\/1\.1\r\n/);
    assert.equal(seen.closed, true);
  } finally {
    delete globalThis.Deno;
  }
  // Botão de provas travado: com prova presa, nunca OS nova e no
  // máximo duas presas por toque.
  const tab = readFileSync('src/components/NfseTab.tsx', 'utf8');
  assert.match(tab, /todasPresas/);
  assert.match(tab, /nenhuma OS nova será consumida/);
}

await t('rota local: token curto amarrado à nota, certificado só no localFetch', async () => {
  const api = readFileSync('api/nfse.ts', 'utf8');
  assert.match(api, /localJobToken/);
  assert.match(api, /verifyLocalJobToken/);
  assert.match(api, /action === 'localFetch' \|\| earlyAction === 'localResult'|earlyAction === 'localFetch'/);
  assert.match(api, /body\.viaLocal === true/);
  // Certificado/chave só saem no localFetch (programinha), nunca na
  // resposta do emit para o navegador.
  const emitLocal = api.slice(api.indexOf('body.viaLocal === true'));
  assert.doesNotMatch(emitLocal.slice(0, 600), /privateKeyPem|certChainPem/);
  const front2 = readFileSync('src/nfse.ts', 'utf8');
  assert.match(front2, /\/nfse-local/);
  assert.doesNotMatch(front2, /privateKeyPem|certChainPem/);
  const tab2 = readFileSync('src/components/NfseTab.tsx', 'utf8');
  assert.match(tab2, /provasDescansoAte/);
});
