// Certificado A1 da NFS-e: instalação segura pelo PDV (31/12/2026).
//
// O Dono envia o .pfx/.p12 e a senha num formulário HTTPS dentro do
// PDV (nunca no chat). O servidor valida titular/CNPJ, validade,
// cadeia e chave privada, e guarda arquivo e senha CRIPTOGRAFADOS
// (AES-256-GCM, AAD separado) numa tabela fechada (só service_role).
// A chave de criptografia vive só na variável sensível do servidor
// NFSE_CERT_ENCRYPTION_KEY — fora do banco, do repo e da tela.
// Nada aqui devolve arquivo, senha ou chave para o cliente/log.
import forge from 'node-forge';
import { decryptSecret } from './secretCrypto.js';
import type { CertificateMaterial } from './nfse.js';

export const CERT_KEY_ENV = 'NFSE_CERT_ENCRYPTION_KEY';
const MAX_PFX_BYTES = 256 * 1024;

export type CertificateRelationship =
  | 'proprio'
  | 'responsavel_legal'
  | 'procurador'
  | 'mesma_raiz';

export interface CertificateInfo {
  subject: string;
  /** Documento do titular (CNPJ do e-CNPJ ou CPF do e-CPF). */
  cnpj: string;
  holderKind: 'cnpj' | 'cpf';
  relationship: CertificateRelationship;
  issuer: string;
  validFrom: string;
  validTo: string;
  chainCount: number;
  chainWarning: string;
}

export type CertValidation =
  | { ok: true; info: CertificateInfo; material: CertificateMaterial }
  | { ok: false; error: string };

export { secretEncryptionReady as certificateEncryptionReady, encryptSecret, decryptSecret } from './secretCrypto.js';
export const CERT_PFX_AAD = 'kactus-pdv:nfse-cert:pfx:v1';
export const CERT_PASSWORD_AAD = 'kactus-pdv:nfse-cert:password:v1';

function attrValue(cert: forge.pki.Certificate, name: string): string {
  const attr = cert.subject.getField({ name }) as { value?: unknown } | null;
  return typeof attr?.value === 'string' ? attr.value : '';
}

function issuerName(cert: forge.pki.Certificate): string {
  const attr = cert.issuer.getField({ name: 'commonName' }) as { value?: unknown } | null;
  return typeof attr?.value === 'string' ? attr.value : '';
}

/** Dígito verificador de CPF/CNPJ: evita ler número qualquer do certificado. */
export function validCpf(digits: string): boolean {
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  for (const size of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Number(digits[i]) * (size + 1 - i);
    const check = (sum * 10) % 11 % 10;
    if (check !== Number(digits[size])) return false;
  }
  return true;
}

export function validCnpj(digits: string): boolean {
  if (!/^\d{14}$/.test(digits) || /^(\d)\1{13}$/.test(digits)) return false;
  for (const size of [12, 13]) {
    let sum = 0;
    let weight = size - 7;
    for (let i = 0; i < size; i++) {
      sum += Number(digits[i]) * weight;
      weight = weight === 2 ? 9 : weight - 1;
    }
    const rest = sum % 11;
    const check = rest < 2 ? 0 : 11 - rest;
    if (check !== Number(digits[size])) return false;
  }
  return true;
}

export function maskDocument(digits: string): string {
  const d = digits.replace(/\D/g, '');
  if (d.length === 14) return `${d.slice(0, 2)}.***.***/${d.slice(8, 12)}-${d.slice(12)}`;
  if (d.length === 11) return `***.***.${d.slice(6, 9)}-${d.slice(9)}`;
  return 'documento não identificado';
}

interface HolderIdentity { kind: 'cnpj' | 'cpf'; digits: string; source: string }

/**
 * OtherName do SAN no padrão ICP-Brasil (OID 2.16.76.1.3.x):
 *  .1 dados da pessoa física (nascimento 8 + CPF 11 + …)
 *  .3 CNPJ do titular do e-CNPJ
 *  .4 dados do responsável pelo e-CNPJ (nascimento 8 + CPF 11 + …)
 * O node-forge não entrega o OID do OtherName, então o DER da
 * extensão é lido direto — é esse o campo que a Sefin confronta
 * com o emitente da DPS (erro E0718).
 */
function sanOtherNames(cert: forge.pki.Certificate): Array<{ oid: string; value: string }> {
  const out: Array<{ oid: string; value: string }> = [];
  const ext = (cert.extensions || []).find((e) => e.id === '2.5.29.17');
  if (!ext || typeof ext.value !== 'string') return out;
  try {
    const seq = forge.asn1.fromDer(ext.value);
    for (const gn of seq.value as forge.asn1.Asn1[]) {
      // GeneralName [0] otherName: SEQUENCE { OID, [0] valor }
      if (gn.tagClass !== forge.asn1.Class.CONTEXT_SPECIFIC || gn.type !== 0) continue;
      const parts = gn.value as forge.asn1.Asn1[];
      if (!Array.isArray(parts) || parts.length < 2) continue;
      const oid = forge.asn1.derToOid(parts[0].value as string);
      let val = parts[1];
      // [0] explícito envolve o valor (UTF8/Printable/IA5)
      if (val.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC && Array.isArray(val.value)) {
        val = (val.value as forge.asn1.Asn1[])[0];
      }
      if (val && typeof val.value === 'string') out.push({ oid, value: val.value });
    }
  } catch { /* SAN ilegível: CN/serialNumber ainda podem identificar */ }
  return out;
}

/**
 * Identidades do titular em todos os campos padrão ICP-Brasil,
 * na ordem de confiança: SAN OtherName, CN "NOME:documento" e
 * serialNumber do subject. Só entra documento com dígito
 * verificador válido — número solto de outro campo não vira CNPJ.
 */
function identitiesFromCertificate(cert: forge.pki.Certificate): HolderIdentity[] {
  const found: HolderIdentity[] = [];
  const add = (kind: 'cnpj' | 'cpf', digits: string, source: string) => {
    const ok = kind === 'cnpj' ? validCnpj(digits) : validCpf(digits);
    if (ok && !found.some((f) => f.kind === kind && f.digits === digits)) {
      found.push({ kind, digits, source });
    }
  };
  for (const { oid, value } of sanOtherNames(cert)) {
    const digits = value.replace(/\D/g, '');
    if (oid === '2.16.76.1.3.3') add('cnpj', digits.slice(0, 14), 'san-cnpj');
    else if (oid === '2.16.76.1.3.1') add('cpf', digits.slice(8, 19), 'san-pf');
    // .4 é o responsável pelo e-CNPJ, não o titular: não entra aqui.
  }
  const cn = attrValue(cert, 'commonName');
  const cnDoc = cn.includes(':') ? cn.split(':').pop()!.replace(/\D/g, '') : '';
  if (cnDoc.length === 14) add('cnpj', cnDoc, 'cn');
  else if (cnDoc.length === 11) add('cpf', cnDoc, 'cn');
  for (const attr of cert.subject.attributes) {
    if (typeof attr.value !== 'string') continue;
    const digits = attr.value.replace(/\D/g, '');
    const isSerial = attr.type === '2.5.4.5' || attr.shortName === 'serialNumber' || attr.name === 'serialNumber';
    if (isSerial && digits.length === 14) add('cnpj', digits, 'serial');
    else if (isSerial && digits.length === 11) add('cpf', digits, 'serial');
  }
  // SAN genérico sem OID (algumas ACs): só com dígito verificador.
  try {
    const san = cert.getExtension('subjectAltName') as
      | { altNames?: Array<{ type?: number; value?: unknown }> }
      | null;
    for (const alt of san?.altNames || []) {
      if (typeof alt.value !== 'string') continue;
      const digits = alt.value.replace(/\D/g, '');
      if (digits.length === 14) add('cnpj', digits, 'san');
      else if (digits.length === 11) add('cpf', digits, 'san');
    }
  } catch { /* idem */ }
  return found;
}

function sameRsaKey(
  key: forge.pki.rsa.PrivateKey,
  cert: forge.pki.Certificate,
): boolean {
  const pub = cert.publicKey as forge.pki.rsa.PublicKey;
  return Boolean(pub?.n && key?.n && pub.n.equals(key.n) && pub.e.equals(key.e));
}

/**
 * Valida o .pfx enviado: abre com a senha, exige chave privada que
 * casa com o certificado do titular, CNPJ igual ao da loja,
 * validade vigente e cadeia íntegra quando presente no arquivo.
 * Erros em linguagem simples, sem vazar detalhe do arquivo.
 */
export function validateCertificate(
  pfx: Buffer,
  passphrase: string,
  shopCnpjDigits: string,
  now = new Date(),
  relationship: CertificateRelationship = 'proprio',
): CertValidation {
  if (!pfx.length || pfx.length > MAX_PFX_BYTES) {
    return { ok: false, error: 'Arquivo de certificado vazio ou grande demais. Envie o .pfx/.p12 original do certificado A1.' };
  }
  if (!passphrase) {
    return { ok: false, error: 'Informe a senha do certificado.' };
  }
  let pkcs12: forge.pkcs12.Pkcs12Pfx;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')));
    pkcs12 = forge.pkcs12.pkcs12FromAsn1(asn1, passphrase);
  } catch {
    return { ok: false, error: 'Não consegui abrir o certificado: senha incorreta ou arquivo inválido. Confira e tente de novo.' };
  }
  const keyBags = pkcs12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || [];
  const plainKeyBags = pkcs12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || [];
  const certBags = pkcs12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const key = [...keyBags, ...plainKeyBags].find((b) => b.key)?.key as forge.pki.rsa.PrivateKey | undefined;
  const certs = certBags.map((b) => b.cert).filter(Boolean) as forge.pki.Certificate[];
  if (!key) {
    return { ok: false, error: 'Esse arquivo não tem a chave privada do certificado (parece só o certificado público). Envie o .pfx/.p12 completo do A1.' };
  }
  const leaf = certs.find((c) => sameRsaKey(key, c));
  if (!leaf) {
    return { ok: false, error: 'A chave privada do arquivo não casa com nenhum certificado dele. Envie o .pfx/.p12 original, sem converter.' };
  }
  const identities = identitiesFromCertificate(leaf);
  const shop = shopCnpjDigits.replace(/\D/g, '');
  const own = identities.find((i) => i.kind === 'cnpj' && i.digits === shop);
  const holder = own || identities[0];
  if (!holder) {
    return { ok: false, error: 'Não achei CPF nem CNPJ do titular nesse certificado. Ele precisa ser o e-CNPJ A1 da loja ou o e-CPF A1 do responsável legal/procurador.' };
  }
  const cnpj = holder.digits;
  // Regra oficial NFS-e (FAQ 17.2/17.7/28.4): a assinatura tem que
  // ser do emitente, salvo procuração eletrônica vigente na Receita
  // ou representação legal (responsável legal no cadastro do CNPJ,
  // mesma raiz matriz/filial). Sem vínculo, a Sefin rejeita E0718.
  let effective: CertificateRelationship = 'proprio';
  if (!own && shop.length === 14) {
    const sameRoot = holder.kind === 'cnpj' && holder.digits.slice(0, 8) === shop.slice(0, 8);
    const holderLabel = holder.kind === 'cnpj' ? `CNPJ ${maskDocument(holder.digits)}` : `CPF ${maskDocument(holder.digits)}`;
    const shopLabel = `CNPJ da loja ${maskDocument(shop)}`;
    if (relationship === 'mesma_raiz' && sameRoot) {
      effective = 'mesma_raiz';
    } else if (relationship === 'responsavel_legal' && holder.kind === 'cpf') {
      effective = 'responsavel_legal';
    } else if (relationship === 'procurador') {
      effective = 'procurador';
    } else if (holder.kind === 'cpf') {
      return { ok: false, error: `Esse certificado é um e-CPF (${holderLabel}), não o e-CNPJ da loja (${shopLabel}). Se ele é do responsável legal da loja no cadastro do CNPJ, ou de procurador com procuração eletrônica da NFS-e vigente na Receita Federal, escolha essa opção na tela e instale de novo. Sem esse vínculo, a nota é rejeitada (E0718).` };
    } else if (sameRoot) {
      return { ok: false, error: `Esse certificado é de outra empresa da mesma raiz (${holderLabel}; ${shopLabel}). Matriz/filial pode assinar: escolha "outra empresa da mesma raiz (matriz/filial)" na tela e instale de novo.` };
    } else {
      return { ok: false, error: `O CNPJ desse certificado (${holderLabel}) é diferente do ${shopLabel} em Dados da loja. Confira se enviou o certificado certo. Só instale certificado de outra empresa se ela tiver procuração eletrônica da NFS-e vigente na Receita Federal em nome da loja — nesse caso escolha "procurador" na tela.` };
    }
  }
  const validFrom = leaf.validity.notBefore;
  const validTo = leaf.validity.notAfter;
  if (now < validFrom) {
    return { ok: false, error: `Esse certificado ainda não está vigente (começa em ${validFrom.toLocaleDateString('pt-BR')}).` };
  }
  if (now > validTo) {
    return { ok: false, error: `Esse certificado venceu em ${validTo.toLocaleDateString('pt-BR')}. Renove o A1 e envie o novo.` };
  }
  // Cadeia: se o emissor veio no arquivo, a assinatura tem que fechar.
  const chain = certs.filter((c) => c !== leaf);
  const issuerCert = chain.find((c) => c.subject.hash === leaf.issuer.hash)
    || chain.find((c) => issuerName(leaf) && attrValue(c, 'commonName') === issuerName(leaf));
  let chainWarning = '';
  if (issuerCert) {
    try {
      if (!issuerCert.verify(leaf)) {
        return { ok: false, error: 'A cadeia desse certificado não fecha (assinatura do emissor inválida). Envie o .pfx/.p12 original da certificadora.' };
      }
    } catch {
      return { ok: false, error: 'A cadeia desse certificado não fecha (assinatura do emissor inválida). Envie o .pfx/.p12 original da certificadora.' };
    }
  } else if (chain.length === 0) {
    chainWarning = 'O arquivo veio sem a cadeia da certificadora. Se a Sefin recusar a conexão, baixe o .pfx completo na certificadora e troque aqui.';
  }
  if (leaf.isIssuer(leaf)) {
    return { ok: false, error: 'Esse é um certificado autoassinado, não o e-CNPJ A1 da certificadora. Envie o .pfx/.p12 oficial da loja.' };
  }
  return {
    ok: true,
    info: {
      subject: attrValue(leaf, 'commonName') || 'Titular do certificado',
      cnpj,
      holderKind: holder.kind,
      relationship: effective,
      issuer: issuerName(leaf),
      validFrom: validFrom.toISOString(),
      validTo: validTo.toISOString(),
      chainCount: chain.length,
      chainWarning,
    },
    material: {
      pfx,
      passphrase,
      privateKeyPem: forge.pki.privateKeyToPem(key),
      certificatePem: forge.pki.certificateToPem(leaf),
      chainPem: [leaf, ...chain].map((c) => forge.pki.certificateToPem(c)).join(''),
    },
  };
}

/** Linha guardada no banco (só ciphertext + metadado público). */
export interface StoredCertificateRow {
  pfx_ciphertext?: unknown;
  password_ciphertext?: unknown;
  subject?: unknown;
  cnpj?: unknown;
  holder_kind?: unknown;
  relationship?: unknown;
  issuer?: unknown;
  valid_from?: unknown;
  valid_to?: unknown;
  chain_count?: unknown;
  chain_warning?: unknown;
  installed_at?: unknown;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** O que a tela do Dono pode ver: titular, CNPJ mascarado e validade. */
export function publicCertificate(row: StoredCertificateRow | undefined | null) {
  if (!row || !str(row.pfx_ciphertext)) return null;
  const cnpj = str(row.cnpj).replace(/\D/g, '');
  const relationship = str(row.relationship) || 'proprio';
  return {
    installed: true,
    subject: str(row.subject),
    cnpjMasked: maskDocument(cnpj),
    holderKind: str(row.holder_kind) || (cnpj.length === 11 ? 'cpf' : 'cnpj'),
    relationship,
    relationshipWarning: relationship === 'proprio' ? ''
      : 'Certificado de representante: a emissão depende do vínculo vigente (responsável legal no cadastro do CNPJ, procuração eletrônica da NFS-e na Receita ou mesma raiz). Sem vínculo, a Sefin rejeita com E0718.',
    issuer: str(row.issuer),
    validFrom: str(row.valid_from),
    validTo: str(row.valid_to),
    chainCount: typeof row.chain_count === 'number' ? row.chain_count : 0,
    chainWarning: str(row.chain_warning),
    installedAt: str(row.installed_at),
  };
}

/** Descriptografa e revalida para uso na emissão; null se algo falhar. */
export function certificateFromStored(
  env: Record<string, string | undefined>,
  row: StoredCertificateRow | undefined | null,
  shopCnpjDigits: string,
): CertificateMaterial | null {
  if (!row) return null;
  const pfx = decryptSecret(env, CERT_PFX_AAD, str(row.pfx_ciphertext));
  const password = decryptSecret(env, CERT_PASSWORD_AAD, str(row.password_ciphertext));
  if (!pfx || !password) return null;
  const rel = str(row.relationship) as CertificateRelationship;
  const validated = validateCertificate(
    pfx, password.toString('utf8'), shopCnpjDigits, new Date(),
    ['responsavel_legal', 'procurador', 'mesma_raiz'].includes(rel) ? rel : 'proprio',
  );
  return validated.ok ? validated.material : null;
}
