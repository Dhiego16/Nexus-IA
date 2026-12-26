export type Role = 'admin' | 'caixa' | 'tecnico';

export interface User {
  id: string;
  name: string;
  role: Role;
  /**
   * LEGADO — nunca mais usado para autenticar e nunca enviado à nuvem.
   * As senhas vivem só como hash scrypt na coleção `credentials/{userId}`,
   * gerenciada pelo servidor (api/change-pin.ts). O campo existe só para
   * que backups antigos e o seed antigo ainda carreguem; normalizeDB o
   * descarta e dbToDocs não o envia (ver store.ts e cloudSync.ts).
   */
  pin?: string;
}

export type OrderStatus =
  | 'Recebido'
  | 'Em análise'
  | 'Aguard. aprovação'
  | 'Em reparo'
  | 'Pronto'
  | 'Entregue';

export const ORDER_STATUSES: OrderStatus[] = [
  'Recebido',
  'Em análise',
  'Aguard. aprovação',
  'Em reparo',
  'Pronto',
  'Entregue',
];

export interface OrderPart {
  productId: string;
  name: string;
  price: number;
  qty: number;
}

export interface ServiceOrder {
  id: string;
  number: number;
  customerId: string;
  technicianId: string;
  deviceBrand: string;
  deviceModel: string;
  imei: string;
  devicePassword: string;
  defect: string;
  diagnosis: string;
  serviceDone: string;
  priority: 'Baixa' | 'Normal' | 'Alta' | 'Urgente';
  status: OrderStatus;
  /** Previsão de entrega: "YYYY-MM-DD" (só data, valores antigos) ou
   * "YYYY-MM-DDTHH:mm" (data + hora local, sem fuso — ver fmtExpectedDate,
   * quickExpectedDate e normalizeExpectedDate em store.ts). */
  expectedDate: string;
  /** LEGADO: mão de obra separada, extinta em 25/12/2026 (o preço da
   * peça/serviço já inclui). OS novas nascem com 0; valor positivo de OS
   * antiga continua somando no total para não mudar o valor histórico. */
  laborCost: number;
  discount: number;
  parts: OrderPart[];
  paid: boolean;
  paymentMethod: string;
  internalNotes: string;
  createdAt: string;
  /** Data em que a OS foi entregue ao cliente (ISO, '' enquanto não entregue). */
  deliveredAt: string;
}

export interface Customer {
  id: string;
  name: string;
  phone: string;
  /** CPF/CNPJ opcional, formatado. '' ou ausente em cliente antigo.
   * Sai só na OS A4 impressa; nunca na consulta pública/WhatsApp. */
  cpf?: string;
  createdAt: string;
}

export interface Product {
  id: string;
  name: string;
  category: 'peca' | 'acessorio';
  cost: number;
  price: number;
  stock: number;
  minStock: number;
  /** Código de barras (EAN) para o bipador. '' quando não cadastrado.
   * O leitor USB/Bluetooth funciona como teclado: digita o código e
   * aperta Enter — o PDV usa isso para jogar o produto no carrinho. */
  barcode?: string;
}

export interface SaleItem {
  productId: string | null;
  name: string;
  price: number;
  qty: number;
  /**
   * Id da OS que originou este item (só nos itens carregados por
   * "Cobrar OS" no PDV). Antes a OS era achada pelo nome do item
   * ("OS #N ..."), o que marcava como paga só a primeira OS do carrinho
   * (Fase 2, item 2b). Ver Pos.chargeOrder / Pos.finishSale.
   */
  orderId?: string;
}

export interface Sale {
  id: string;
  number: number;
  items: SaleItem[];
  subtotal: number;
  discount: number;
  total: number;
  paymentMethod: string;
  change: number;
  /**
   * Id da primeira OS cobrada nesta venda (compatibilidade: até a Fase 2
   * guardava o NÚMERO da OS como string; agora guarda o id — vendas
   * antigas têm o número resolvido para o id em normalizeDB, store.ts).
   */
  orderId: string | null;
  /**
   * Todas as OS cobradas nesta venda, na ordem em que entraram no
   * carrinho. `orderId` é sempre o primeiro da lista (ou null quando não
   * há OS). Antes só a primeira OS do carrinho era marcada como paga
   * (Fase 2, item 2b).
   */
  orderIds: string[];
  customerId: string | null;
  cashier: string;
  createdAt: string;
}

export interface Expense {
  id: string;
  description: string;
  amount: number;
  kind: 'despesa' | 'sangria' | 'suprimento';
  createdAt: string;
}

export interface CashSession {
  id: string;
  openedAt: string;
  closedAt: string | null;
  openingBalance: number;
  closingBalance: number | null;
  openedBy: string;
  closedBy: string | null;
}

export type NotificationStatus = 'pendente' | 'enviado' | 'descartado';

export interface Notification {
  id: string;
  orderId: string;
  orderNumber: number;
  phone: string;
  message: string;
  status: NotificationStatus;
  createdAt: string;
  /** Quem criou o aviso (id/nome do usuário logado). Ausente nos avisos antigos. */
  createdBy?: { id: string; name: string };
  /** Como o aviso saiu: pelo gateway do PC da loja ou na mão. */
  sentVia?: 'automatico' | 'manual';
  sentAt?: string;
  /** Último erro do envio automático (o aviso segue pendente). */
  autoError?: string;
}

export interface Settings {
  shopName: string;
  address: string;
  phone: string;
  /** CNPJ da loja, impresso no cabeçalho da OS em A4. Ausente em
   * configurações antigas — normalizeDB preenche o padrão da loja. */
  cnpj?: string;
  warrantyMonths: number;
  commissionPercent: number;
  templates: Record<string, string>;
}

export interface DB {
  users: User[];
  customers: Customer[];
  products: Product[];
  orders: ServiceOrder[];
  sales: Sale[];
  expenses: Expense[];
  cashSessions: CashSession[];
  notifications: Notification[];
  settings: Settings;
  nextOrderNumber: number;
  nextSaleNumber: number;
  /** Geração dos dados da loja. A limpeza total do Dono incrementa este
   * número na nuvem (meta/counters): aparelho com geração antiga descarta
   * a fila offline e aceita os contadores zerados, sem ressuscitar
   * registros apagados. Ausente em backup/local antigos = 0. */
  dataEpoch: number;
}
