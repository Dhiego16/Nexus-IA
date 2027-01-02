// NFS-e padrão nacional — núcleo do servidor (31/12/2026).
//
// Direto na Sefin Nacional, sem gateway/mensalidade: monta a DPS
// (leiaute 1.02), assina com o certificado A1 (XMLDSig envelopado,
// RSA-SHA1, C14N inclusiva — padrão do manual/Anexo I), compacta
// GZip+Base64 e envia por mTLS com o mesmo certificado.
//
// SEGREDO: o .pfx e a senha só existem nas variáveis sensíveis do
// servidor (NFSE_CERT_PFX_BASE64 / NFSE_CERT_PASSWORD no Vercel).
// Nunca vão para repo, banco, tela ou log. Sem elas, nada emite.
//
// Ambientes (documentação atual do Portal NFS-e):
//   homologação: https://sefin.producaorestrita.nfse.gov.br/SefinNacional (tpAmb=2)
//   produção:    https://sefin.nfse.gov.br/v2 (tpAmb=1, leiaute 1.02)
import { createHash, createSign } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { gunzipSync, gzipSync } from 'node:zlib';
import forge from 'node-forge';

export const NFSE_NS = 'http://www.sped.fazenda.gov.br/nfse';
export const SENADOR_CANEDO_IBGE = '5220454';

export type NfseEnvName = 'homologacao' | 'producao';

export function nfseBaseUrl(env: NfseEnvName): string {
  return env === 'producao'
    ? 'https://sefin.nfse.gov.br/v2'
    : 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional';
}

export interface FiscalServerConfig {
  environment: NfseEnvName;
  productionUnlocked: boolean;
  municipalRegistration: string;
  regime: string;
  simplesApuracao: number;
  simplesCashBasis: boolean;
  specialRegime: number;
  nationalCode: string;
  municipalCode: string;
  issRate: number;
  sendIssRate: boolean;
  totalTaxPercent: number;
  series: number;
  firstDpsNumber: number;
  nbs: string;
  ibsCbsMode: 'auto' | 'manual' | 'off';
  ibsCbsIndOp: string;
  ibsCbsCst: string;
  ibsCbsClassTrib: string;
  accountantConfirmed: boolean;
  enabled: boolean;
}

export function parseFiscalConfig(raw: unknown): FiscalServerConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown, fb: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const confirmed = r.accountantConfirmed === true;
  const nationalCode = str(r.nationalCode).replace(/\D/g, '');
  const issRate = num(r.issRate, 2.09);
  return {
    enabled: r.enabled === true,
    environment: r.environment === 'producao' ? 'producao' : 'homologacao',
    productionUnlocked: r.productionUnlocked === true,
    municipalRegistration: str(r.municipalRegistration),
    regime: ['mei', 'simples', 'normal'].includes(str(r.regime)) ? str(r.regime) : 'simples',
    simplesApuracao: [1, 2, 3].includes(num(r.simplesApuracao, 1)) ? num(r.simplesApuracao, 1) : 1,
    simplesCashBasis: r.simplesCashBasis !== false,
    specialRegime: Math.max(0, Math.min(9, Math.trunc(num(r.specialRegime, 0)))),
    nationalCode: !confirmed && nationalCode === '140101' ? '140201' : nationalCode || '140201',
    municipalCode: str(r.municipalCode),
    issRate: Math.max(0, Math.min(100, !confirmed && issRate === 3 ? 2.09 : issRate)),
    sendIssRate: r.sendIssRate === true,
    totalTaxPercent: Math.max(0, Math.min(100, num(r.totalTaxPercent, 0) || 2.09)),
    series: Math.max(1, Math.min(49999, Math.trunc(num(r.series, 900)) || 900)),
    firstDpsNumber: Math.max(1, Math.trunc(num(r.firstDpsNumber, 1)) || 1),
    nbs: str(r.nbs).replace(/\D/g, '') || '120017000',
    ibsCbsMode: r.ibsCbsMode === 'manual' || r.ibsCbsMode === 'off' ? r.ibsCbsMode : 'auto',
    ibsCbsIndOp: str(r.ibsCbsIndOp).replace(/\D/g, '') || '050101',
    ibsCbsCst: str(r.ibsCbsCst).replace(/\D/g, '') || '000',
    ibsCbsClassTrib: str(r.ibsCbsClassTrib).replace(/\D/g, '') || '000001',
    accountantConfirmed: confirmed,
  };
}

/** Mesma régua da tela, conferida de novo no servidor (fail closed). */
export function fiscalMissing(cfg: FiscalServerConfig, cnpjDigits: string): string[] {
  const missing: string[] = [];
  if (!cfg.enabled) missing.push('ligar a emissão de NFS-e em Dados da loja → Nota fiscal de serviço (só o Dono)');
  if (cnpjDigits.length !== 14) missing.push('CNPJ válido da loja em Dados da loja');
  if (!cfg.regime) missing.push('regime tributário (MEI, Simples Nacional ou regime normal)');
  if (!/^\d{6}$/.test(cfg.nationalCode)) missing.push('código de tributação nacional de 6 dígitos');
  if (cfg.municipalCode && !/^\d{3}$/.test(cfg.municipalCode)) missing.push('código municipal da DPS com 3 dígitos ou em branco (140201 é o nacional, não vai no municipal)');
  if (cfg.regime !== 'mei' && !(cfg.totalTaxPercent > 0)) missing.push('percentual aproximado total de tributos (pré-preenchido em 2,09% da nota real; revisar se a faixa mudar)');
  if ((cfg.sendIssRate || (cfg.regime === 'simples' && cfg.simplesApuracao !== 1)) && !(cfg.issRate > 0)) missing.push('alíquota do ISS do município');
  if (!cfg.accountantConfirmed) missing.push('confirmação do Dono de que conferiu código, regime e alíquotas na nota/emissor');
  if (cfg.environment === 'producao' && !cfg.productionUnlocked) missing.push('liberação de produção pelo Dono');
  // IBS/CBS 2027: códigos precisam estar válidos quando o grupo
  // estiver ativo (manual já, ou automático a partir de 01/03/2027).
  const ibsAtivo = cfg.ibsCbsMode === 'manual'
    || (cfg.ibsCbsMode === 'auto' && new Date().toISOString().slice(0, 10) >= '2027-03-01');
  if (ibsAtivo && (!/^\d{6}$/.test(cfg.ibsCbsIndOp) || !/^\d{3}$/.test(cfg.ibsCbsCst)
    || !/^\d{6}$/.test(cfg.ibsCbsClassTrib) || !/^\d{9}$/.test(cfg.nbs))) {
    missing.push('códigos IBS/CBS de 2027 (cIndOp 6 dígitos, CST 3, cClassTrib 6, NBS 9) em Dados da loja');
  }
  return missing;
}

export function opSimpNacServer(regime: string): number {
  if (regime === 'mei') return 2;
  if (regime === 'simples') return 3;
  return 1;
}

// ---------------------------------------------------------------------
// Certificado A1: só das variáveis sensíveis do servidor.
// ---------------------------------------------------------------------

export interface CertificateMaterial {
  pfx: Buffer;
  passphrase: string;
  privateKeyPem: string;
  certificatePem: string;
  /** Folha + cadeia em PEM, para o mTLS do runtime Deno (Edge). */
  chainPem?: string;
}

export function certificateFromEnv(
  env: Record<string, string | undefined> = process.env,
): CertificateMaterial | null {
  const b64 = (env.NFSE_CERT_PFX_BASE64 || '').replace(/\s/g, '');
  const passphrase = env.NFSE_CERT_PASSWORD || '';
  if (!b64 || !passphrase) return null;
  try {
    const pfx = Buffer.from(b64, 'base64');
    if (pfx.length < 100) return null;
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')));
    const pkcs12 = forge.pkcs12.pkcs12FromAsn1(asn1, passphrase);
    const keyBags = pkcs12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
    const certBags = pkcs12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
    const key = keyBags.find((b) => b.key)?.key;
    const certs = certBags.map((b) => b.cert).filter(Boolean) as forge.pki.Certificate[];
    const cert = certs.find((c) => {
      const pub = c.publicKey as unknown as { n?: { toString(radix: number): string } };
      const priv = key as unknown as { n?: { toString(radix: number): string } } | undefined;
      return Boolean(pub?.n && priv?.n && pub.n.toString(16) === priv.n.toString(16));
    }) || certs[0];
    if (!key || !cert) return null;
    // Cadeia ordenada folha -> emissor -> ... (a ordem das bags do
    // .pfx é arbitrária; cadeia fora de ordem faz a Sefin derrubar o
    // handshake mTLS com reset, 02/01/2027). Raiz autoassinada fora:
    // servidor valida com a própria truststore ICP-Brasil.
    const nome = (dn: forge.pki.Certificate['subject']) =>
      dn.attributes.map((a) => `${a.type}=${a.value}`).join(',');
    const ordenada = [cert];
    let atual = cert;
    for (let i = 0; i < certs.length; i++) {
      if (nome(atual.issuer) === nome(atual.subject)) break;
      const emissor = certs.find((c) => !ordenada.includes(c) && nome(c.subject) === nome(atual.issuer));
      if (!emissor) break;
      ordenada.push(emissor);
      atual = emissor;
    }
    const cadeia = ordenada.filter((c) => nome(c.issuer) !== nome(c.subject) || c === cert);
    // Chave em PKCS#8 ("BEGIN PRIVATE KEY"): o cliente TLS da Edge
    // (rustls) nem sempre apresenta a chave PKCS#1 do forge.
    let privateKeyPem = forge.pki.privateKeyToPem(key);
    try {
      const pkcs8 = forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(key));
      privateKeyPem = forge.pem.encode({ type: 'PRIVATE KEY', body: forge.asn1.toDer(pkcs8).getBytes() });
    } catch { /* mantém PKCS#1 */ }
    return {
      pfx,
      passphrase,
      privateKeyPem,
      certificatePem: forge.pki.certificateToPem(cert),
      chainPem: cadeia.map((c) => forge.pki.certificateToPem(c)).join(''),
    };
  } catch {
    return null;
  }
}

export function certificateInstalled(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean((env.NFSE_CERT_PFX_BASE64 || '').trim() && (env.NFSE_CERT_PASSWORD || ''));
}

// ---------------------------------------------------------------------
// XML: montagem canônica (sem espaços entre tags) + assinatura.
// ---------------------------------------------------------------------

export function escXml(v: string): string {
  return String(v)
    .replace(/\r/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const tag = (name: string, value: string | number) => `<${name}>${escXml(String(value))}</${name}>`;
const money2 = (v: number) => (Math.round(v * 100) / 100).toFixed(2);

/** Id da DPS: "DPS" + IBGE(7) + tipo inscrição(1) + CNPJ(14) + série(5) + número(15). */
export function dpsId(cnpjDigits: string, series: number, number: number): string {
  return [
    'DPS',
    SENADOR_CANEDO_IBGE,
    '2',
    cnpjDigits.padStart(14, '0'),
    String(series).padStart(5, '0'),
    String(number).padStart(15, '0'),
  ].join('');
}

export interface DpsInput {
  environment: NfseEnvName;
  cnpj: string;
  series: number;
  number: number;
  issuedAt: string; // ISO com fuso -03:00
  competence: string; // YYYY-MM-DD
  config: FiscalServerConfig;
  takerName: string;
  takerDoc: string;
  takerPhone?: string;
  takerEmail?: string;
  takerAddress?: string;
  takerDistrict?: string;
  takerCep?: string;
  takerCityCode?: string;
  issRetention?: number; // tpRetISSQN: 1 não retido, 2 retido pelo tomador
  description: string;
  serviceAmount: number;
  discount: number;
}

export function buildInfDps(input: DpsInput): { id: string; xml: string } {
  const cfg = input.config;
  const id = dpsId(input.cnpj, input.series, input.number);
  const op = opSimpNacServer(cfg.regime);
  const regTrib = [
    tag('opSimpNac', op),
    ...(op === 3 ? [tag('regApTribSN', cfg.simplesApuracao)] : []),
    tag('regEspTrib', cfg.specialRegime),
  ].join('');
  const prest = `<prest>${tag('CNPJ', input.cnpj)}${cfg.municipalRegistration ? tag('IM', cfg.municipalRegistration) : ''}<regTrib>${regTrib}</regTrib></prest>`;

  const doc = input.takerDoc.replace(/\D/g, '');
  let toma = '';
  if (doc.length === 11 || doc.length === 14) {
    // Endereço nacional só com os campos estruturados completos
    // (cMun, CEP, logradouro, número, bairro): endereço livre do
    // cadastro sem CEP/bairro não vira chute no XML.
    const cep = (input.takerCep || '').replace(/\D/g, '');
    const cityCode = (input.takerCityCode || '').replace(/\D/g, '');
    const address = (input.takerAddress || '').trim();
    const district = (input.takerDistrict || '').trim();
    let end = '';
    if (address && district && cep.length === 8 && cityCode.length === 7) {
      const m = address.match(/^(.*?),?\s*(\d+[A-Za-z]?|S\/?N)$/i);
      const street = (m ? m[1] : address).replace(/,\s*$/, '').slice(0, 255);
      const number = (m ? m[2] : 'SN').toUpperCase().slice(0, 60);
      end = `<end><endNac>${tag('cMun', cityCode)}${tag('CEP', cep)}</endNac>${tag('xLgr', street)}${tag('nro', number)}${tag('xBairro', district.slice(0, 60))}</end>`;
    }
    const fone = (input.takerPhone || '').replace(/\D/g, '');
    const email = (input.takerEmail || '').trim();
    toma = `<toma>${tag(doc.length === 11 ? 'CPF' : 'CNPJ', doc)}${input.takerName ? tag('xNome', input.takerName.slice(0, 150)) : ''}${end}${fone.length >= 10 && fone.length <= 11 ? tag('fone', fone) : ''}${/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? tag('email', email.slice(0, 80)) : ''}</toma>`;
  }
  // Sem CPF/CNPJ, o grupo toma é omitido inteiro: o leiaute nacional
  // não aceita tomador só com nome (TCInfoPessoa exige documento).

  const cServ = [
    tag('cTribNac', cfg.nationalCode),
    ...(cfg.municipalCode ? [tag('cTribMun', cfg.municipalCode)] : []),
    ...(cfg.nbs ? [tag('cNBS', cfg.nbs)] : []),
    tag('xDescServ', input.description.trim().slice(0, 2000)),
  ].join('');
  const serv = `<serv><locPrest>${tag('cLocPrestacao', SENADOR_CANEDO_IBGE)}</locPrest><cServ>${cServ}</cServ></serv>`;

  // Padrão da loja (31/12/2026): SEM retenção. Retido (2) só
  // quando vier explícito da prévia (tomador obrigado avisou).
  const issRetention = input.issRetention === 2 ? 2 : 1;
  const tribMun = [
    tag('tribISSQN', 1),
    // pAliq: proibida no Simples ME/EPP com ISS pelo DAS e SEM
    // retenção (E0625) — nesse caso a Sefin não gera vBC/vISSQN e
    // o DANFSe mostra "—", como na nota 15. Com retenção pelo
    // tomador (tpRetISSQN=2, como na nota manual 11) a alíquota
    // efetiva é obrigatória (E0621) e a Sefin calcula BC/ISSQN.
    // Ordem do XSD 1.02: tpRetISSQN ANTES de pAliq. Invertida,
    // a Sefin rejeita E1235 (falha no esquema) — foi o erro das
    // primeiras notas com retenção em produção (31/12/2026).
    tag('tpRetISSQN', issRetention),
    ...((issRetention === 2 || cfg.sendIssRate || (cfg.regime === 'simples' && cfg.simplesApuracao !== 1)) ? [tag('pAliq', money2(cfg.issRate))] : []),
  ].join('');
  const totTrib = cfg.regime === 'mei'
    ? `<totTrib>${tag('indTotTrib', 0)}</totTrib>`
    : cfg.regime === 'simples'
      ? `<totTrib>${tag('pTotTribSN', money2(cfg.totalTaxPercent))}</totTrib>`
      : `<totTrib><pTotTrib>${tag('pTotTribFed', money2(cfg.totalTaxPercent))}${tag('pTotTribEst', '0.00')}${tag('pTotTribMun', money2(cfg.issRate))}</pTotTrib></totTrib>`;
  const valores = `<valores><vServPrest>${tag('vServ', money2(input.serviceAmount))}</vServPrest>${
    input.discount > 0 ? `<vDescCondIncond>${tag('vDescIncond', money2(input.discount))}</vDescCondIncond>` : ''
  }<trib><tribMun>${tribMun}</tribMun>${totTrib}</trib></valores>`;

  // IBS/CBS (NT 009 v1.02): grupo só quando ativo — manual pelo
  // Dono (teste em homologação) ou automático na competência de
  // 01/03/2027 em diante (Simples sem regime regular).
  const ibsAtivo = cfg.ibsCbsMode === 'manual'
    || (cfg.ibsCbsMode === 'auto' && input.competence >= '2027-03-01');
  const ibsCbs = ibsAtivo && cfg.ibsCbsCst && cfg.ibsCbsClassTrib
    ? `<IBSCBS>${tag('indFinal', 0)}${cfg.ibsCbsIndOp ? tag('cIndOp', cfg.ibsCbsIndOp) : ''}<valores><trib>${tag('CST', cfg.ibsCbsCst)}${tag('cClassTrib', cfg.ibsCbsClassTrib)}</trib></valores></IBSCBS>`
    : '';

  const xml = `<infDPS xmlns="${NFSE_NS}" Id="${id}">` + [
    tag('tpAmb', input.environment === 'producao' ? 1 : 2),
    tag('dhEmi', input.issuedAt),
    tag('verAplic', 'KactusPDV-1.0'),
    tag('serie', input.series),
    tag('nDPS', input.number),
    tag('dCompet', input.competence),
    tag('tpEmit', 1),
    tag('finNFSe', 0),
    tag('cLocEmi', SENADOR_CANEDO_IBGE),
    prest,
    toma,
    tag('indDest', 0),
    serv,
    valores,
    ibsCbs,
  ].join('') + '</infDPS>';
  return { id, xml };
}

export function buildCancelInf(input: {
  environment: NfseEnvName;
  cnpj: string;
  accessKey: string;
  reasonCode: number;
  reason: string;
  eventAt: string;
}): { id: string; xml: string } {
  const id = `PRE${input.accessKey}101101`;
  const xml = `<infPedReg xmlns="${NFSE_NS}" Id="${id}">` + [
    tag('tpAmb', input.environment === 'producao' ? 1 : 2),
    tag('verAplic', 'KactusPDV-1.0'),
    tag('dhEvento', input.eventAt),
    tag('CNPJAutor', input.cnpj),
    tag('chNFSe', input.accessKey),
    `<e101101>${tag('xDesc', 'Cancelamento de NFS-e')}${tag('cMotivo', input.reasonCode)}${tag('xMotivo', input.reason.trim().slice(0, 255))}</e101101>`,
  ].join('') + '</infPedReg>';
  return { id, xml };
}

/**
 * Assinatura envelopada XMLDSig (RSA-SHA1, C14N inclusiva, sem prefixo).
 * O inf* já nasce canônico (sem espaços, xmlns próprio): o hash é do
 * trecho isolado com xmlns; no documento final o xmlns é herdado da
 * raiz e sai do inf*.
 */
export function signEnveloped(
  rootName: string,
  inf: { id: string; xml: string },
  cert: Pick<CertificateMaterial, 'privateKeyPem' | 'certificatePem'>,
): string {
  const DS = 'http://www.w3.org/2000/09/xmldsig#';
  const digest = createHash('sha1').update(inf.xml, 'utf8').digest('base64');
  const signedInfo = `<SignedInfo xmlns="${DS}">`
    + '<CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></CanonicalizationMethod>'
    + '<SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"></SignatureMethod>'
    + `<Reference URI="#${inf.id}">`
    + '<Transforms>'
    + '<Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></Transform>'
    + '<Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></Transform>'
    + '</Transforms>'
    + '<DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"></DigestMethod>'
    + `<DigestValue>${digest}</DigestValue></Reference></SignedInfo>`;
  const signature = createSign('RSA-SHA1').update(signedInfo, 'utf8').sign(cert.privateKeyPem, 'base64');
  const certB64 = cert.certificatePem.replace(/-----[^-]+-----|\s/g, '');
  const signatureXml = `<Signature xmlns="${DS}">`
    + signedInfo.replace(` xmlns="${DS}"`, '')
    + `<SignatureValue>${signature}</SignatureValue>`
    + `<KeyInfo><X509Data><X509Certificate>${certB64}</X509Certificate></X509Data></KeyInfo>`
    + '</Signature>';
  const infFinal = inf.xml.replace(` xmlns="${NFSE_NS}"`, '');
  return `<?xml version="1.0" encoding="UTF-8"?><${rootName} xmlns="${NFSE_NS}" versao="1.02">${infFinal}${signatureXml}</${rootName}>`;
}

export function gzipB64(xml: string): string {
  return gzipSync(Buffer.from(xml, 'utf8')).toString('base64');
}

export function gunzipB64(b64: string): string {
  return gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
}

/** Número humano da NFS-e dentro do XML autorizado (nNFSe/nDFSe). */
export function nfseNumberFromXml(xml: string): string {
  const m = xml.match(/<nNFSe>(\d+)<\/nNFSe>/) || xml.match(/<nDFSe>(\d+)<\/nDFSe>/);
  return m ? m[1] : '';
}

export interface SefinResult {
  status: number;
  json: Record<string, unknown> | null;
  networkError: boolean;
  /** Motivo curto da falha de rede (sem corpo/XML), p/ diagnóstico. */
  error?: string;
}

/** POST/GET na Sefin Nacional com mTLS do A1. Nunca loga corpo/XML. */
export async function sefinRequest(
  env: NfseEnvName,
  method: 'POST' | 'GET' | 'HEAD',
  path: string,
  cert: CertificateMaterial,
  body?: Record<string, unknown>,
): Promise<SefinResult> {
  const url = nfseBaseUrl(env) + path;
  const payload = body ? JSON.stringify(body) : '';
  // Na Edge Function (Deno) o node:https com pfx quebra o isolate
  // ("Bad file descriptor", 503 genérico e nota presa em "enviando",
  // 02/01/2027). O caminho certo lá é o cliente HTTP nativo do Deno
  // com certificado/chave em PEM. Fora da Edge (Node), segue o
  // node:https com pfx de sempre.
  const deno = (globalThis as unknown as {
    Deno?: {
      createHttpClient?: (opts: { cert: string; key: string; http1: boolean; http2: boolean }) => { close(): void };
      connectTls?: (opts: Record<string, unknown>) => Promise<{
        write(b: Uint8Array): Promise<number>;
        read(b: Uint8Array): Promise<number | null>;
        close(): void;
      }>;
    };
  }).Deno;
  // Transporte direto: socket TLS do Deno (mTLS + ALPN http/1.1 +
  // SNI do host) e HTTP/1.1 manual. O cliente fetch/hyper da Edge
  // tomava "Connection reset by peer" da Sefin mesmo forçando
  // HTTP/1.1 (02/01/2027); o caminho Node antigo (OpenSSL) falava.
  if (deno?.connectTls) {
    try {
      const u = new URL(url);
      const conn = await deno.connectTls({
        hostname: u.hostname,
        port: 443,
        cert: cert.chainPem || cert.certificatePem,
        key: cert.privateKeyPem,
        alpnProtocols: ['http/1.1'],
      });
      try {
        const head = [
          `${method} ${u.pathname + u.search} HTTP/1.1`,
          `Host: ${u.hostname}`,
          'Content-Type: application/json',
          'Accept: application/json',
          'User-Agent: KactusPDV/1.0',
          `Content-Length: ${Buffer.byteLength(payload)}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n');
        const reqBytes = Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(payload, 'utf8')]);
        let sent = 0;
        while (sent < reqBytes.length) sent += await conn.write(reqBytes.subarray(sent));
        const chunks: Buffer[] = [];
        const buf = new Uint8Array(16384);
        const deadline = Date.now() + 60_000;
        for (;;) {
          if (Date.now() > deadline) throw new Error('timeout lendo resposta da Sefin');
          const n = await conn.read(buf);
          if (n === null) break;
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        const sep = raw.indexOf('\r\n\r\n');
        if (sep < 0) throw new Error('resposta da Sefin sem cabeçalho HTTP');
        const status = Number((raw.slice(0, sep).match(/HTTP\/1\.[01] (\d{3})/) || [])[1] || 0);
        let bodyText = raw.slice(sep + 4);
        if (/transfer-encoding:\s*chunked/i.test(raw.slice(0, sep))) {
          let out = '';
          let rest = bodyText;
          for (;;) {
            const eol = rest.indexOf('\r\n');
            if (eol < 0) break;
            const size = parseInt(rest.slice(0, eol), 16);
            if (!size) break;
            out += rest.slice(eol + 2, eol + 2 + size);
            rest = rest.slice(eol + 2 + size + 2);
          }
          bodyText = out;
        }
        let json: Record<string, unknown> | null = null;
        try { json = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null; } catch { json = null; }
        return { status, json, networkError: false };
      } finally {
        try { conn.close(); } catch { /* já fechado */ }
      }
    } catch (e) {
      return { status: 0, json: null, networkError: true, error: String(e instanceof Error ? e.message : e).slice(0, 200) };
    }
  }
  if (deno?.createHttpClient) {
    let client: { close(): void } | undefined;
    try {
      // A Sefin (produção restrita) derruba o stream HTTP/2 do cliente
      // Deno ("http2 error: stream error received: end", 02/01/2027,
      // notas presas em "enviando"). Forçar HTTP/1.1 no ALPN.
      client = deno.createHttpClient({
        cert: cert.chainPem || cert.certificatePem,
        key: cert.privateKeyPem,
        http1: true,
        http2: false,
      });
      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'KactusPDV/1.0',
          ...(payload ? { 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        },
        ...(payload ? { body: payload } : {}),
        signal: AbortSignal.timeout(60_000),
        // @ts-expect-error client é extensão do fetch do Deno
        client,
      });
      const text = await res.text();
      let json: Record<string, unknown> | null = null;
      try { json = text ? (JSON.parse(text) as Record<string, unknown>) : null; } catch { json = null; }
      return { status: res.status, json, networkError: false };
    } catch (e) {
      return { status: 0, json: null, networkError: true, error: String(e instanceof Error ? e.message : e).slice(0, 200) };
    } finally {
      try { client?.close(); } catch { /* já fechado */ }
    }
  }
  const parsed = new URL(url);
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        hostname: parsed.hostname,
        path: parsed.pathname + parsed.search,
        method,
        pfx: cert.pfx,
        passphrase: cert.passphrase,
        timeout: 60_000,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> | null = null;
          try { json = text ? (JSON.parse(text) as Record<string, unknown>) : null; } catch { json = null; }
          resolve({ status: res.statusCode || 0, json, networkError: false });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, json: null, networkError: true, error: String(e?.message || e).slice(0, 200) }));
    if (payload) req.write(payload);
    req.end();
  });
}

/** Erros da Sefin em linguagem simples, sem perder código/motivo. */
export function sefinErrorText(json: Record<string, unknown> | null, status: number): string {
  const raw = json?.erros ?? json?.erro ?? json?.mensagens ?? json?.message ?? json?.error;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const parts = list.map((e) => {
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object') {
      const o = e as Record<string, unknown>;
      const code = String(o.codigo ?? o.code ?? o.Codigo ?? '').trim();
      const msg = String(o.descricao ?? o.mensagem ?? o.message ?? o.Descricao ?? o.Mensagem ?? '').trim();
      return [code, msg].filter(Boolean).join(': ');
    }
    return '';
  }).filter(Boolean);
  if (parts.length) return parts.join(' | ').slice(0, 1000);
  return `A Sefin Nacional recusou sem detalhe (HTTP ${status}). Confira a configuração fiscal e tente de novo — o rascunho ficou guardado.`;
}
