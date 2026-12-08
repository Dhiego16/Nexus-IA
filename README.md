# Kactu's Assistência Técnica — PDV

Sistema de PDV e ordens de serviço da **Kactu's Assistência Técnica**
(Rua 23, em frente ao Terminal de Ônibus — Senador Canedo · WhatsApp (62) 99128-2841 ·
garantia padrão de 3 meses).

## O que tem

- **Login por perfil + PIN:** admin/dono, atendente/caixa e técnico. PIN inicial `1234`
  para todos, trocável em Avisos → Equipe.
- **Ordens de serviço:** abertura com cliente novo ou cadastrado, aparelho (marca, modelo,
  IMEI, senha), defeito, prioridade e previsão; etapas Recebido → Em análise →
  Aguard. aprovação → Em reparo → Pronto → Entregue; diagnóstico, serviço executado,
  peças do estoque com baixa automática, mão de obra, desconto e total. Salvar fecha o
  modal (criar e editar). Busca por nº/cliente/aparelho/defeito, filtro por status e
  por técnico. Técnico responsável atribuído em cada OS.
- **PDV de caixa:** grade de produtos, item avulso, cobrança direta de OS pronta (marca
  a OS como paga e entregue — as OS prontas aparecem como botões "Carregar OS #…"),
  Pix / dinheiro com troco / cartões, desconto e baixa de estoque. Cobrar uma OS
  acrescenta os itens ao carrinho (não substitui o que já estava lá) e as peças da OS
  não têm a baixa de estoque repetida — a baixa já foi feita quando entraram na OS.
  Atalhos: `/` busca produto, `Ctrl+Enter` fecha a venda.
- **Caixa do dia:** abertura com fundo de caixa, sangria e suprimento, saldo esperado
  (abertura + vendas + suprimento − despesas − sangrias) e fechamento com valor
  contado e diferença. Histórico de caixas.
- **Comissão do técnico:** % da mão de obra (padrão 20%, editável em Avisos → Dados
  da loja) das OS pagas e entregues no mês, por técnico, no painel do dono.
- **Backup:** exportar e importar todos os dados em JSON (Avisos → Dados da loja).
  Recomendado com frequência, pois os dados vivem só no navegador deste PC.
- **Estoque:** peças e acessórios com custo, preço, entrada/saída manual e alerta de
  estoque baixo. Não dá para excluir um produto já usado numa OS.
- **Caixa do dia:** fechar o caixa exige digitar o valor contado — fechar sem contar não passa em silêncio. Não dá para excluir um produto já usado numa OS.
- **Caixa do dia:** fechar o caixa exige digitar o valor contado — fechar sem contar não passa em silêncio.
- **Clientes:** cadastro com histórico de OS e WhatsApp.
- **Painel do dono:** vendas de hoje e do mês, saídas de caixa, gráfico de 7 dias,
  vendas por forma de pagamento e reimpressão de cupons.
- **WhatsApp:** a cada abertura de OS e mudança de status, o sistema gera o aviso na
  aba Avisos com mensagem montada a partir de modelos editáveis
  (`{nome}`, `{aparelho}`, `{os}`, `{status}`, `{valor}`, `{previsao}`, `{loja}`,
  `{endereco}`, `{whatsapp}`). Sem API oficial: o envio é com um toque no WhatsApp.
- **Consulta do cliente:** na tela de acesso, “Consultar o status do meu aparelho”,
  pública e sem senha — pede o número da OS e o telefone cadastrado e mostra a etapa
  atual numa linha do tempo, previsão, diagnóstico e valor. Não expõe IMEI, senha do
  aparelho nem observações internas.
- **Impressão:** botão “Imprimir OS” na OS e “Imprimir cupom” ao fechar a venda no PDV
  (e reimpressão pelo Financeiro). Prévia com térmica 80mm, térmica 58mm ou folha A4
  com assinaturas. Os impressos trazem logo, nome, endereço, WhatsApp e garantia.

## Uso principal: computadores da loja (desktop-first)

Layout largo, tabelas completas sem rolagem lateral, PDV com grade de produtos +
carrinho lado a lado e atalhos de teclado. Continua responsivo no celular.

## Dados — importante

Nesta versão Vercel os dados ficam salvos no navegador/aparelho
(`localStorage`) e **não sincronizam** entre o caixa e o técnico em aparelhos
diferentes. A sincronização multi-aparelho fica para uma fase 2, com backend.

## Desenvolvimento

```bash
npm install
npm run dev     # ambiente local
npm run build   # build de produção (tsc + vite)
node tests/smoke.mjs   # teste de fumaça da lógica (migração, comissão, caixa)
```

Deploy automático no Vercel a cada push na branch `main`.
