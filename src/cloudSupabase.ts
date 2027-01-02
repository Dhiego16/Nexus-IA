// Backend Supabase (migração Firestore → Supabase, 30/12/2026).
//
// Mesmo contrato do cloudFirestore.ts (loginWithCustomToken/getIdToken/
// signOutCloud/initCloud/reserve*/claim/heartbeat/DataEpochChangedError),
// para a fachada src/cloud.ts trocar o transporte sem tocar nas telas.
// O modelo local (DB/cloudSync) NÃO muda: diff por entidade, patches por
// campo, stockDeltas, outbox offline, época/anti-ressurreição e aviso só
// para quem não fez a mudança continuam os mesmos. O que muda é o fio:
//
// - Tabelas NORMALIZADAS por entidade (schema-supabase.sql), mapeamento
//   campo a campo abaixo — nada de documento jsonb. Fotos da OS moram em
//   order_photos (fora do Realtime, busca sob demanda ao abrir a OS).
// - Login continua POST /api/login; o servidor devolve JWT curto (1h)
//   aceito por PostgREST/Realtime + cookie httpOnly de renovação
//   (POST /api/refresh, POST /api/logout). JWT/PIN nunca vão para
//   localStorage — token só em memória, renovação agendada antes de
//   expirar. Erro de infra no login continua 503 honesto no servidor;
//   aqui, token de outro backend (divergência de flag) falha fechado.
// - Leitura inicial cache-first: a tela já abriu do backup local; aqui,
//   com cursor válido do log de mudanças (sync_changes) e mesma época,
//   busca só o delta (upserts + tombstones de delete); sem cursor,
//   leitura completa PAGINADA (PostgREST corta em 1.000 linhas).
// - Realtime: um canal, um binding por tabela, eventos em buffer até a
//   primeira sincronização; canal caído reinscreve com espera crescente
//   e rebusta o delta desde o cursor antes de voltar a 'online'.
// - Escrita: upsert em lote por tabela (ordem segura de FK), patch só
//   dos campos alterados, delete, estoque via RPC adjust_stock (delta
//   atômico), número via RPC reserve_*_number, claim via RPC
//   claim_notification. Toda escrita carrega o header x-pdv-epoch
//   (trava de geração do schema) e o id do diff (idempotência).
//
// Contrato com o back-end: contrato-backend.md + schema normalizado
// (sync_changes com tombstones, applied_diffs, RPC apply_diff
// transacional, reserve_*/adjust_stock/claim_*/whatsapp_*).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { DB, OrderPhoto } from './types';
import {
  applyPendingDiffs,
  chunkWrites,
  cloudIsEmpty,
  COLLECTIONS,
  DataEpochChangedError,
  dbToDocs,
  decideMigration,
  describeSyncError,
  diffDB,
  diffIsEmpty,
  diffTouchedKeys,
  docsToDb,
  isValidSupabasePublicKey,
  emptyCloudDocs,
  outboxStorageKey,
  parseOutbox,
  pendingWriteCount,
  restampCompatibilitiesDiff,
  serializeOutbox,
  type CloudDocs,
  type CloudHandle,
  type CloudStatus,
  type Diff,
} from './cloudSync';
import { setSnapshotSyncMeta } from './localSnapshot';
import {
  ECO_MODE_MS, ecoActive, HEARTBEAT_INTERVAL_MS, isQuotaError,
  listenerRetryDelay, outboxRetryDelay,
} from './quotaGuard';
import type { SenderHeartbeat } from './whatsappSender';

export { DataEpochChangedError };
export type { CloudHandle, CloudStatus };

// =====================================================================
// Mapeamento campo a campo: documento local (cloudSync) <-> linha
// normalizada (schema-supabase.sql). Puro/testável (tests/supabaseSync).
// Regras: '' em campo opcional vira null na coluna e volta ''/ausente;
// numeric volta como número; timestamptz volta ISO; data_epoch é coluna
// (nunca dentro do documento local); PIN nunca sobe (users sem pin).
// =====================================================================

/** Coleção local -> tabela. cashSessions vira cash_sessions. */
export const TABLE_BY_COLLECTION: Record<string, string> = {
  users: 'users',
  customers: 'customers',
  products: 'products',
  orders: 'orders',
  sales: 'sales',
  expenses: 'expenses',
  cashSessions: 'cash_sessions',
  notifications: 'notifications',
  compatibilities: 'compatibilities',
  subscriptions: 'subscriptions',
  deviceSales: 'device_sales',
  receivables: 'receivables',
  commissionRules: 'commission_rules',
};
export const COLLECTION_BY_TABLE: Record<string, string> = Object.fromEntries(
  Object.entries(TABLE_BY_COLLECTION).map(([c, t]) => [t, c]),
);

/** Ordem segura de escrita (FK): quem é referenciado sobe primeiro;
 * delete vai na ordem inversa. */
export const WRITE_ORDER = [
  'users', 'customers', 'products', 'subscriptions', 'compatibilities',
  'orders', 'sales', 'deviceSales', 'receivables', 'commissionRules', 'expenses', 'cashSessions', 'notifications',
] as const;

type Doc = Record<string, unknown>;
type Row = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const strOrNull = (v: unknown): string | null => {
  const s = str(v).trim();
  return s ? str(v) : null;
};
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const int = (v: unknown): number => Math.trunc(num(v));
const bool = (v: unknown): boolean => v === true;
/** timestamptz -> ISO com Z (formato que o DB local sempre usou). */
const iso = (v: unknown): string => {
  const s = str(v);
  if (!s) return '';
  const t = Date.parse(s);
  return Number.isNaN(t) ? s : new Date(t).toISOString();
};
const isoOrNull = (v: unknown): string | null => {
  const s = iso(v);
  return s || null;
};
/** Coluna date -> 'YYYY-MM-DD' (sem fuso, como o modelo local). */
const dateOnly = (v: unknown): string => str(v).slice(0, 10);

/** Documento local -> linha da tabela. `partial` = patch (só os campos
 * presentes no documento entram; id/data_epoch sempre). Fotos da OS NÃO
 * entram na linha de orders — ver photoRowsFromDoc. */
export function docToRow(collection: string, id: string, doc: Doc, epoch: number, partial = false): Row {
  const has = (k: string) => !partial || k in doc;
  const row: Row = { id };
  const put = (col: string, key: string, value: unknown) => {
    if (has(key)) row[col] = value;
  };
  switch (collection) {
    case 'users':
      // Sem pin (nunca sobe), sem active/auth_uuid (servidor é dono:
      // upsert não pode reativar usuário desativado nem trocar o sub).
      put('name', 'name', str(doc.name));
      put('role', 'role', str(doc.role) || 'caixa');
      break;
    case 'customers':
      put('name', 'name', str(doc.name));
      put('phone', 'phone', str(doc.phone));
      put('cpf', 'cpf', strOrNull(doc.cpf));
      put('address', 'address', strOrNull(doc.address));
      put('last_contacted_at', 'lastContactedAt', isoOrNull(doc.lastContactedAt));
      put('legacy_id', 'legacyId', strOrNull(doc.legacyId));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'products':
      put('name', 'name', str(doc.name));
      put('category', 'category', doc.category === 'acessorio' ? 'acessorio' : 'peca');
      put('cost', 'cost', num(doc.cost));
      put('price', 'price', num(doc.price));
      put('stock', 'stock', int(doc.stock));
      put('min_stock', 'minStock', int(doc.minStock));
      put('target_stock', 'targetStock', doc.targetStock == null ? null : int(doc.targetStock));
      put('supplier', 'supplier', strOrNull(doc.supplier));
      put('barcode', 'barcode', strOrNull(doc.barcode));
      put('legacy_id', 'legacyId', strOrNull(doc.legacyId));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'orders':
      put('number', 'number', int(doc.number));
      put('customer_id', 'customerId', strOrNull(doc.customerId));
      put('technician_id', 'technicianId', strOrNull(doc.technicianId));
      put('device_brand', 'deviceBrand', str(doc.deviceBrand));
      put('device_model', 'deviceModel', str(doc.deviceModel));
      put('imei', 'imei', str(doc.imei));
      put('device_password', 'devicePassword', str(doc.devicePassword));
      put('defect', 'defect', str(doc.defect));
      put('diagnosis', 'diagnosis', str(doc.diagnosis));
      put('service_done', 'serviceDone', str(doc.serviceDone));
      put('priority', 'priority', str(doc.priority) || 'Normal');
      put('status', 'status', str(doc.status) || 'Recebido');
      put('status_changed_at', 'statusChangedAt', isoOrNull(doc.statusChangedAt));
      put('warranty_of_order_id', 'warrantyOfOrderId', strOrNull(doc.warrantyOfOrderId));
      put('has_chip', 'hasChip', typeof doc.hasChip === 'boolean' ? doc.hasChip : null);
      put('expected_date', 'expectedDate', str(doc.expectedDate));
      put('labor_cost', 'laborCost', num(doc.laborCost));
      put('discount', 'discount', num(doc.discount));
      put('parts', 'parts', Array.isArray(doc.parts) ? doc.parts : []);
      put('paid', 'paid', bool(doc.paid));
      put('payment_method', 'paymentMethod', str(doc.paymentMethod));
      put('internal_notes', 'internalNotes', str(doc.internalNotes));
      put('delivered_at', 'deliveredAt', isoOrNull(doc.deliveredAt));
      put('legacy_id', 'legacyId', strOrNull(doc.legacyId));
      put('legacy_number', 'legacyNumber', doc.legacyNumber == null ? null : int(doc.legacyNumber));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'sales':
      put('number', 'number', int(doc.number));
      put('items', 'items', Array.isArray(doc.items) ? doc.items : []);
      put('subtotal', 'subtotal', num(doc.subtotal));
      put('discount', 'discount', num(doc.discount));
      put('total', 'total', num(doc.total));
      put('payment_method', 'paymentMethod', str(doc.paymentMethod));
      put('change_amount', 'change', num(doc.change));
      put('order_id', 'orderId', strOrNull(doc.orderId));
      put('order_ids', 'orderIds', Array.isArray(doc.orderIds) ? doc.orderIds.map(str) : []);
      put('customer_id', 'customerId', strOrNull(doc.customerId));
      put('cashier', 'cashier', str(doc.cashier));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'expenses':
      put('description', 'description', str(doc.description));
      put('amount', 'amount', num(doc.amount));
      put('kind', 'kind', ['despesa', 'sangria', 'suprimento'].includes(str(doc.kind)) ? str(doc.kind) : 'despesa');
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'cashSessions':
      put('opened_at', 'openedAt', isoOrNull(doc.openedAt) ?? undefined);
      put('closed_at', 'closedAt', isoOrNull(doc.closedAt));
      put('opening_balance', 'openingBalance', num(doc.openingBalance));
      put('closing_balance', 'closingBalance', doc.closingBalance == null ? null : num(doc.closingBalance));
      put('opened_by', 'openedBy', str(doc.openedBy));
      put('closed_by', 'closedBy', strOrNull(doc.closedBy));
      break;
    case 'notifications': {
      const createdBy = (doc.createdBy ?? {}) as Doc;
      put('kind', 'kind', doc.kind === 'unitv' ? 'unitv' : 'os');
      put('reminder_type', 'reminderType', doc.reminderType === 'os-parada' || doc.reminderType === 'conta-receber' ? doc.reminderType : null);
      put('receivable_id', 'receivableId', strOrNull(doc.receivableId));
      put('installment_id', 'installmentId', strOrNull(doc.installmentId));
      put('subscription_id', 'subscriptionId', strOrNull(doc.subscriptionId));
      put('unitv_stage', 'unitvStage', strOrNull(doc.unitvStage));
      put('cycle_expires_at', 'cycleExpiresAt', doc.cycleExpiresAt ? dateOnly(doc.cycleExpiresAt) : null);
      put('title', 'title', strOrNull(doc.title));
      put('order_id', 'orderId', strOrNull(doc.orderId));
      put('order_number', 'orderNumber', doc.orderNumber == null ? null : int(doc.orderNumber));
      put('phone', 'phone', str(doc.phone));
      put('message', 'message', str(doc.message));
      put('status', 'status', str(doc.status) || 'pendente');
      if (has('createdBy')) {
        row.created_by_id = strOrNull(createdBy.id);
        row.created_by_name = strOrNull(createdBy.name);
      }
      put('sent_via', 'sentVia', strOrNull(doc.sentVia));
      put('sent_at', 'sentAt', isoOrNull(doc.sentAt));
      put('auto_error', 'autoError', strOrNull(doc.autoError));
      put('official_message_id', 'officialMessageId', strOrNull(doc.officialMessageId));
      put('official_status', 'officialStatus', strOrNull(doc.officialStatus));
      put('official_delivered_at', 'officialDeliveredAt', isoOrNull(doc.officialDeliveredAt));
      put('official_read_at', 'officialReadAt', isoOrNull(doc.officialReadAt));
      put('official_error', 'officialError', strOrNull(doc.officialError));
      put('claim_by', 'claimBy', strOrNull(doc.claimBy));
      put('claim_name', 'claimNome', strOrNull(doc.claimNome));
      put('claim_at', 'claimAt', isoOrNull(doc.claimAt));
      put('claim_until', 'claimUntil', isoOrNull(doc.claimUntil));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    }
    case 'compatibilities':
      put('kind', 'kind', doc.kind === 'pelicula' ? 'pelicula' : 'capa');
      put('models', 'models', Array.isArray(doc.models) ? doc.models.map(str) : []);
      put('confidence', 'confidence', doc.confidence === 'media' ? 'media' : 'alta');
      put('note', 'note', str(doc.note));
      row.source = 'loja';
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'subscriptions':
      put('name', 'name', strOrNull(doc.name));
      put('phone', 'phone', strOrNull(doc.phone));
      put('customer_id', 'customerId', strOrNull(doc.customerId));
      put('plan', 'plan', ['mensal', 'trimestral', 'anual'].includes(str(doc.plan)) ? str(doc.plan) : 'mensal');
      put('price', 'price', num(doc.price));
      put('started_at', 'startedAt', doc.startedAt ? dateOnly(doc.startedAt) : null);
      put('expires_at', 'expiresAt', doc.expiresAt ? dateOnly(doc.expiresAt) : null);
      put('username', 'username', str(doc.username));
      put('last_renewed_at', 'lastRenewedAt', isoOrNull(doc.lastRenewedAt));
      put('last_renewal_source', 'lastRenewalSource', doc.lastRenewalSource === 'painel' || doc.lastRenewalSource === 'pdv' ? doc.lastRenewalSource : null);
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'deviceSales':
      // imei_digits é coluna gerada no banco (índice único do IMEI):
      // nunca sobe daqui — apply_diff recusaria coluna gerada.
      put('number', 'number', int(doc.number));
      put('customer_id', 'customerId', strOrNull(doc.customerId));
      put('customer_name', 'customerName', str(doc.customerName));
      put('customer_phone', 'customerPhone', str(doc.customerPhone));
      put('customer_cpf', 'customerCpf', strOrNull(doc.customerCpf));
      put('device_brand', 'deviceBrand', str(doc.deviceBrand));
      put('device_model', 'deviceModel', str(doc.deviceModel));
      put('imei', 'imei', str(doc.imei).trim());
      put('condition', 'condition', doc.condition === 'seminovo' ? 'seminovo' : 'novo');
      put('price', 'price', num(doc.price));
      put('payment_method', 'paymentMethod', str(doc.paymentMethod));
      put('warranty_months', 'warrantyMonths', int(doc.warrantyMonths));
      put('cashier', 'cashier', str(doc.cashier));
      put('sale_id', 'saleId', strOrNull(doc.saleId));
      put('legacy_id', 'legacyId', strOrNull(doc.legacyId));
      put('review_note', 'reviewNote', strOrNull(doc.reviewNote));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'receivables':
      put('customer_id', 'customerId', strOrNull(doc.customerId));
      put('customer_name', 'customerName', str(doc.customerName));
      put('customer_phone', 'customerPhone', str(doc.customerPhone));
      put('source_type', 'sourceType', ['os','venda','aparelho','manual'].includes(str(doc.sourceType)) ? str(doc.sourceType) : 'manual');
      put('source_id', 'sourceId', strOrNull(doc.sourceId));
      put('source_label', 'sourceLabel', str(doc.sourceLabel));
      put('description', 'description', str(doc.description));
      put('total_amount', 'totalAmount', num(doc.totalAmount));
      put('installments', 'installments', Array.isArray(doc.installments) ? doc.installments : []);
      put('status', 'status', ['aberta','parcial','paga','cancelada'].includes(str(doc.status)) ? str(doc.status) : 'aberta');
      put('created_by', 'createdBy', str(doc.createdBy));
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    case 'commissionRules':
      put('technician_id', 'technicianId', str(doc.technicianId));
      put('technician_name', 'technicianName', str(doc.technicianName));
      put('service_percent', 'servicePercent', num(doc.servicePercent));
      put('part_percent', 'partPercent', num(doc.partPercent));
      put('effective_from', 'effectiveFrom', str(doc.effectiveFrom).slice(0, 10) || null);
      put('created_at', 'createdAt', isoOrNull(doc.createdAt) ?? undefined);
      break;
    default:
      break;
  }
  // users/settings não têm data_epoch no schema; as demais tabelas de
  // dados exigem a geração atual (trigger guard_epoch).
  if (collection !== 'users') row.data_epoch = epoch;
  for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k];
  return row;
}

/** Linha da tabela -> documento local (sem data_epoch/updated_at/auth). */
export function rowToDoc(collection: string, row: Row): Doc {
  const id = str(row.id);
  switch (collection) {
    case 'users':
      return { id, name: str(row.name), role: str(row.role) };
    case 'customers':
      return {
        id, name: str(row.name), phone: str(row.phone),
        cpf: str(row.cpf), address: str(row.address),
        lastContactedAt: iso(row.last_contacted_at),
        ...(row.legacy_id ? { legacyId: str(row.legacy_id) } : {}),
        createdAt: iso(row.created_at),
      };
    case 'products':
      return {
        id, name: str(row.name),
        category: row.category === 'acessorio' ? 'acessorio' : 'peca',
        cost: num(row.cost), price: num(row.price),
        stock: int(row.stock), minStock: int(row.min_stock),
        ...(row.target_stock != null ? { targetStock: int(row.target_stock) } : {}),
        ...(row.supplier ? { supplier: str(row.supplier) } : {}),
        barcode: str(row.barcode),
        ...(row.legacy_id ? { legacyId: str(row.legacy_id) } : {}),
        createdAt: iso(row.created_at),
      };
    case 'orders':
      return {
        id, number: int(row.number),
        customerId: str(row.customer_id), technicianId: str(row.technician_id),
        deviceBrand: str(row.device_brand), deviceModel: str(row.device_model),
        imei: str(row.imei), devicePassword: str(row.device_password),
        defect: str(row.defect), diagnosis: str(row.diagnosis),
        serviceDone: str(row.service_done),
        priority: str(row.priority) || 'Normal',
        status: str(row.status) || 'Recebido',
        statusChangedAt: iso(row.status_changed_at),
        ...(row.warranty_of_order_id ? { warrantyOfOrderId: str(row.warranty_of_order_id) } : {}),
        hasChip: typeof row.has_chip === 'boolean' ? row.has_chip : null,
        expectedDate: str(row.expected_date),
        laborCost: num(row.labor_cost), discount: num(row.discount),
        parts: Array.isArray(row.parts) ? row.parts : [],
        paid: bool(row.paid), paymentMethod: str(row.payment_method),
        internalNotes: str(row.internal_notes),
        createdAt: iso(row.created_at), deliveredAt: iso(row.delivered_at),
        photos: [],
        ...(row.legacy_id ? { legacyId: str(row.legacy_id) } : {}),
        ...(row.legacy_number != null ? { legacyNumber: int(row.legacy_number) } : {}),
      };
    case 'sales':
      return {
        id, number: int(row.number),
        items: Array.isArray(row.items) ? row.items : [],
        subtotal: num(row.subtotal), discount: num(row.discount), total: num(row.total),
        paymentMethod: str(row.payment_method), change: num(row.change_amount),
        orderId: row.order_id ? str(row.order_id) : null,
        orderIds: Array.isArray(row.order_ids) ? row.order_ids.map(str) : [],
        customerId: row.customer_id ? str(row.customer_id) : null,
        cashier: str(row.cashier), createdAt: iso(row.created_at),
      };
    case 'expenses':
      return {
        id, description: str(row.description), amount: num(row.amount),
        kind: str(row.kind) || 'despesa', createdAt: iso(row.created_at),
      };
    case 'cashSessions':
      return {
        id, openedAt: iso(row.opened_at), closedAt: isoOrNull(row.closed_at),
        openingBalance: num(row.opening_balance),
        closingBalance: row.closing_balance == null ? null : num(row.closing_balance),
        openedBy: str(row.opened_by), closedBy: row.closed_by ? str(row.closed_by) : null,
      };
    case 'notifications':
      return {
        id,
        ...(row.kind === 'unitv' ? { kind: 'unitv' } : {}),
        ...(row.reminder_type ? { reminderType: str(row.reminder_type) } : {}),
        ...(row.receivable_id ? { receivableId: str(row.receivable_id) } : {}),
        ...(row.installment_id ? { installmentId: str(row.installment_id) } : {}),
        ...(row.subscription_id ? { subscriptionId: str(row.subscription_id) } : {}),
        ...(row.unitv_stage ? { unitvStage: str(row.unitv_stage) } : {}),
        ...(row.cycle_expires_at ? { cycleExpiresAt: dateOnly(row.cycle_expires_at) } : {}),
        ...(row.title ? { title: str(row.title) } : {}),
        orderId: str(row.order_id),
        orderNumber: row.order_number == null ? 0 : int(row.order_number),
        phone: str(row.phone), message: str(row.message),
        status: str(row.status) || 'pendente',
        createdAt: iso(row.created_at),
        ...(row.created_by_id
          ? { createdBy: { id: str(row.created_by_id), name: str(row.created_by_name) } }
          : {}),
        ...(row.sent_via ? { sentVia: str(row.sent_via) } : {}),
        ...(row.sent_at ? { sentAt: iso(row.sent_at) } : {}),
        ...(row.auto_error ? { autoError: str(row.auto_error) } : {}),
        ...(row.official_message_id ? { officialMessageId: str(row.official_message_id) } : {}),
        ...(row.official_status ? { officialStatus: str(row.official_status) } : {}),
        ...(row.official_delivered_at ? { officialDeliveredAt: iso(row.official_delivered_at) } : {}),
        ...(row.official_read_at ? { officialReadAt: iso(row.official_read_at) } : {}),
        ...(row.official_error ? { officialError: str(row.official_error) } : {}),
        ...(row.claim_by ? { claimBy: str(row.claim_by) } : {}),
        ...(row.claim_name ? { claimNome: str(row.claim_name) } : {}),
        ...(row.claim_at ? { claimAt: iso(row.claim_at) } : {}),
        ...(row.claim_until ? { claimUntil: iso(row.claim_until) } : {}),
      };
    case 'compatibilities':
      return {
        id, kind: row.kind === 'pelicula' ? 'pelicula' : 'capa',
        models: Array.isArray(row.models) ? row.models.map(str) : [],
        confidence: row.confidence === 'media' ? 'media' : 'alta',
        note: str(row.note), source: 'loja', createdAt: iso(row.created_at),
      };
    case 'subscriptions':
      return {
        id,
        ...(row.name ? { name: str(row.name) } : {}),
        ...(row.phone ? { phone: str(row.phone) } : {}),
        ...(row.customer_id ? { customerId: str(row.customer_id) } : {}),
        plan: ['mensal', 'trimestral', 'anual'].includes(str(row.plan)) ? str(row.plan) : 'mensal',
        price: num(row.price),
        startedAt: dateOnly(row.started_at), expiresAt: dateOnly(row.expires_at),
        username: str(row.username), createdAt: iso(row.created_at),
        ...(row.last_renewed_at ? { lastRenewedAt: iso(row.last_renewed_at) } : {}),
        ...(row.last_renewal_source === 'painel' || row.last_renewal_source === 'pdv' ? { lastRenewalSource: row.last_renewal_source } : {}),
      };
    case 'deviceSales':
      return {
        id, number: int(row.number),
        customerId: str(row.customer_id),
        customerName: str(row.customer_name),
        customerPhone: str(row.customer_phone),
        ...(row.customer_cpf ? { customerCpf: str(row.customer_cpf) } : {}),
        deviceBrand: str(row.device_brand), deviceModel: str(row.device_model),
        imei: str(row.imei),
        condition: row.condition === 'seminovo' ? 'seminovo' : 'novo',
        price: num(row.price),
        paymentMethod: str(row.payment_method),
        warrantyMonths: int(row.warranty_months),
        cashier: str(row.cashier),
        createdAt: iso(row.created_at),
        saleId: row.sale_id ? str(row.sale_id) : null,
        ...(row.legacy_id ? { legacyId: str(row.legacy_id) } : {}),
        ...(row.review_note ? { reviewNote: str(row.review_note) } : {}),
      };
    case 'receivables':
      return {
        id, customerId: str(row.customer_id), customerName: str(row.customer_name),
        customerPhone: str(row.customer_phone), sourceType: str(row.source_type) || 'manual',
        sourceId: str(row.source_id), sourceLabel: str(row.source_label),
        description: str(row.description), totalAmount: num(row.total_amount),
        installments: Array.isArray(row.installments) ? row.installments : [],
        status: str(row.status) || 'aberta', createdBy: str(row.created_by),
        createdAt: iso(row.created_at),
      };
    case 'commissionRules':
      return {
        id, technicianId: str(row.technician_id), technicianName: str(row.technician_name),
        servicePercent: num(row.service_percent), partPercent: num(row.part_percent),
        effectiveFrom: str(row.effective_from).slice(0, 10), createdAt: iso(row.created_at),
      };
    default:
      return { id };
  }
}

/** settings (singleton id=1) <-> documento local. */
export function settingsToRow(doc: Doc): Row {
  return {
    id: 1,
    shop_name: str(doc.shopName),
    address: str(doc.address),
    phone: str(doc.phone),
    cnpj: strOrNull(doc.cnpj),
    warranty_months: int(doc.warrantyMonths) || 3,
    commission_percent: num(doc.commissionPercent),
    unitv_whatsapp_auto: doc.unitvWhatsappAuto !== false,
    printer_os: strOrNull(doc.printerOs),
    printer_cupom: strOrNull(doc.printerCupom),
    whatsapp_enviador_id: strOrNull(doc.whatsappEnviadorId),
    whatsapp_enviador_nome: strOrNull(doc.whatsappEnviadorNome),
    whatsapp_enviador_desde: isoOrNull(doc.whatsappEnviadorDesde),
    templates: doc.templates && typeof doc.templates === 'object' ? doc.templates : {},
    shopping_list: doc.shoppingList && typeof doc.shoppingList === 'object' ? doc.shoppingList : null,
    margin_target_percent: typeof doc.marginTargetPercent === 'number' ? doc.marginTargetPercent : 30,
    fiscal_config: doc.fiscal && typeof doc.fiscal === 'object' ? doc.fiscal : null,
    whatsapp_official_config: doc.whatsappOfficial && typeof doc.whatsappOfficial === 'object' ? doc.whatsappOfficial : null,
  };
}
export function rowToSettings(row: Row): Doc {
  return {
    shopName: str(row.shop_name), address: str(row.address), phone: str(row.phone),
    ...(row.cnpj ? { cnpj: str(row.cnpj) } : {}),
    warrantyMonths: int(row.warranty_months) || 3,
    commissionPercent: num(row.commission_percent),
    unitvWhatsappAuto: row.unitv_whatsapp_auto !== false,
    ...(row.printer_os ? { printerOs: str(row.printer_os) } : {}),
    ...(row.printer_cupom ? { printerCupom: str(row.printer_cupom) } : {}),
    ...(row.whatsapp_enviador_id ? { whatsappEnviadorId: str(row.whatsapp_enviador_id) } : {}),
    ...(row.whatsapp_enviador_nome ? { whatsappEnviadorNome: str(row.whatsapp_enviador_nome) } : {}),
    ...(row.whatsapp_enviador_desde ? { whatsappEnviadorDesde: iso(row.whatsapp_enviador_desde) } : {}),
    templates: row.templates && typeof row.templates === 'object' ? row.templates : {},
    ...(row.shopping_list && typeof row.shopping_list === 'object' ? { shoppingList: row.shopping_list } : {}),
    marginTargetPercent: row.margin_target_percent == null ? 30 : num(row.margin_target_percent),
    ...(row.fiscal_config && typeof row.fiscal_config === 'object' ? { fiscal: row.fiscal_config } : {}),
    ...(row.whatsapp_official_config && typeof row.whatsapp_official_config === 'object' ? { whatsappOfficial: row.whatsapp_official_config } : {}),
  };
}
export function rowToCounters(row: Row): Doc {
  return {
    nextOrderNumber: int(row.next_order_number) || 1001,
    nextSaleNumber: int(row.next_sale_number) || 5001,
    nextDeviceSaleNumber: int(row.next_device_sale_number) || 1,
    dataEpoch: int(row.data_epoch),
  };
}
export function rowToPanelCredits(row: Row): Doc {
  return { credits: Math.max(0, int(row.credits)), dataEpoch: int(row.data_epoch) };
}

/** Fotos de um documento de OS -> linhas de order_photos (máx. 4). */
export function photoRowsFromDoc(orderId: string, doc: Doc, epoch: number): Row[] {
  const photos = Array.isArray(doc.photos) ? (doc.photos as OrderPhoto[]) : [];
  return photos.slice(0, 4).map((p, i) => ({
    id: p.id,
    order_id: orderId,
    data_url: p.dataUrl,
    position: i,
    data_epoch: epoch,
    ...(p.createdAt ? { created_at: isoOrNull(p.createdAt) ?? undefined } : {}),
  })).map((r) => {
    const out: Row = { ...r };
    if (out.created_at === undefined) delete out.created_at;
    return out;
  });
}
export function photoRowToPhoto(row: Row): OrderPhoto {
  return { id: str(row.id), dataUrl: str(row.data_url), createdAt: iso(row.created_at) };
}

/** Uma mudança do log (sync_changes) ou do Realtime, já normalizada. */
export interface SyncChange {
  collection: string;
  id: string;
  op: 'upsert' | 'delete';
  doc?: Doc;
  seq?: number;
}

/** Aplica delta/tombstones sobre os mapas locais (puro/testável):
 * upsert substitui o documento, delete remove — registro apagado em
 * outro aparelho não ressuscita de snapshot antigo. */
export function applySyncChanges(
  collections: Record<string, Record<string, Doc>>,
  changes: SyncChange[],
): Record<string, Record<string, Doc>> {
  const out: Record<string, Record<string, Doc>> = {};
  for (const c of COLLECTIONS) out[c] = { ...(collections[c] || {}) };
  for (const ch of changes) {
    if (!out[ch.collection]) out[ch.collection] = {};
    if (ch.op === 'delete') delete out[ch.collection][ch.id];
    else if (ch.doc) out[ch.collection][ch.id] = { ...ch.doc };
  }
  return out;
}

/** Leitura completa paginada: PostgREST corta em 1.000 linhas por
 * resposta — paginar até esgotar (base de 6.814 clientes não trunca).
 * `fetchPage(from, to)` devolve as linhas da janela [from, to]. */
export async function fetchAllPages<T>(
  fetchPage: (from: number, to: number) => Promise<T[]>,
  pageSize = 1000,
): Promise<T[]> {
  // Páginas em levas paralelas (01/01/2027): uma a uma, cada página é
  // uma ida e volta inteira — leitura completa/delta grande virava
  // fila de esperas. A ordem final é a das páginas, igual à sequencial.
  const WAVE = 4;
  const all: T[] = [];
  for (let from = 0; ; from += pageSize * WAVE) {
    const pages = await Promise.all(
      Array.from({ length: WAVE }, (_, i) => {
        const start = from + i * pageSize;
        return fetchPage(start, start + pageSize - 1);
      }),
    );
    for (const page of pages) {
      all.push(...page);
      if (page.length < pageSize) return all;
    }
  }
}

/** Teto do delta na abertura (01/01/2027): cursor muito atrasado
 * (aparelho parado, importação grande no meio) fazia o delta baixar
 * o log inteiro — 10.430 mudanças, ~15 MB de JSON — quando a leitura
 * completa da base são ~4.300 linhas/~1 MB em paralelo. Acima do
 * teto, leitura completa é mais rápida e igualmente correta. */
export const DELTA_MAX_CHANGES = 2000;
export function deltaTooBig(cursor: number, maxSeq: number): boolean {
  return maxSeq - cursor > DELTA_MAX_CHANGES;
}

/** Classificação de erro PostgREST/RLS/JWT/época (puro/testável). */
export type SupabaseErrorKind = 'epoch' | 'rls' | 'jwt' | 'quota' | 'missing-table' | 'other';
export function classifySupabaseError(err: unknown): SupabaseErrorKind {
  const code = str((err as { code?: unknown })?.code);
  const msg = str((err as { message?: unknown })?.message);
  const status = (err as { status?: unknown })?.status;
  if (msg.includes('data_epoch_mismatch')) return 'epoch';
  if (code === 'PGRST205' || code === '42P01' || /could not find the table/i.test(msg)) return 'missing-table';
  if (status === 401 || code === 'PGRST301' || /JWT (expired|invalid)|invalid JWT/i.test(msg)) return 'jwt';
  if (code === '42501' || /row-level security/i.test(msg)) return 'rls';
  if (status === 429 || /too many requests/i.test(msg)) return 'quota';
  return 'other';
}

// =====================================================================
// Sessão JWT (memória apenas) + cliente único
// =====================================================================

export interface SupabaseConfig { url: string; anonKey: string }

export function getSupabaseConfig(): SupabaseConfig | null {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
  const url = env.VITE_SUPABASE_URL;
  // anon/publishable: sozinha não lê nada (anon sem policies); a
  // segurança vem da RLS + JWT da loja. Service role NUNCA no cliente.
  const anonKey = env.VITE_SUPABASE_ANON_KEY ?? env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !isValidSupabasePublicKey(anonKey)) return null;
  return { url, anonKey: anonKey as string };
}

/** Claims do JWT sem verificar assinatura (só para exp/identidade;
 * quem verifica é o PostgREST/Realtime e o servidor). */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

let client: SupabaseClient | null = null;
let accessToken: string | null = null;
let tokenExpiresAtMs = 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let refreshInFlight: Promise<boolean> | null = null;
/** Geração conhecida: vai no header x-pdv-epoch de TODA escrita. */
let currentEpoch = 0;
let sessionListener: ((ok: boolean, detail?: string) => void) | null = null;

function ensureClient(): SupabaseClient | null {
  if (client) return client;
  const config = getSupabaseConfig();
  if (!config) return null;
  client = createClient(config.url, config.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    // JWT próprio do /api/login (não é sessão do Supabase Auth): o
    // supabase-js pede o token aqui a cada requisição/Realtime.
    accessToken: async () => accessToken ?? config.anonKey,
    global: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('x-pdv-epoch', String(currentEpoch));
        return fetch(input, { ...init, headers });
      },
    },
  });
  return client;
}

function scheduleRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  if (!accessToken) return;
  // Renova 5 min antes de expirar (JWT de 1h); mínimo 10s.
  const wait = Math.max(10_000, tokenExpiresAtMs - Date.now() - 5 * 60 * 1000);
  refreshTimer = setTimeout(() => void refreshSession(), wait);
}

/** POST /api/refresh (cookie httpOnly) -> JWT novo. Contrato do
 * back-end: { token, expiresAt? }; 401 = sessão encerrada (relogin). */
export async function refreshSession(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetch('/api/refresh', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ backend: 'supabase' }) });
      const data = (await res.json().catch(() => ({}))) as { token?: string; expiresAt?: string };
      if (!res.ok || !data.token) {
        if (res.status === 401 || res.status === 403) {
          sessionListener?.(false, 'Sessão expirada — saia e entre novamente para sincronizar.');
        }
        return false;
      }
      setAccessToken(data.token, data.expiresAt);
      return true;
    } catch {
      return false; // rede: tenta de novo no próximo uso/timer
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

function setAccessToken(token: string, expiresAt?: string): void {
  accessToken = token;
  const claims = decodeJwtClaims(token);
  const exp = typeof claims?.exp === 'number' ? claims.exp * 1000 : 0;
  tokenExpiresAtMs = expiresAt ? Date.parse(expiresAt) || exp : exp || Date.now() + 55 * 60 * 1000;
  void client?.realtime.setAuth(token);
  scheduleRefresh();
}

/** Entra com o JWT devolvido por POST /api/login (mesmo nome do ramo
 * Firestore para a tela não mudar). Token sem as claims da loja =
 * divergência de backend entre cliente e servidor: falha fechado,
 * nunca cai para o outro banco em silêncio. */
export async function loginWithCustomToken(token: string): Promise<void> {
  if (!getSupabaseConfig()) {
    throw new Error('Supabase não configurado (faltam VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY).');
  }
  const claims = decodeJwtClaims(token);
  if (!claims || claims.role !== 'authenticated' || !claims.app_user_id) {
    throw new Error('Login recusado: o servidor respondeu para outro banco de dados. Avise o suporte — nada foi alterado.');
  }
  ensureClient();
  setAccessToken(token);
}

/** JWT atual para /api/change-pin e /api/reset-data (alias getIdToken
 * mantido para as telas não mudarem). Renova se estiver vencendo. */
export async function getIdToken(): Promise<string | null> {
  if (!accessToken) return null;
  if (tokenExpiresAtMs - Date.now() < 60_000) await refreshSession();
  return accessToken;
}
export const getAccessToken = getIdToken;

export async function signOutCloud(): Promise<void> {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
  accessToken = null;
  tokenExpiresAtMs = 0;
  try {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ backend: 'supabase' }) });
  } catch {
    // Logout local já vale; cookie expira sozinho no servidor.
  }
  if (client) {
    await client.removeAllChannels().catch(() => undefined);
    void client.realtime.setAuth(null as unknown as string);
  }
}

// ---------- um enviador só do WhatsApp (mesmo desenho do Firestore) ----------
let activeHandle: CloudHandle | null = null;
let ecoUntilMs = 0;
function noteQuotaError(err: unknown): boolean {
  if (!isQuotaError(err)) return false;
  ecoUntilMs = Date.now() + ECO_MODE_MS;
  return true;
}

/** Reivindica o aviso via RPC atômica claim_notification: dois PCs em
 * corrida, só um ganha. false/erro = não enviar (fail closed). */
export async function claimNotification(
  id: string,
  pcId: string,
  nomePc: string,
  dataEpoch: number,
): Promise<boolean> {
  const sb = activeHandle ? ensureClient() : null;
  if (!sb || !pcId || !accessToken) return false;
  try {
    const { data, error } = await sb.rpc('claim_notification', {
      p_id: id, p_claim_by: pcId, p_claim_name: nomePc, p_epoch: dataEpoch,
      p_lease_seconds: 600,
    });
    if (error) return false;
    return (data as { claimed?: boolean } | null)?.claimed === true;
  } catch {
    return false;
  }
}

/** Sinal de vida do enviador oficial (RPC whatsapp_heartbeat_beat:
 * preserva o `desde` da sessão se a última batida foi há <=12 min). */
let ultimoHeartbeat = 0;
let ultimoHeartbeatPc = '';
export async function heartbeatWhatsappSender(
  hb: { pcId: string; nomePc: string; numero: string | null },
  dataEpoch: number,
): Promise<void> {
  const sb = activeHandle ? ensureClient() : null;
  if (!sb || !accessToken) return;
  const agoraMs = Date.now();
  if (ecoActive(ecoUntilMs, agoraMs)) return;
  if (hb.pcId === ultimoHeartbeatPc && agoraMs - ultimoHeartbeat < HEARTBEAT_INTERVAL_MS) return;
  ultimoHeartbeat = agoraMs;
  ultimoHeartbeatPc = hb.pcId;
  try {
    const { error } = await sb.rpc('whatsapp_heartbeat_beat', {
      p_pc_id: hb.pcId, p_pc_name: hb.nomePc, p_number: hb.numero, p_epoch: dataEpoch,
    });
    if (error) noteQuotaError(error);
  } catch (e) { noteQuotaError(e); }
}

export async function registrarBloqueioWhatsapp(
  bloqueado: { pcId: string; nomePc: string },
  dataEpoch: number,
): Promise<void> {
  const sb = activeHandle ? ensureClient() : null;
  if (!sb || !accessToken) return;
  try {
    await sb.rpc('whatsapp_register_blocked', {
      p_pc_id: bloqueado.pcId, p_pc_name: bloqueado.nomePc, p_epoch: dataEpoch,
    });
  } catch { /* informativo */ }
}

export async function lerHeartbeatWhatsapp(): Promise<SenderHeartbeat | null> {
  const sb = activeHandle ? ensureClient() : null;
  if (!sb || !accessToken) return null;
  try {
    const { data, error } = await sb
      .from('whatsapp_heartbeat').select('*').eq('id', 1).maybeSingle();
    if (error || !data) return null;
    const row = data as Row;
    return {
      pcId: str(row.sender_id) || undefined,
      nomePc: str(row.sender_name) || undefined,
      numero: row.sender_number ? str(row.sender_number) : null,
      heartbeatAt: iso(row.last_seen_at) || undefined,
      desde: iso(row.sender_since) || undefined,
      bloqueadoId: str(row.blocked_id) || undefined,
      bloqueadoNome: str(row.blocked_name) || undefined,
      bloqueadoAt: iso(row.blocked_at) || undefined,
    };
  } catch {
    return null;
  }
}

/** Números livres de OS manual excluída (fila do servidor): a
 * importação do SHOficina vence esses números (OS 10544, 02/01/2027).
 * Erro/offline devolve lista vazia — a sincronização segue como antes
 * e tenta de novo no próximo ciclo. */
export async function listarNumerosLivresOs(): Promise<number[]> {
  const sb = activeHandle ? ensureClient() : null;
  if (!sb || !accessToken) return [];
  try {
    const { data, error } = await sb.rpc('free_order_numbers_for_import');
    if (error || !Array.isArray(data)) return [];
    return data.filter((n): n is number => typeof n === 'number');
  } catch {
    return [];
  }
}

export function reserveOrderNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('order', localValue, localEpoch) : Promise.resolve(null);
}
export function reserveSaleNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('sale', localValue, localEpoch) : Promise.resolve(null);
}
export function reserveDeviceSaleNumber(localValue: number, localEpoch = 0): Promise<number | null> {
  return activeHandle ? activeHandle.reserveNumber('deviceSale', localValue, localEpoch) : Promise.resolve(null);
}

// =====================================================================
// Sincronização (initCloud) — mesmo comportamento visível do Firestore
// =====================================================================

const SYNC_STATE_KEY = 'kactus-pdv-sync-v1:supabase';
interface SyncState { epoch: number; seq: number | null; updatedAfter: string | null }
function loadSyncState(): SyncState {
  try {
    const raw = localStorage.getItem(SYNC_STATE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as Partial<SyncState>;
      return {
        epoch: typeof p.epoch === 'number' ? p.epoch : -1,
        seq: typeof p.seq === 'number' ? p.seq : null,
        updatedAfter: typeof p.updatedAfter === 'string' ? p.updatedAfter : null,
      };
    }
  } catch { /* sem estado: leitura completa */ }
  return { epoch: -1, seq: null, updatedAfter: null };
}
function saveSyncState(s: SyncState): void {
  try { localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(s)); } catch { /* memória só */ }
  setSnapshotSyncMeta({ backend: 'supabase', cursor: s.seq ?? undefined });
}

/** Ponte para fetchOrderPhotos atualizar a tela via rebuild do initCloud. */
let photoHook: ((orderId: string, photos: OrderPhoto[]) => void) | null = null;

/** Fotos de uma OS sob demanda (fora da carga inicial e do Realtime).
 * Devolve as fotos e, com a nuvem ativa, injeta no DB da tela sem
 * quebrar edição/impressão. null = sem nuvem/erro (tela mantém o que tem). */
export async function fetchOrderPhotos(orderId: string): Promise<OrderPhoto[] | null> {
  const sb = ensureClient();
  if (!sb || !accessToken) return null;
  try {
    const { data, error } = await sb
      .from('order_photos').select('*').eq('order_id', orderId)
      .order('position', { ascending: true }).limit(4);
    if (error) return null;
    const photos = (data as Row[]).map(photoRowToPhoto);
    photoHook?.(orderId, photos);
    return photos;
  } catch {
    return null;
  }
}

export async function initCloud(opts: {
  local: DB;
  onRemote: (db: DB) => void;
  onStatus: (s: CloudStatus, detail?: string) => void;
}): Promise<CloudHandle | null> {
  const config = getSupabaseConfig();
  if (!config) {
    // Flag supabase sem env: falha fechado e visível, sem cair para
    // o Firestore em silêncio.
    opts.onStatus('error', 'Supabase não configurado neste aparelho (faltam VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY).');
    return null;
  }
  const sbOrNull = ensureClient();
  if (!sbOrNull || !accessToken) {
    opts.onStatus('error', 'Sessão não pronta — entre novamente para sincronizar.');
    return null;
  }
  const sb: SupabaseClient = sbOrNull;
  if (tokenExpiresAtMs - Date.now() < 60_000) await refreshSession();
  opts.onStatus('connecting');
  setSnapshotSyncMeta({ backend: 'supabase' });

  let stopped = false;
  let online = false;
  let writeFailed = false;
  let brokenChannel = false;
  let lastErrorDetail = '';
  let pendingWrites = 0;
  const failedReads = new Set<string>();
  let lastEmittedStatus = '';
  const refreshStatus = () => {
    if (stopped) return;
    let status: CloudStatus;
    let detail: string | undefined;
    if (writeFailed || failedReads.size > 0 || brokenChannel) {
      status = navigator.onLine ? 'error' : 'offline';
      detail = lastErrorDetail || undefined;
    } else if (pendingWrites > 0 && navigator.onLine) {
      status = 'syncing';
      detail = `enviando ${pendingWrites} registro(s) para a nuvem — não feche esta aba`;
    } else {
      status = online ? 'online' : 'offline';
    }
    // Mesmo status/detalhe repetido não redesenha a tela à toa.
    const key = `${status}|${detail || ''}`;
    if (key === lastEmittedStatus) return;
    lastEmittedStatus = key;
    opts.onStatus(status, detail);
  };
  const noteSyncError = (detail: string) => {
    lastErrorDetail = detail;
    console.warn(`[cloud-supabase] ${detail}`);
  };
  sessionListener = (ok, detail) => {
    if (!ok && detail) { noteSyncError(detail); writeFailed = true; refreshStatus(); }
  };

  // Estado local dos documentos (mesma forma do ramo Firestore).
  let latest: Record<string, Record<string, Doc>> = {};
  for (const c of COLLECTIONS) latest[c] = {};
  let latestSettings: Doc | null = null;
  let latestCounters: Doc | null = null;
  let latestPanelCredits: Doc | null = null;
  // Fotos conhecidas por OS (busca sob demanda + edição local): o
  // rebuild injeta no documento para edição/impressão não perderem.
  const photoCache = new Map<string, OrderPhoto[]>();
  for (const o of opts.local.orders) {
    if (o.photos && o.photos.length > 0) photoCache.set(o.id, o.photos);
  }
  const withPhotos = (doc: Doc): Doc => {
    const photos = photoCache.get(str(doc.id));
    return photos ? { ...doc, photos } : doc;
  };

  let knownEpoch = opts.local.dataEpoch ?? 0;
  currentEpoch = knownEpoch;
  const syncState = loadSyncState();

  // Fila offline própria do backend Supabase.
  const outbox: Diff[] = (() => {
    try { return parseOutbox(localStorage.getItem(outboxStorageKey('supabase'))); }
    catch { return []; }
  })();
  for (let i = outbox.length - 1; i >= 0; i--) {
    if ((outbox[i].dataEpoch ?? 0) !== knownEpoch) outbox.splice(i, 1);
  }
  pendingWrites = pendingWriteCount(outbox);
  function persistOutbox(): void {
    pendingWrites = pendingWriteCount(outbox);
    refreshStatus();
    try {
      localStorage.setItem(outboxStorageKey('supabase'), serializeOutbox(outbox));
    } catch { /* fila segue em memória */ }
  }
  function noteEpoch(epoch: unknown): void {
    if (typeof epoch !== 'number' || epoch <= knownEpoch) return;
    knownEpoch = epoch;
    currentEpoch = epoch;
    // Geração nova: cursor antigo não vale e fila antiga é descartada
    // (compatibilidade recarimba, como no Firestore).
    syncState.epoch = epoch;
    syncState.seq = null;
    syncState.updatedAfter = null;
    saveSyncState(syncState);
    let dropped = false;
    for (let i = outbox.length - 1; i >= 0; i--) {
      if ((outbox[i].dataEpoch ?? 0) < knownEpoch) {
        const restamped = restampCompatibilitiesDiff(outbox[i], knownEpoch);
        if (restamped) outbox[i] = restamped;
        else outbox.splice(i, 1);
        dropped = true;
      }
    }
    if (dropped) persistOutbox();
    if (outbox.length === 0 && writeFailed) { writeFailed = false; refreshStatus(); }
    // Limpeza total em outro aparelho: os deletes chegam pelo Realtime,
    // mas mapa local com época nova nunca pode ser servido como verdade
    // (ressurreição). Relê completo e só então remonta a tela.
    if (ready && !stopped) {
      void (async () => {
        try {
          await fetchMeta();
          await fetchFull();
          rebuild();
          void flushOutbox();
        } catch (e) {
          noteSyncError(describeSyncError(e, 'leitura após limpeza total'));
          refreshStatus();
        }
      })();
    }
  }

  let ready = false;
  let rebuildQueued = false;
  const rebuild = () => {
    if (!ready || stopped || rebuildQueued) return;
    rebuildQueued = true;
    queueMicrotask(() => {
      rebuildQueued = false;
      if (!ready || stopped) return;
      const docs: CloudDocs = {
        collections: {}, settings: latestSettings,
        counters: latestCounters, panelCredits: latestPanelCredits,
      };
      for (const c of COLLECTIONS) {
        docs.collections[c] = c === 'orders'
          ? Object.fromEntries(Object.entries(latest[c]).map(([id, d]) => [id, withPhotos(d)]))
          : latest[c];
      }
      opts.onRemote(docsToDb(applyPendingDiffs(docs, outbox, knownEpoch)));
    });
  };
  photoHook = (orderId, photos) => {
    photoCache.set(orderId, photos);
    rebuild();
  };

  // ---- escrita: RPC apply_diff (transacional + idempotente) ---------
  // O diff local já mapeado campo a campo vira o JSON do contrato
  // (contrato-backend.md): upserts/patches/stock_deltas/deletes com
  // tabela normalizada, settings e panel_credits. Lotes de até 400
  // escritas (teto da RPC: 1000), diff_id derivado por lote — replay
  // do mesmo lote volta duplicate:true sem aplicar de novo (estoque
  // não baixa em dobro). Fotos viram upserts/deletes de order_photos.
  interface ApplyDiffPayload {
    diff_id: string;
    data_epoch: number;
    upserts: { table: string; row: Row }[];
    patches: { table: string; id: string; fields: Row }[];
    stock_deltas: { id: string; delta: number }[];
    deletes: { table: string; id: string }[];
    settings: Row | null;
    panel_credits: number | null;
  }

  async function buildPayloads(d: Diff): Promise<ApplyDiffPayload[]> {
    const epoch = d.dataEpoch ?? 0;
    const writes: { kind: string; item: unknown }[] = [];
    for (const u of d.upserts) {
      writes.push({ kind: 'upserts', item: { table: TABLE_BY_COLLECTION[u.collection], row: docToRow(u.collection, u.id, u.data, epoch) } });
    }
    for (const p of d.patches) {
      const fields = docToRow(p.collection, p.id, p.data, epoch, true);
      delete fields.id;
      delete fields.data_epoch;
      if (Object.keys(fields).length > 0) {
        writes.push({ kind: 'patches', item: { table: TABLE_BY_COLLECTION[p.collection], id: p.id, fields } });
      }
    }
    // Fotos: conjunto novo da OS substitui o antigo (upsert das atuais
    // + delete das que saíram; ids antigos vêm do servidor).
    const photoOrders = [...d.upserts, ...d.patches]
      .filter((u) => u.collection === 'orders' && 'photos' in u.data);
    for (const u of photoOrders) {
      const rows = photoRowsFromDoc(u.id, u.data, epoch);
      const keep = new Set(rows.map((r) => str(r.id)));
      const { data: existing } = await sb.from('order_photos')
        .select('id').eq('order_id', u.id);
      for (const r of rows) writes.push({ kind: 'upserts', item: { table: 'order_photos', row: r } });
      for (const r of (existing ?? []) as Row[]) {
        if (!keep.has(str(r.id))) {
          writes.push({ kind: 'deletes', item: { table: 'order_photos', id: str(r.id) } });
        }
      }
      photoCache.set(u.id, (u.data.photos as OrderPhoto[]) ?? []);
    }
    for (const sDelta of d.stockDeltas) {
      writes.push({ kind: 'stock_deltas', item: { id: sDelta.id, delta: sDelta.delta } });
    }
    for (const del of d.deletes) {
      writes.push({ kind: 'deletes', item: { table: TABLE_BY_COLLECTION[del.collection], id: del.id } });
      if (del.collection === 'orders') photoCache.delete(del.id);
    }
    const baseId = d.id ?? `diff-${epoch}-${Date.now().toString(36)}`;
    const chunks = chunkWrites(writes, 400);
    if (chunks.length === 0) chunks.push([]);
    return chunks.map((chunk, i) => {
      const payload: ApplyDiffPayload = {
        diff_id: chunks.length > 1 ? `${baseId}:${i}` : baseId,
        data_epoch: epoch,
        upserts: [], patches: [], stock_deltas: [], deletes: [],
        settings: null, panel_credits: null,
      };
      for (const w of chunk) {
        (payload[w.kind as 'upserts'] as unknown[]).push(w.item);
      }
      // settings/panel_credits vão no último lote (transação dele).
      if (i === chunks.length - 1) {
        payload.settings = d.settings !== null ? settingsToRow(d.settings) : null;
        payload.panel_credits = typeof d.panelCredits === 'number' ? d.panelCredits : null;
      }
      return payload;
    });
  }

  async function applyDiff(d: Diff): Promise<void> {
    currentEpoch = d.dataEpoch ?? 0;
    const payloads = await buildPayloads(d);
    for (const payload of payloads) {
      const count = payload.upserts.length + payload.patches.length
        + payload.stock_deltas.length + payload.deletes.length
        + (payload.settings ? 1 : 0) + (payload.panel_credits !== null ? 1 : 0);
      const { error } = await sb.rpc('apply_diff', { p_diff: payload });
      if (error) {
        noteSyncError(describeSyncError(error,
          `escrita na nuvem (época ${payload.data_epoch}, geração conhecida ${knownEpoch})`));
        throw error;
      }
      pendingWrites = Math.max(0, pendingWrites - Math.min(count, pendingWriteCount([d])));
      refreshStatus();
    }
    pendingWrites = pendingWriteCount(outbox.filter((x) => x !== d));
    refreshStatus();
  }

  let flushing = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let outboxAttempt = 0;
  async function flushOutbox(): Promise<void> {
    if (flushing || stopped) return;
    flushing = true;
    try {
      const blockedKeys = new Set<string>();
      const attempted = new Set<Diff>();
      // Drena até esvaziar, incluindo diff que entrou DURANTE o envio:
      // com a foto fixa [...outbox], o segundo diff (ex.: aviso logo
      // após mudar o status) ficava fora da leva e só subia no retry
      // de 10s — OS mudava na hora no outro aparelho e o toast
      // chegava ~10s depois (relato 01/01/2027). Quem falhou entra em
      // attempted e espera o retry; quem está atrás de chave
      // bloqueada também espera, sem laço.
      while (!stopped) {
        const d = outbox.find((x) => !attempted.has(x)
          && !diffTouchedKeys(x).some((k) => blockedKeys.has(k)));
        if (!d) break;
        attempted.add(d);
        const idx = outbox.indexOf(d);
        if ((d.dataEpoch ?? 0) !== knownEpoch) {
          outbox.splice(idx, 1);
          persistOutbox();
          continue;
        }
        const keys = diffTouchedKeys(d);
        try {
          await applyDiff(d);
          const at = outbox.indexOf(d);
          if (at >= 0) outbox.splice(at, 1);
          persistOutbox();
        } catch (e) {
          noteQuotaError(e);
          // Época divergente: confere a geração no servidor; diff só de
          // compatibilidades recarimba e tenta uma vez (cura do Firestore).
          let healed = false;
          if (classifySupabaseError(e) === 'epoch' || classifySupabaseError(e) === 'rls') {
            try {
              const { data } = await sb.from('counters').select('*').eq('id', 1).maybeSingle();
              const serverEpoch = data ? int((data as Row).data_epoch) : knownEpoch;
              if (serverEpoch !== (d.dataEpoch ?? 0)) {
                const restamped = restampCompatibilitiesDiff(d, serverEpoch);
                noteEpoch(serverEpoch);
                if (restamped) {
                  const at = outbox.indexOf(d);
                  if (at >= 0) outbox[at] = restamped;
                  persistOutbox();
                  await applyDiff(restamped);
                  const at2 = outbox.indexOf(restamped);
                  if (at2 >= 0) outbox.splice(at2, 1);
                  persistOutbox();
                  healed = true;
                }
              }
            } catch { /* sem cura: fica pendente com detalhe no selo */ }
          }
          if (healed) continue;
          writeFailed = true;
          for (const k of keys) blockedKeys.add(k);
          refreshStatus();
        }
      }
      if (outbox.length === 0 && writeFailed) { writeFailed = false; refreshStatus(); }
    } finally {
      flushing = false;
    }
    if (outbox.length === 0) outboxAttempt = 0;
    if (outbox.length > 0 && !stopped) {
      if (retryTimer) clearTimeout(retryTimer);
      const wait = outboxRetryDelay(outboxAttempt, ecoActive(ecoUntilMs, Date.now()));
      outboxAttempt += 1;
      retryTimer = setTimeout(() => void flushOutbox(), wait);
    }
  }

  function pushDiff(prev: DB, next: DB): void {
    const d = diffDB(prev, next);
    if (diffIsEmpty(d)) return;
    if ((d.dataEpoch ?? 0) < knownEpoch) {
      const restamped = restampCompatibilitiesDiff(d, knownEpoch);
      if (!restamped) return;
      outbox.push(restamped);
      persistOutbox();
      void flushOutbox();
      return;
    }
    noteEpoch(d.dataEpoch);
    outbox.push(d);
    persistOutbox();
    void flushOutbox();
  }

  async function reserveNumber(kind: 'order' | 'sale' | 'deviceSale', localValue: number, localEpoch = 0): Promise<number | null> {
    if (stopped) return null;
    // Número de OS excluída é reaproveitado pela fila do servidor:
    // antes de reservar, espera a fila deste aparelho subir (ex.:
    // excluiu a OS e já criou outra) para a exclusão liberar o
    // número a tempo. Espera limitada: offline/diff preso não trava
    // a criação — a reserva segue a sequência e o número liberado
    // fica para a próxima manual.
    if (kind === 'order' && outbox.length > 0) {
      const limite = Date.now() + 3000;
      let tentativas = 0;
      while (outbox.length > 0 && !stopped && Date.now() < limite) {
        if (!flushing) {
          if (tentativas >= 2) break; // diff preso: não martela o servidor
          tentativas += 1;
          void flushOutbox();
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    try {
      const { data, error } = await sb.rpc(
        kind === 'order'
          ? 'reserve_order_number'
          : kind === 'sale'
            ? 'reserve_sale_number'
            : 'reserve_device_sale_number',
        { p_epoch: localEpoch, p_floor: localValue },
      );
      if (error) {
        if (classifySupabaseError(error) === 'epoch') throw new DataEpochChangedError();
        return null; // offline/indisponível: contador local, como antes
      }
      return typeof data === 'number' ? data : null;
    } catch (e) {
      if (e instanceof DataEpochChangedError) throw e;
      return null;
    }
  }

  // ---- leitura -------------------------------------------------------
  async function fetchTablePaged(collection: string): Promise<Doc[]> {
    const table = TABLE_BY_COLLECTION[collection];
    const rows = await fetchAllPages<Row>(async (from, to) => {
      const { data, error } = await sb.from(table).select('*')
        .order('id', { ascending: true }).range(from, to);
      if (error) throw error;
      return (data ?? []) as Row[];
    });
    return rows.map((r) => rowToDoc(collection, r));
  }

  async function fetchMeta(): Promise<void> {
    const [settings, counters, panel] = await Promise.all([
      sb.from('settings').select('*').eq('id', 1).maybeSingle(),
      sb.from('counters').select('*').eq('id', 1).maybeSingle(),
      sb.from('panel_credits').select('*').eq('id', 1).maybeSingle(),
    ]);
    if (settings.error) throw settings.error;
    if (counters.error) throw counters.error;
    if (panel.error) throw panel.error;
    latestSettings = settings.data ? rowToSettings(settings.data as Row) : null;
    latestCounters = counters.data ? rowToCounters(counters.data as Row) : null;
    latestPanelCredits = panel.data ? rowToPanelCredits(panel.data as Row) : null;
    noteEpoch(latestCounters?.dataEpoch);
  }

  /** Delta desde o cursor do log de mudanças (sync_changes, com
   * tombstones de delete), paginado. Cursor inválido/podado ou época
   * divergente devolve false e quem chama faz leitura completa
   * paginada. Nunca trata nuvem como vazia por falha. */
  async function fetchDelta(): Promise<boolean> {
    if (syncState.seq !== null && syncState.epoch === knownEpoch) {
      // Cursor podado (retenção 90 dias) ou época divergente: leitura
      // completa, nunca delta furado.
      const { data: status, error: statusError } = await sb
        .rpc('sync_cursor_status', { p_cursor: syncState.seq });
      if (statusError) throw statusError;
      const st = status as { cursorValid?: boolean; dataEpoch?: number; maxSeq?: number } | null;
      if (!st?.cursorValid || st.dataEpoch !== knownEpoch) return false;
      // Delta maior que a base inteira não compensa: leitura completa.
      if (typeof st.maxSeq === 'number' && deltaTooBig(syncState.seq, st.maxSeq)) return false;
      const changes = await fetchAllPages<Row>(async (from, to) => {
        const { data, error } = await sb.from('sync_changes').select('*')
          .gt('seq', syncState.seq as number)
          .order('seq', { ascending: true }).range(from, to);
        if (error) throw error;
        return (data ?? []) as Row[];
      });
      const mapped: SyncChange[] = [];
      let maxSeq = syncState.seq;
      for (const r of changes) {
        maxSeq = Math.max(maxSeq, int(r.seq));
        const table = str(r.table_name);
        if (table === 'settings' && r.data) {
          latestSettings = rowToSettings(r.data as Row);
          continue;
        }
        if (table === 'counters' && r.data) {
          latestCounters = rowToCounters(r.data as Row);
          noteEpoch(latestCounters.dataEpoch);
          continue;
        }
        if (table === 'panel_credits' && r.data) {
          latestPanelCredits = rowToPanelCredits(r.data as Row);
          continue;
        }
        const collection = COLLECTION_BY_TABLE[table];
        if (!collection) continue; // order_photos/whatsapp: sob demanda
        if (str(r.op) === 'delete') {
          mapped.push({ collection, id: str(r.row_id), op: 'delete', seq: int(r.seq) });
          if (collection === 'orders') photoCache.delete(str(r.row_id));
        } else if (r.data && typeof r.data === 'object') {
          mapped.push({
            collection, id: str(r.row_id), op: 'upsert',
            doc: rowToDoc(collection, r.data as Row), seq: int(r.seq),
          });
        }
      }
      latest = applySyncChanges(latest, mapped);
      syncState.seq = maxSeq;
      syncState.epoch = knownEpoch;
      saveSyncState(syncState);
      return true;
    }
    return false;
  }

  async function fetchFull(): Promise<{ failed: string[] }> {
    const failed: string[] = [];
    const startedAt = new Date().toISOString();
    const results = await Promise.allSettled(COLLECTIONS.map((c) => fetchTablePaged(c)));
    COLLECTIONS.forEach((c, i) => {
      const r = results[i];
      if (r.status === 'fulfilled') {
        latest[c] = Object.fromEntries(r.value.map((d) => [str(d.id), d]));
        failedReads.delete(c);
      } else {
        failed.push(c);
        failedReads.add(c);
        noteSyncError(describeSyncError(r.reason, `leitura de ${c}`));
        // Preserva o local da coleção que falhou (nunca apaga).
        const localDocs = dbToDocs(opts.local);
        latest[c] = { ...localDocs.collections[c] };
      }
    });
    if (failed.length === 0) {
      // Cursor no fim do log: próxima abertura busca só o delta.
      try {
        const { data } = await sb.rpc('sync_cursor_status', { p_cursor: 0 });
        const maxSeq = (data as { maxSeq?: number } | null)?.maxSeq;
        if (typeof maxSeq === 'number') syncState.seq = maxSeq;
      } catch { /* sem cursor: próxima abertura relê completo */ }
      syncState.updatedAfter = startedAt;
      syncState.epoch = knownEpoch;
      saveSyncState(syncState);
    }
    return { failed };
  }

  // ---- Realtime (buffer até ready; reconexão rebusta o delta) --------
  const buffered: SyncChange[] = [];
  let channelAttempt = 0;
  let channelTimer: ReturnType<typeof setTimeout> | null = null;
  let channelSeq = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let channel: any = null;
  function subscribeChannel(): void {
    if (stopped) return;
    void sb.realtime.setAuth(accessToken ?? getSupabaseConfig()?.anonKey ?? '');
    // Nome único por assinatura e identidade conferida no retorno:
    // canal antigo removido avisava CLOSED depois de o novo já estar
    // assinado, marcava erro e agendava outra troca — laço de ~5s
    // com o selo piscando sincronizado/erro (vídeo de 31/12/2026).
    channelSeq += 1;
    const mine = sb.channel(`pdv-sync-${channelSeq}`);
    channel = mine;
    for (const c of COLLECTIONS) {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: TABLE_BY_COLLECTION[c] },
        (payload: { eventType: string; new: Row; old: Row }) => {
          const change: SyncChange = payload.eventType === 'DELETE'
            ? { collection: c, id: str(payload.old?.id), op: 'delete' }
            : { collection: c, id: str(payload.new?.id), op: 'upsert', doc: rowToDoc(c, payload.new) };
          if (!change.id) return;
          if (!ready) { buffered.push(change); return; }
          latest = applySyncChanges(latest, [change]);
          if (change.op === 'delete' && c === 'orders') photoCache.delete(change.id);
          rebuild();
        },
      );
    }
    for (const table of ['settings', 'counters', 'panel_credits'] as const) {
      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table },
        (payload: { new: Row }) => {
          if (!payload.new) return;
          if (table === 'settings') latestSettings = rowToSettings(payload.new);
          if (table === 'counters') {
            latestCounters = rowToCounters(payload.new);
            noteEpoch(latestCounters.dataEpoch);
          }
          if (table === 'panel_credits') latestPanelCredits = rowToPanelCredits(payload.new);
          if (ready) rebuild();
        },
      );
    }
    mine.subscribe((status: string) => {
      // Aviso de canal antigo (já trocado) não manda no estado atual.
      if (stopped || channel !== mine) return;
      if (status === 'SUBSCRIBED') {
        const wasBroken = brokenChannel;
        brokenChannel = false;
        channelAttempt = 0;
        online = true;
        refreshStatus();
        if (wasBroken && ready) {
          // Evento perdido durante a queda não depende de sorte:
          // rebusta o delta desde o cursor antes de confiar no canal.
          void (async () => {
            try {
              await fetchMeta();
              if (!(await fetchDelta())) await fetchFull();
              rebuild();
              void flushOutbox();
            } catch (e) {
              noteSyncError(describeSyncError(e, 'leitura após reconexão'));
              refreshStatus();
            }
          })();
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        brokenChannel = true;
        online = false;
        refreshStatus();
        const wait = listenerRetryDelay(channelAttempt, false);
        channelAttempt += 1;
        if (channelTimer) clearTimeout(channelTimer);
        channelTimer = setTimeout(() => {
          if (stopped || channel !== mine) return;
          void sb.removeChannel(mine);
          subscribeChannel();
        }, wait);
      }
    });
  }

  // ---- primeira sincronização ----------------------------------------
  // Semeia os mapas com o backup local: delta aplica por cima e a tela
  // nunca fica vazia esperando a rede (abertura cache-first).
  {
    const localDocs = dbToDocs(opts.local);
    for (const c of COLLECTIONS) latest[c] = { ...localDocs.collections[c] };
    latestSettings = localDocs.settings;
    latestCounters = localDocs.counters;
    latestPanelCredits = localDocs.panelCredits;
  }
  subscribeChannel();
  try {
    await fetchMeta();
    const epochChanged = syncState.epoch !== knownEpoch;
    let usedDelta = false;
    if (!epochChanged) {
      try { usedDelta = await fetchDelta(); } catch (e) {
        noteSyncError(describeSyncError(e, 'leitura do que mudou'));
      }
    }
    if (!usedDelta) {
      const { failed } = await fetchFull();
      if (failed.length === 0) {
        const docs: CloudDocs = {
          collections: latest, settings: latestSettings,
          counters: latestCounters, panelCredits: latestPanelCredits,
        };
        // Nuvem vazia de verdade (sem falhas): sobe o local uma vez,
        // em lotes pelo mesmo caminho do diff (idempotente).
        if (decideMigration(cloudIsEmpty(docs)) === 'upload') {
          const all = dbToDocs(opts.local);
          const upload: Diff = {
            dataEpoch: knownEpoch,
            // users fora: só admin escreve e a equipe já existe no
            // servidor (login depende dela); incluí-los derrubaria o
            // lote inteiro para caixa/técnico (only_admin).
            upserts: COLLECTIONS.filter((c) => c !== 'users').flatMap((c) =>
              Object.entries(all.collections[c]).map(([id, data]) => ({ collection: c, id, data }))),
            patches: [], stockDeltas: [], deletes: [],
            settings: all.settings, panelCredits: null,
          };
          try { await applyDiff(upload); } catch (e) {
            noteSyncError(describeSyncError(e, 'envio inicial para a nuvem'));
            writeFailed = true;
          }
        }
      }
    }
    online = failedReads.size === 0;
  } catch (e) {
    noteQuotaError(e);
    noteSyncError(describeSyncError(e, 'primeira leitura da nuvem'));
    online = false;
  } finally {
    // Aplica o buffer do Realtime (idempotente) e libera a tela.
    if (buffered.length > 0) {
      latest = applySyncChanges(latest, buffered);
      buffered.length = 0;
    }
    ready = true;
    rebuild();
    refreshStatus();
  }
  void flushOutbox();

  const handle: CloudHandle = {
    pushDiff,
    reserveNumber,
    stop() {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (channelTimer) clearTimeout(channelTimer);
      if (channel) void sb.removeChannel(channel);
      if (activeHandle === handle) activeHandle = null;
      if (photoHook) photoHook = null;
      sessionListener = null;
      window.removeEventListener('online', onNetChange);
      window.removeEventListener('offline', onNetChange);
    },
  };
  activeHandle = handle;
  const onNetChange = () => {
    if (navigator.onLine) void flushOutbox();
    else { online = false; refreshStatus(); }
  };
  window.addEventListener('online', onNetChange);
  window.addEventListener('offline', onNetChange);
  return handle;
}
