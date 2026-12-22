/**
 * Regra de impressão da loja (pedido do Dhiego em 22/12/2026):
 * OS sai SEMPRE em folha A4, para ter as assinaturas do cliente e da
 * loja; venda normal sai na impressora térmica (80mm ou 58mm).
 */
export type PrintFormat = 'thermal-80' | 'thermal-58' | 'a4';

export const OS_PRINT_FORMAT: PrintFormat = 'a4';
export const SALE_PRINT_FORMATS: PrintFormat[] = ['thermal-80', 'thermal-58'];

export const PRINT_FORMAT_LABELS: Record<PrintFormat, string> = {
  'thermal-80': 'Térmica 80mm',
  'thermal-58': 'Térmica 58mm',
  a4: 'Folha A4 (com assinaturas)',
};

/**
 * Formato que realmente vai para a impressora, mesmo se quem chamou
 * pedir outro: OS força A4; venda força térmica (80mm se vier A4).
 */
export function resolvePrintFormat(
  doc: { order?: unknown; sale?: unknown },
  requested: PrintFormat,
): PrintFormat {
  if (doc.order) return OS_PRINT_FORMAT;
  if (doc.sale) return requested === 'a4' ? 'thermal-80' : requested;
  return requested;
}
