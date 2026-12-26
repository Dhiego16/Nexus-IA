# Kactu's Assistência Técnica — PDV

Sistema de PDV e ordens de serviço da **Kactu's Assistência Técnica**
(Rua 23, em frente ao Terminal de Ônibus — Senador Canedo · WhatsApp (62) 99128-2841 ·
garantia padrão de 3 meses).

## O que tem

- **Login por perfil + senha:** admin/dono, atendente/caixa e técnico. A senha é
  verificada no servidor (POST /api/login, hash scrypt) e o cliente entra com
  custom token do Firebase; não há mais login anônimo nem PIN em texto puro no
  banco. Senha inicial `1234` para os três perfis seedados, trocável em
  Avisos → Equipe (só o admin). Após 5 tentativas erradas, o usuário fica
  bloqueado por 15 minutos.
- **Ordens de serviço:** abertura com cliente novo ou cadastrado, aparelho (marca, modelo,
  IMEI, senha), defeito, prioridade e previsão; etapas Recebido → Em análise →
  Aguard. aprovação → Em reparo → Pronto → Entregue; diagnóstico, serviço executado,
  peças do estoque com baixa automática, mão de obra, desconto e total. Salvar fecha o
  modal (criar e editar). Busca por nº/cliente/aparelho/defeito, filtro por status e
  por técnico. Técnico responsável atribuído em cada OS. A validação de marca, modelo
  e defeito acontece antes de criar um cliente novo — antes, o cliente era criado
  primeiro e ficava órfão quando a validação falhava.
- **PDV de caixa:** grade de produtos, item avulso, cobrança direta de OS pronta (marca
  a OS como paga e entregue — as OS prontas aparecem como botões "Carregar OS #…"),
  Pix / dinheiro com troco / cartões, desconto e baixa de estoque. Cobrar uma OS
  acrescenta os itens ao carrinho (não substitui o que já estava lá) e as peças da OS
  não têm a baixa de estoque repetida — a baixa já foi feita quando entraram na OS.
  Dá para cobrar mais de uma OS no mesmo carrinho: o fechamento marca TODAS como
  pagas e entregues (cada item da OS carrega o id dela) e o cupom lista todas as OS;
  o cliente da venda é o da primeira OS. O botão + do carrinho e o fechamento da
  venda checam o estoque — não dá para vender acima do disponível.
  Atalhos: `/` busca produto, `Ctrl+Enter` fecha a venda.
- **Caixa do dia:** abertura com fundo de caixa, sangria e suprimento, saldo esperado
  EM DINHEIRO (abertura + vendas em dinheiro + suprimento − despesas − sangrias) e
  fechamento com valor contado e diferença. Pix e cartão aparecem num card separado e
  não entram no saldo esperado — o operador conta só o dinheiro da gaveta. Histórico
  de caixas.
- **Comissão do técnico:** % da mão de obra (padrão 20%, editável em Avisos → Dados
  da loja) das OS pagas e entregues no mês, por técnico, no painel do dono.
- **Backup:** exportar e importar todos os dados em JSON (Avisos → Dados da loja).
  Recomendado com frequência, como cópia de segurança além da nuvem.
- **Apagar dados da loja (só Dono):** Avisos → Dados da loja → “Apagar todos
  os dados e zerar a numeração” apaga clientes, produtos, OS, vendas,
  despesas, caixa e avisos na nuvem e nos aparelhos, recomeça a numeração
  (OS #1001, venda #5001) e preserva equipe, senhas e configurações. O
  servidor (`POST /api/reset-data`, só admin) incrementa a geração dos
  dados (`dataEpoch`): aparelho com fila antiga descarta a fila e backup
  de antes da limpeza não importa, para nada apagado ressuscitar. Antes
  de usar, publique o `firestore.rules` atualizado no console do Firebase
  (Firestore → Regras) e feche/reabra o PDV nos outros aparelhos.
- **Estoque:** peças e acessórios com custo, preço, entrada/saída manual e alerta de
  estoque baixo. Não dá para excluir um produto já usado numa OS.
- **Caixa do dia:** fechar o caixa exige digitar o valor contado — fechar sem contar não passa em silêncio. Não dá para excluir um produto já usado numa OS.
- **Clientes:** cadastro com histórico de OS e WhatsApp.
- **Painel do dono:** vendas de hoje e do mês, saídas de caixa, gráfico de 7 dias,
  vendas por forma de pagamento e reimpressão de cupons.
- **WhatsApp:** a cada abertura de OS e mudança de status, o sistema gera o aviso na
  aba Avisos com mensagem montada a partir de modelos editáveis
  (`{nome}`, `{aparelho}`, `{os}`, `{status}`, `{valor}`, `{previsao}`,
  `{garantia}`, `{loja}`, `{endereco}`, `{whatsapp}` — `{garantia}` é a
  garantia da loja em meses, ex.: “3 meses”). Sem API oficial: o envio é com um toque no WhatsApp.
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

## Dados — sincronização na nuvem (Firestore)

Os dados ficam no **Firestore** (projeto Firebase `kactus-pdv`, separado só
para o PDV, região São Paulo) e sincronizam entre os computadores da loja
em tempo real. O `localStorage` continua como cache imediato: o app abre
instantâneo com os dados locais e funciona sem internet, enviando quando a
internet voltar.

- **Modelo:** um documento por entidade — coleções `users`, `customers`,
  `products`, `orders`, `sales`, `expenses`, `cashSessions` e
  `notifications` (id do documento = id da entidade), mais `meta/settings`
  (dados da loja) e `meta/counters` (próximos nº de OS e de venda). Nunca
  um único documento com o JSON inteiro: dois computadores editando
  entidades diferentes nunca se sobrescrevem. O diff de cada mudança
  distingue: documento novo vai inteiro (`setDoc`); documento existente
  vai só com os campos alterados (`updateDoc`, "patch"); baixa de estoque
  vai como delta, aplicado com `FieldValue.increment()` (atômico). Edições
  simultâneas **na mesma entidade e no mesmo campo** resolvem por
  último-a-escrever; edições em campos diferentes da mesma entidade não
  se sobrescrevem mais. Duas baixas de estoque do mesmo produto ao mesmo
  tempo somam (nenhum decremento se perde).
- **Fila offline:** os diffs que não puderam ser enviados (sem internet)
  ficam numa fila FIFO persistida no `localStorage`
  (`kactus-pdv-outbox-v1`), que sobrevive ao reload da aba; o envio retenta
  sozinho e cada diff só sai da fila depois de aplicado no servidor (não é
  reenviado). Limitação conhecida: se a aba recarregar no intervalo entre
  o servidor aplicar um delta de estoque e a fila ser salva, o delta pode
  ser aplicado duas vezes na volta (janela de milissegundos); reenvios de
  `setDoc`/`updateDoc` são idempotentes e não têm esse risco.
- **Números de OS e de venda:** reservados por transação atômica no
  `meta/counters`, para dois computadores nunca criarem duas OS com o
  mesmo número. Sem nuvem (offline), o app usa o contador local como
  antes. Limitação conhecida: um aparelho que cria OS offline e outro
  online ao mesmo tempo podem gerar números duplicados — nesse caso os
  dois ficam visíveis na lista com o mesmo número e a loja resolve
  manualmente.
- **Migração:** na primeira abertura com a nuvem, se ela estiver vazia o
  app envia os dados do aparelho uma vez; se ela já tiver dados, a nuvem
  prevalece e o aparelho vira cache. O backup JSON (exportar/importar)
  continua funcionando como antes. Vendas antigas com `orderId` guardando
  o número da OS (em vez do id) são migradas na carga: o número é
  resolvido para o id da OS de mesmo número.
- **Auth:** login pelo servidor (POST /api/login, PIN verificado contra
  hash scrypt, bloqueio após 5 erros por 15 min) e entrada no Firebase com
  custom token; não há mais login anônimo nem PIN em texto puro no banco.
  A senha do aparelho do cliente só aparece para técnico e admin (o caixa
  vê o campo mascarado) e o diagnóstico só é editável por técnico e admin
  — as duas travas são de interface: as regras do Firestore permitem
  escrita de OS para os três perfis. As regras (`firestore.rules`, no
  repo) só permitem leitura/escrita para usuário autenticado com o custom
  token. O controle por perfil (admin/caixa/técnico) continua sendo feito
  no app.
- **Config:** variáveis `VITE_FIREBASE_*` no Vercel (apiKey, authDomain,
  projectId, storageBucket, messagingSenderId, appId) e
  `FIREBASE_SERVICE_ACCOUNT` (chave da conta de serviço, JSON) para os
  endpoints `/api/*`. Sem elas, a nuvem fica desligada e o app funciona
  só com localStorage, como antes.
- **Para ligar (console do Firebase, feito à mão):** (1) criar a variável
  `FIREBASE_SERVICE_ACCOUNT` no Vercel com a chave da conta de serviço;
  (2) fazer o redeploy para o novo login entrar em produção; (3) SÓ
  DEPOIS do redeploy, Firestore Database → Regras → colar o conteúdo de
  `firestore.rules` → Publicar. Publicar as regras antes do redeploy
  quebra o login da produção antiga, que ainda usa o login anônimo
  removido na Fase 1. Sem esses passos o app mostra "Nuvem com erro" e
  continua só local.

## Desenvolvimento

```bash
npm install
npm run dev     # ambiente local
npm run build   # build de produção (tsc + vite)
npm test        # testes de lógica (115 grupos: migração, comissão, caixa, sincronização, Fase 2, previsão e Fase 3)
```

Deploy automático no Vercel a cada push na branch `main`.
