// Confere o telefone da consulta pública — mesma regra do cliente
// (store.phoneMatches), copiada para o servidor em vez de importada:
// o store do cliente não pode ser puxado para a função serverless.
// Exige pelo menos 8 dígitos e aceita o número completo ou só os últimos 8.
// Telefone vazio NUNCA confere.
export function phoneMatches(customerPhone: string, inputPhone: string): boolean {
  const cust = (customerPhone || '').replace(/\D/g, '');
  const input = (inputPhone || '').replace(/\D/g, '');
  if (!cust || input.length < 8) return false;
  if (cust === input) return true;
  return cust.endsWith(input.slice(-8)) || input.endsWith(cust.slice(-8));
}
