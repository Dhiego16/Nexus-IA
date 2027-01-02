/**
 * Acesso por função:
 * - Técnico (31/12/2026): só Ordens de serviço, Compatibilidade e
 *   Configurações básicas (trocar a própria senha).
 * - Atendente (02/01/2027): vê a lista completa de avisos
 *   (pendente, enviado e descartado, igual era antes; selinho no
 *   menu só dos pendentes, somente leitura) e troca a própria
 *   senha. Não muda modelo de mensagem automática, não vê os Dados
 *   da loja completos, não apaga registros; editar/descartar aviso
 *   e gravar configuração/dados da loja são barrados no servidor
 *   (migração 20270102000007). Dono continua sem lista/selinho.
 * A trava de verdade fica no servidor; aqui é a régua da tela.
 */
export const TECNICO_TABS = ['orders', 'compat', 'notices'] as const;

// Dono sem Venda nem Venda de aparelho (02/01/2027, pedido do
// Dhiego): as duas telas ficam só com a atendente. Os dados e os
// números continuam no Painel, fechamento e relatórios do Dono.
export const DONO_SEM_TABS = ['pos', 'devices'] as const;

export function tabAllowedForRole(tab: string, role: string): boolean {
  if (role === 'admin') return !(DONO_SEM_TABS as readonly string[]).includes(tab);
  if (role !== 'tecnico') return true;
  return (TECNICO_TABS as readonly string[]).includes(tab);
}

/** Quem cai na tela de Configurações básicas (só trocar a senha). */
export function settingsOnlyRole(role: string): boolean {
  return role === 'tecnico';
}

/** Atendente vê a lista completa de avisos (somente leitura). */
export function attendantNoticesRole(role: string): boolean {
  return role === 'caixa';
}

/** Rótulo da aba 'notices': só o Dono vê "Avisos e configurações". */
export function tabLabelForRole(tab: string, label: string, role: string): string {
  if (tab === 'notices' && settingsOnlyRole(role)) return 'Configurações';
  if (tab === 'notices' && attendantNoticesRole(role)) return 'Avisos';
  return label;
}

export function shortTabLabelForRole(tab: string, label: string, role: string): string {
  if (tab === 'notices' && settingsOnlyRole(role)) return 'Config.';
  if (tab === 'notices' && attendantNoticesRole(role)) return 'Avisos';
  return label;
}
