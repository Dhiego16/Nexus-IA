/**
 * Tela inicial por função (pedido do Dhiego em 23/12/2026):
 * atendente entra direto no PDV (venda/caixa), técnico entra direto
 * nas Ordens de Serviço e o dono continua no Painel do dono.
 * Vale só na entrada; depois disso a navegação é livre.
 */
export type AppTab =
  | 'dashboard'
  | 'orders'
  | 'pos'
  | 'stock'
  | 'customers'
  | 'cash'
  | 'notices';

export function initialTabForRole(role: string): AppTab {
  if (role === 'admin') return 'dashboard';
  if (role === 'caixa') return 'pos';
  // tecnico (e qualquer função desconhecida) cai nas Ordens de Serviço,
  // que é a tela visível para todos os acessos.
  return 'orders';
}
