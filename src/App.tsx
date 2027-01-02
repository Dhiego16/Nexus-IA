import { Fragment, lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { DB, User } from './types';
import { loadDB, localCacheSavedAt, normalizeDB, refreshOrderNoticeMessages, roleLabel, saveDB, canSeeProduct, uid } from './store';
import { clearLocalSnapshot, loadLocalSnapshot, shouldUseSnapshot, snapshotRecordCount } from './localSnapshot';
import {
  clearPdvLocalCache, hasPendingOutbox, loadSessionMarker, saveSessionMarker,
} from './sessionLocal';
import { newPinError, onlyPinDigits } from './pinPolicy';
import {
  applyRemoteDB, deepEqual, diffDB, diffIsEmpty, localHasData,
  outboxStorageKey, parseOutbox, serializeOutbox,
} from './cloudSync';
import type { CloudHandle, CloudStatus } from './cloud';
import { gateCloudStatus, initialCloudStatusGate, type CloudStatusGate } from './cloudStatus';
import { LOGO_DATA_URI } from './logo';
import { qrSvg } from './qr';
const Orders = lazy(() => import('./components/Orders'));
const Pos = lazy(() => import('./components/Pos'));
const Stock = lazy(() => import('./components/Stock'));
const Customers = lazy(() => import('./components/Customers'));
// Painel é a tela inicial do dono: import direto, sem esperar chunk
// com a área principal vazia no recarregamento (vídeo de 01/01/2027).
import Dashboard from './components/Dashboard';
const CashRegister = lazy(() => import('./components/CashRegister'));
const Notifications = lazy(() => import('./components/Notifications'));
const AttendantNotices = lazy(() => import('./components/AttendantNotices'));
const TechnicianSettings = lazy(() => import('./components/TechnicianSettings'));
const Compatibility = lazy(() => import('./components/Compatibility'));
const Subscriptions = lazy(() => import('./components/Subscriptions'));
const DeviceSales = lazy(() => import('./components/DeviceSales'));
const Receivables = lazy(() => import('./components/Receivables'));
const NfseTab = lazy(() => import('./components/NfseTab'));
import { SkeletonAba } from './components/Skeleton';
import { PopupHost } from './components/Popup';
import { StatusToasts } from './components/StatusToasts';
import { initialTabForRole, type AppTab } from './initialTab';
import { attendantNoticesRole, settingsOnlyRole, shortTabLabelForRole, tabAllowedForRole, tabLabelForRole } from './roleAccess';
import { bottomTabsForRole, visibleTabsForRole } from './menuNav';
import MenuIcon from './components/MenuIcon';
import {
  deveEnviarAutomatico, gatewayDefinirOficial, gatewayEnviar, gatewayEstadoEnvio,
  gatewayStatus, loadWhatsappConfig,
} from './whatsappLocal';
import { senderGate } from './whatsappSender';
import { normalizeWhatsappOfficialConfig, WHATSAPP_OFFICIAL_ENABLED } from './whatsappOfficial';
import { mergeShofSync, parseShofPacote } from './shoficina';
import { shofSyncAck, shofSyncPacote, shofSyncStatus } from './shoficinaSync';
import { mergeUnitvAutoImport } from './subscriptions';
import {
  confirmarRenovacoesDoPainel, registrarAvisoRenovacao, unitvAck, unitvAssinaturaPacote,
  unitvPacote, unitvPendente, unitvStatus,
} from './unitvSync';
import {
  claimNotification, getIdToken, heartbeatWhatsappSender, listarNumerosLivresOs,
  registrarBloqueioWhatsapp,
} from './cloud';
import {
  closureHoldsAutoNotice, planUnitvNotices, refreshUnitvNoticeMessages,
  staleUnitvNoticeIds, unitvNoticeSendable,
} from './unitvNotices';
import {
  isShofNotice, planShofNotices, repararAvisosShof, shofNoticeSendable,
  staleShofNoticeIds,
} from './shofNotices';
import { pendingReminderSendable } from './pendingOrders';
import { receivableReminderSendable } from './receivables';
import {
  nfseDraftDiscarded, nfseDraftFromOrder, nfseEligibleAuto, nfseInvoiceFor, nfseList,
  nfsePendingCount, nfseSaveDraft, normalizeFiscalConfig, type NfseInvoice,
} from './nfse';

type Tab = AppTab | 'devices' | 'receivables' | 'nfse';


export default function App() {
  const [db, setDb] = useState<DB>(() => loadDB());
  const dbRef = useRef(db);
  const cloudRef = useRef<CloudHandle | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CloudStatus>('off');
  const [cloudDetail, setCloudDetail] = useState('');
  const [user, setUser] = useState<User | null>(null);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [pinFocused, setPinFocused] = useState(false);
  // Bolha do PIN no celular (02/01/2027): ao conferir, as caixinhas
  // se juntam numa bolha com carregamento no centro; verde se a senha
  // estiver certa, vermelho se errada e volta para digitar.
  const [pinPhase, setPinPhase] = useState<'typing' | 'checking' | 'ok' | 'error'>('typing');
  const pinInputRef = useRef<HTMLInputElement | null>(null);
  // Volta ao login sempre com a bolha zerada (bug 02/01/2027): sem
  // isto o verde do acerto ficava preso ao sair e as caixinhas só
  // reapareciam depois de errar a senha.
  function resetPinBubble() {
    setPin('');
    setPinPhase('typing');
    setPinFocused(false);
  }
  const [loginError, setLoginError] = useState('');
  // Aprovação por QR: PIN certo no PC/programa instalado, Face ID no iPhone.
  const [approvalQr, setApprovalQr] = useState<{ pendingToken: string; approvalId: string; qrUrl: string } | null>(null);
  const [approveParam] = useState(() => {
    try { return new URLSearchParams(window.location.search).get('aprovar'); } catch { return null; }
  });
  const [approveState, setApproveState] = useState<'idle' | 'working' | 'done'>('idle');
  const [approveError, setApproveError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  // Cliente pré-selecionado para a próxima OS (botão "Nova OS" em Clientes)
  const [newOrderCustomerId, setNewOrderCustomerId] = useState<string | null>(null);
  const [initialOrderId, setInitialOrderId] = useState<string | null>(() => {
    try { return new URLSearchParams(window.location.search).get('os'); } catch { return null; }
  });
  const [showMoreTabs, setShowMoreTabs] = useState(false);
  const [nfseInvoices, setNfseInvoices] = useState<NfseInvoice[]>([]);
  const nfseAutoTriedRef = useRef<Set<string>>(new Set());
  // Auditoria 30/12/2026: refresh na abertura / entrada offline /
  // troca obrigatória de senha fraca.
  const [restoring, setRestoring] = useState(true);
  const [offlineEntry, setOfflineEntry] = useState(false);
  const [mustChange, setMustChange] = useState<{ user: User; currentPin: string } | null>(null);
  const [newPin, setNewPin] = useState('');
  const [newPin2, setNewPin2] = useState('');
  const [changeError, setChangeError] = useState('');
  const [changingPin, setChangingPin] = useState(false);

  // Nuvem (Firestore): só inicia DEPOIS do login, com o usuário já
  // autenticado via custom token (POST /api/login). Antes do login, a
  // tela de acesso não carrega nenhum dado da nuvem. Sem consulta
  // pública de status (retirada em 02/01/2027 a pedido do Dhiego:
  // informação do cliente só pelo WhatsApp da loja).
  // Depois, cada mudança local é empurrada e cada mudança remota chega
  // pelo listener em tempo real.
  const cloudRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Selo da nuvem sem piscar (31/12/2026): erro transitório do canal
  // Realtime não vira "erro" na tela nem faz o banner entrar/sair
  // empurrando a tela atrás; erro persistente aparece com motivo e
  // última sincronização boa. Ver src/cloudStatus.ts.
  const cloudGateRef = useRef<CloudStatusGate>(initialCloudStatusGate());
  const cloudGateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function reportCloudStatus(s: CloudStatus, detail?: string) {
    const now = Date.now();
    const { gate, showPendingAt } = gateCloudStatus(cloudGateRef.current, s, detail || '', now);
    cloudGateRef.current = gate;
    if (cloudGateTimerRef.current) clearTimeout(cloudGateTimerRef.current);
    cloudGateTimerRef.current = null;
    if (showPendingAt !== null && gate.pending) {
      const pending = gate.pending;
      cloudGateTimerRef.current = setTimeout(
        () => reportCloudStatus(pending.status, pending.detail),
        Math.max(0, showPendingAt - now),
      );
    }
    setCloudStatus((prev) => (prev === gate.shown ? prev : gate.shown));
    setCloudDetail((prev) => (prev === gate.detail ? prev : gate.detail));
  }
  // Já houve mudança nesta sessão (local ou da nuvem)? O backup local
  // da abertura nunca atropela dado mais novo que já entrou.
  const dbTouchedRef = useRef(false);

  // Abertura pelo backup local (29/12/2026, pedido do Dhiego): a tela
  // parte do que está guardado neste aparelho (IndexedDB) e a nuvem só
  // traz o que mudou, pelos listeners. O localStorage sozinho não
  // guardava a base grande (cota), então a abertura dependia da nuvem.
  useEffect(() => {
    let alive = true;
    void loadLocalSnapshot().then((snap) => {
      if (!alive || dbTouchedRef.current || !snap) return;
      const current = dbRef.current;
      if (!shouldUseSnapshot(current, snap, localCacheSavedAt())) return;
      const fromLocal = normalizeDB(snap.db);
      dbRef.current = fromLocal;
      setDb(fromLocal);
    });
    return () => { alive = false; };
  }, []);

  async function startCloud(attempt = 0) {
    cloudRef.current?.stop();
    cloudRef.current = null;
    const { initCloud } = await import('./cloud');
    const handle = await initCloud({
      local: dbRef.current,
      onRemote: (remote) => {
        const prev = dbRef.current;
        const merged = applyRemoteDB(prev, remote);
        if (!deepEqual(prev, merged)) {
          dbTouchedRef.current = true;
          dbRef.current = merged;
          setDb(merged);
          saveDB(merged);
        }
      },
      onStatus: reportCloudStatus,
    });
    cloudRef.current = handle;
    if (!handle) {
      // A nuvem não iniciou neste aparelho (ex.: sessão ainda não pronta,
      // cache bloqueado): tenta de novo sozinha com espera crescente,
      // em vez de ficar desligada até recarregar a página. O estado
      // 'error'/'off' fica visível na tela enquanto isso.
      const delays = [5000, 15000, 30000, 60000];
      const wait = delays[Math.min(attempt, delays.length - 1)];
      if (cloudRetryRef.current) clearTimeout(cloudRetryRef.current);
      cloudRetryRef.current = setTimeout(() => void startCloud(attempt + 1), wait);
    }
  }

  function update(fn: (d: DB) => void) {
    dbTouchedRef.current = true;
    const prev = dbRef.current;
    const next = structuredClone(prev);
    fn(next);
    dbRef.current = next;
    setDb(next);
    saveDB(next);
    if (cloudRef.current) {
      cloudRef.current.pushDiff(prev, next);
    } else {
      // Entrada offline (sem sessão renovada ainda): a alteração vai
      // para a mesma fila offline que a nuvem lê ao iniciar — nada se
      // perde quando a internet voltar e o refresh acontecer.
      try {
        const diff = diffDB(prev, next);
        if (!diffIsEmpty(diff)) {
          const fila = parseOutbox(localStorage.getItem(outboxStorageKey()));
          fila.push(diff);
          localStorage.setItem(outboxStorageKey(), serializeOutbox(fila));
        }
      } catch { /* cache local já guardou a tela */ }
    }
  }

  // Avisos automáticos do UniTV (29/12/2026): vencendo em 3 dias,
  // vencendo hoje e vencido há 1 dia nascem sozinhos na fila de avisos
  // (id determinístico por ciclo — reabrir ou outro aparelho não
  // duplica). Aviso de ciclo que já renovou é descartado. Só Dono e
  // Atendente geram (técnico não mexe com assinatura); o envio em si
  // é o mesmo caminho dos avisos de OS, logo abaixo, com trava de
  // horário comercial só para o UniTV.
  useEffect(() => {
    if (!user || user.role === 'tecnico') return;
    function gerarAvisosUnitv() {
      const atual = dbRef.current;
      const novos = planUnitvNotices(atual);
      // Descartar aviso velho e reescrever texto de pendente é só do
      // Dono (02/01/2027): a atendente não vê nem edita aviso, e o
      // servidor barra — gerar esse diff no aparelho dela envenenaria
      // a fila offline. Aviso novo ela continua gerando normalmente.
      const velhos = user?.role === 'admin' ? staleUnitvNoticeIds(atual) : [];
      // Pendente segurado que atravessou o vencimento: texto no
      // tempo certo ("venceu em", pedido do Dhiego em 02/01/2027).
      // Idem aviso de OS pendente sem previsão: a frase com
      // tracinho some antes de enviar (02/01/2027).
      const textos = user?.role === 'admin'
        ? [...refreshUnitvNoticeMessages(atual), ...refreshOrderNoticeMessages(atual)]
        : [];
      if (!novos.length && !velhos.length && !textos.length) return;
      update((d) => {
        for (const n of novos) {
          if (!d.notifications.some((y) => y.id === n.id)) d.notifications.unshift(n);
        }
        for (const id of velhos) {
          const x = d.notifications.find((y) => y.id === id);
          if (x && x.status === 'pendente') x.status = 'descartado';
        }
        for (const t of textos) {
          const x = d.notifications.find((y) => y.id === t.id);
          if (x && x.status === 'pendente') x.message = t.message;
        }
      });
    }
    gerarAvisosUnitv();
    const timer = setInterval(gerarAvisosUnitv, 60000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, db.subscriptions, db.notifications, db.settings]);

  // WhatsApp automático pelo PC da loja: se este aparelho tem o gateway
  // local configurado e ligado (Avisos → WhatsApp automático), os avisos
  // pendentes com telefone são enviados sozinhos. Sem gateway no ar, o
  // aviso segue pendente e o botão manual é a reserva.
  //
  // UM ENVIADOR SÓ (29/12/2026): dois PCs com programinha e WhatsApps
  // diferentes mandariam o mesmo aviso duas vezes, um de cada número.
  // Trava dupla: (1) só o PC designado pelo Dono como enviador oficial
  // envia — outro PC é bloqueado e a tentativa fica registrada para o
  // Dono ver; (2) cada aviso é reivindicado numa transação da nuvem
  // antes de enviar — em corrida, só um PC ganha. Sem reivindicação
  // (nuvem fora, programinha antigo sem identidade), não envia: o
  // aviso espera o próximo ciclo.
  const enviandoRef = useRef(false);
  const bloqueioRegistradoRef = useRef(0);
  useEffect(() => {
    if (!user) return;
    let vivo = true;
    async function tentarEnviar() {
      const cfg = loadWhatsappConfig();
      if (!cfg.ativo || !cfg.chave || enviandoRef.current) return;
      enviandoRef.current = true;
      try {
        const st = await gatewayStatus(cfg);
        if (!st.conectado || !st.pareado) return;
        const oficialId = dbRef.current.settings.whatsappEnviadorId;
        const gate = senderGate(oficialId, st.pcId);
        // Mantém a marcação dentro do programinha em dia com a
        // designação do Dono: PC não oficial recusa no próprio programa.
        try {
          if (gate.motivo === 'oficial' && st.oficial === false) await gatewayDefinirOficial(cfg, true);
          if (gate.motivo === 'outro-pc' && st.oficial !== false) await gatewayDefinirOficial(cfg, false);
        } catch { /* programinha antigo sem a rota: o portão daqui já bloqueia */ }
        if (!gate.pode) {
          if (st.pcId && Date.now() - bloqueioRegistradoRef.current > 10 * 60 * 1000) {
            bloqueioRegistradoRef.current = Date.now();
            void registrarBloqueioWhatsapp(
              { pcId: st.pcId, nomePc: st.nomePc || 'PC sem nome' },
              dbRef.current.dataEpoch ?? 0,
            );
          }
          return;
        }
        if (st.pcId) {
          void heartbeatWhatsappSender(
            { pcId: st.pcId, nomePc: st.nomePc || 'PC da loja', numero: st.numero },
            dbRef.current.dataEpoch ?? 0,
          );
        }
        // Aviso de OS lançado no PDV sai a qualquer hora; o do UniTV
        // e o que nasceu da sincronização do SHOficina só em horário
        // comercial (seg–sáb 8h–19h), segurando fora dele, e só se o
        // status/ciclo continuar valendo. Em fechamento da loja
        // (feriado/recesso) nenhum aviso automático sai: fica
        // segurado na fila e sai na reabertura, sem perder.
        const officialCfg = normalizeWhatsappOfficialConfig(dbRef.current.settings.whatsappOfficial);
        // Cópia de teste (build com VITE_PDV_TESTE=1): aviso de OS sai
        // mesmo no fechamento, para provar o automático no notebook.
        const ambienteTeste = import.meta.env.VITE_PDV_TESTE === '1';
        const pendentes = dbRef.current.notifications.filter(
          (n) => deveEnviarAutomatico(n) &&
            !closureHoldsAutoNotice(n, ambienteTeste) &&
            (!(officialCfg.enabled && officialCfg.mode === 'oficial') || (officialCfg.fallbackLocal && Boolean(n.officialError))) &&
            (n.kind !== 'unitv' || unitvNoticeSendable(n, dbRef.current)) &&
            (!isShofNotice(n) || shofNoticeSendable(n, dbRef.current)) &&
            (!n.reminderType || (n.reminderType === 'os-parada'
              ? pendingReminderSendable(n, dbRef.current)
              : receivableReminderSendable(n, dbRef.current))),
        );
        for (const aviso of pendentes) {
          if (!vivo) break;
          try {
            // Reivindicação atômica na nuvem antes de enviar. Sem
            // identidade do PC ou sem ganhar a reivindicação, este
            // aviso não sai por aqui.
            if (!st.pcId) break;
            const ganhou = await claimNotification(
              aviso.id, st.pcId, st.nomePc || 'PC da loja', dbRef.current.dataEpoch ?? 0,
            );
            if (!ganhou) continue;
            let estado = await gatewayEnviar(cfg, { ...aviso, remetenteId: st.pcId });
            // Espera a fila do PC confirmar (pausa anti-bloqueio inclusa).
            for (let i = 0; estado === 'fila' && i < 20 && vivo; i++) {
              await new Promise((r) => setTimeout(r, 3000));
              estado = (await gatewayEstadoEnvio(cfg, aviso.id)) || 'fila';
            }
            if (estado === 'enviado') {
              update((d) => {
                const x = d.notifications.find((y) => y.id === aviso.id);
                if (x && x.status === 'pendente') {
                  x.status = 'enviado';
                  x.sentVia = 'automatico';
                  x.sentAt = new Date().toISOString();
                  delete x.autoError;
                }
              });
            } else if (estado === 'erro') {
              update((d) => {
                const x = d.notifications.find((y) => y.id === aviso.id);
                if (x) x.autoError = 'O envio automático falhou. Use o botão manual ou confira o programa no PC.';
              });
            }
          } catch {
            // Gateway fora do ar neste momento: tenta de novo no próximo ciclo.
            break;
          }
        }
      } catch {
        // PC/gateway desligado: silêncio, o aviso continua pendente.
      } finally {
        enviandoRef.current = false;
      }
    }
    void tentarEnviar();
    const timer = setInterval(() => void tentarEnviar(), 20000);
    return () => { vivo = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, db.notifications]);

  // WhatsApp oficial Meta: desligado por padrão. Só chama o servidor
  // quando o Dono ativar modo oficial; servidor reivindica cada aviso
  // e a reserva local só entra se a Meta falhar (filtro acima).
  const officialSendingRef = useRef(false);
  useEffect(() => {
    if (!WHATSAPP_OFFICIAL_ENABLED || !user || user.role === 'tecnico') return;
    let vivo = true;
    async function tentarOficial() {
      const cfg = normalizeWhatsappOfficialConfig(dbRef.current.settings.whatsappOfficial);
      if (!cfg.enabled || cfg.mode !== 'oficial' || officialSendingRef.current) return;
      if (!dbRef.current.notifications.some((n) => n.status === 'pendente' && n.phone)) return;
      officialSendingRef.current = true;
      try {
        const idToken = await getIdToken();
        if (!idToken || !vivo) return;
        await fetch('/api/whatsapp-official', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
          body: JSON.stringify({ action: 'sendPending' }),
        });
      } catch { /* reserva/manual continua valendo */ }
      finally { officialSendingRef.current = false; }
    }
    void tentarOficial();
    const timer = setInterval(() => void tentarOficial(), 20000);
    return () => { vivo = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, db.notifications, db.settings]);

  // Sincronização automática SHOficina → PDV (30/12/2026): o mesmo
  // programinha local do PC da loja vigia os backups do sistema antigo.
  // De minuto em minuto, dono/atendente com o programinha configurado
  // neste aparelho pergunta se há backup novo; havendo, mescla só o
  // novo/alterado (mergeShofSync: clientes/OS/aparelhos de 2026+,
  // sem produtos; lançamento do PDV nunca é apagado nem sobrescrito,
  // divergência vira conflito visível para o Dono) e confirma com o
  // ack. Técnico não sincroniza. Gateway fora do ar ou sem backup
  // novo: silêncio total, sem popup.
  const shofSyncRef = useRef(false);
  // Número livre já tentado nesta sessão: força uma passada da
  // sincronização mesmo sem arquivo novo do SHOficina (senão a OS
  // real com número livre, ex. 10544, só entraria na próxima mudança
  // lá), sem repetir a mescla inteira a cada minuto.
  const shofLivresTentadosRef = useRef('');
  useEffect(() => {
    if (!user || user.role === 'tecnico') return;
    let vivo = true;
    async function sincronizarShof() {
      const cfg = loadWhatsappConfig();
      if (!cfg.ativo || !cfg.chave || shofSyncRef.current) return;
      shofSyncRef.current = true;
      try {
        const status = await shofSyncStatus(cfg);
        if (!vivo || !status.ativo) return;
        // Número livre de OS manual excluída não barra a importação:
        // a OS real do SHOficina com esse número entra (10544). Sem
        // arquivo novo pendente, uma passada forçada por sessão traz
        // essa OS sem esperar a próxima mudança no SHOficina.
        const numerosLivres = new Set(await listarNumerosLivresOs());
        if (!vivo) return;
        const chaveLivres = [...numerosLivres].sort((a, b) => a - b).join(',');
        const forcarPorNumeroLivre = numerosLivres.size > 0
          && chaveLivres !== shofLivresTentadosRef.current;
        if (!status.pendente && !forcarPorNumeroLivre) return;
        if (forcarPorNumeroLivre) shofLivresTentadosRef.current = chaveLivres;
        const resposta = await shofSyncPacote(cfg);
        if (!vivo || !resposta) return;
        const pacote = parseShofPacote(resposta.pacote);
        if (!pacote) return;
        // Mescla e gravação sem espera no meio: o resultado parte do
        // banco atual deste aparelho, incluindo o que acabou de entrar.
        const atual = dbRef.current;
        const resultado = mergeShofSync(atual, pacote, resposta.estado || {}, {
          forcar: new Set(resposta.forcar || []),
          numerosLivres,
        });
        // Aviso ao cliente (30/12/2026): OS recente que cai já com
        // status (aguardando aprovação, em reparo, pronto...) ou que
        // muda de status no sync gera o aviso de WhatsApp na mesma
        // fila dos avisos de OS — um por OS+status, só recente, sem
        // histórico nem carga em massa (src/shofNotices.ts). Aviso
        // segurado por falta de valor/telefone é liberado aqui quando
        // o dado aparece; aviso cujo status não vale mais é descartado.
        const dbPlano = {
          customers: resultado.customers,
          orders: resultado.orders,
          notifications: atual.notifications,
          settings: atual.settings,
        };
        const plano = planShofNotices(dbPlano, resultado.osEventos);
        const reparos = repararAvisosShof(dbPlano);
        const velhos = staleShofNoticeIds({
          ...dbPlano,
          notifications: [...plano.avisos, ...atual.notifications],
        });
        const mudou =
          !deepEqual(atual.customers, resultado.customers) ||
          !deepEqual(atual.products, resultado.products) ||
          !deepEqual(atual.orders, resultado.orders) ||
          !deepEqual(atual.deviceSales, resultado.deviceSales) ||
          plano.avisos.length > 0 || reparos.length > 0 || velhos.length > 0;
        if (mudou) {
          update((d) => {
            d.customers = resultado.customers;
            d.products = resultado.products;
            d.orders = resultado.orders;
            d.deviceSales = resultado.deviceSales;
            d.nextDeviceSaleNumber = Math.max(
              d.nextDeviceSaleNumber || 1,
              resultado.nextDeviceSaleNumber,
            );
            for (const aviso of plano.avisos) {
              if (!d.notifications.some((y) => y.id === aviso.id)) {
                d.notifications.unshift(aviso);
              }
            }
            for (const reparo of reparos) {
              const x = d.notifications.find((y) => y.id === reparo.id);
              if (x && x.status === 'pendente') {
                x.phone = reparo.phone;
                // Texto do aviso só o Dono edita (servidor barra a
                // atendente); telefone é reparo operacional do sync.
                if (user?.role === 'admin') x.message = reparo.message;
                delete x.autoError;
              }
            }
            for (const id of user?.role === 'admin' ? velhos : []) {
              const x = d.notifications.find((y) => y.id === id);
              if (x && x.status === 'pendente') x.status = 'descartado';
            }
          });
        }
        const st = resultado.stats;
        await shofSyncAck(cfg, {
          hashArquivo: resposta.hashArquivo,
          estado: resultado.novoEstado,
          conflitos: resultado.conflitos,
          resumo: {
            clientesNovos: st.clientesNovos,
            clientesAtualizados: st.clientesAtualizados,
            produtosNovos: st.produtosNovos,
            produtosAtualizados: st.produtosAtualizados,
            osNovas: st.osNovas,
            osAtualizadas: st.osAtualizadas,
            aparelhosNovos: st.aparelhosNovos,
            aparelhosAtualizados: st.aparelhosAtualizados,
            aparelhosConferir: st.aparelhosConferir,
            conflitos: st.conflitos,
            avisosOs: plano.avisos.length,
          },
        });
      } catch {
        // Programinha desligado/fora do ar: silêncio, tenta no próximo
        // ciclo. Se a gravação entrou mas o ack falhou, a próxima
        // mescla do mesmo pacote não duplica nada (baseline/igualdade).
      } finally {
        shofSyncRef.current = false;
      }
    }
    void sincronizarShof();
    const timer = setInterval(() => void sincronizarShof(), 60000);
    return () => { vivo = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // Importação automática UniTV (30/12/2026): o mesmo programinha
  // vigia a pasta Downloads; quando a exportação do painel cai lá, o
  // PDV importa sozinho (dono/atendente no PC do programinha, de
  // minuto em minuto, só com arquivo/hash novo). Mescla sem duplicar
  // e sem apagar quem sumiu da exportação; vencimento maior que o do
  // PDV é renovação só no painel — marca "veio do painel", sem
  // venda/caixa, e dispara a confirmação de WhatsApp uma vez por
  // vencimento (chave estável assinante+vencimento). Técnico não
  // importa. Programinha fora do ar ou sem arquivo novo: silêncio.
  const unitvSyncRef = useRef(false);
  const unitvAssinaturaRef = useRef('');
  useEffect(() => {
    if (!user || user.role === 'tecnico') return;
    let vivo = true;
    async function sincronizarUnitv() {
      const cfg = loadWhatsappConfig();
      if (!cfg.ativo || !cfg.chave || unitvSyncRef.current) return;
      unitvSyncRef.current = true;
      try {
        const status = await unitvStatus(cfg);
        if (!vivo || unitvPendente(status) === false) return;
        const resposta = await unitvPacote(cfg);
        if (!vivo || !resposta) return;
        const assinatura = unitvAssinaturaPacote(resposta);
        // Sem pendente/hash do programinha, a assinatura evita
        // reimportar o mesmo arquivo a cada minuto nesta sessão.
        if (unitvPendente(status) === null && assinatura === unitvAssinaturaRef.current) return;
        const atual = dbRef.current;
        const resultado = mergeUnitvAutoImport(atual, resposta.pacote.records, {
          nowISO: new Date().toISOString(),
          uid,
        });
        if (!deepEqual(atual.subscriptions, resultado.subscriptions)) {
          update((d) => { d.subscriptions = resultado.subscriptions; });
        }
        // Confirmação das renovações só-painel (sem usuário/senha, pelo
        // enviador oficial, segurada fora do horário comercial). Falha
        // fica registrada neste aparelho e não desfaz a importação.
        if (resultado.renovadosDoPainel.length) {
          const confirmacoes = await confirmarRenovacoesDoPainel(
            cfg,
            resultado.renovadosDoPainel,
            { oficialId: dbRef.current.settings.whatsappEnviadorId },
          );
          for (const c of confirmacoes) {
            registrarAvisoRenovacao({
              idempotencyKey: c.idempotencyKey,
              username: c.renovado.username,
              nome: c.renovado.name,
              telefone: c.renovado.phone,
              vencimento: c.renovado.vencimento,
              estado: c.estado,
              motivo: c.motivo,
              origem: 'painel',
              quando: new Date().toISOString(),
            });
          }
        }
        await unitvAck(cfg, {
          hashArquivo: resposta.hashArquivo,
          arquivo: resposta.arquivo || resposta.pacote.arquivo,
          resumo: {
            novos: resultado.novos,
            atualizados: resultado.atualizados,
            total: resultado.total,
            renovadosDoPainel: resultado.renovadosDoPainel.length,
          },
        });
        unitvAssinaturaRef.current = assinatura;
      } catch {
        // Programinha desligado/fora do ar ou ainda sem a rota UniTV:
        // silêncio, tenta no próximo ciclo. Se a mescla entrou mas o
        // ack falhou, reimportar o mesmo arquivo não duplica nada nem
        // regride vencimento (e a confirmação tem chave estável).
      } finally {
        unitvSyncRef.current = false;
      }
    }
    void sincronizarUnitv();
    const timer = setInterval(() => void sincronizarUnitv(), 60000);
    return () => { vivo = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // NFS-e semiautomática (31/12/2026): selo de pendentes e rascunho
  // automático de OS entregue+paga a partir da ativação. Emitir é
  // sempre toque humano na aba Notas fiscais.
  useEffect(() => {
    if (!user || user.role === 'tecnico') return;
    const cfg = normalizeFiscalConfig(db.settings.fiscal);
    if (!cfg.enabled) return;
    let vivo = true;
    (async () => {
      try {
        const state = await nfseList();
        if (!vivo) return;
        setNfseInvoices(state.invoices);
        const elegiveis = db.orders.filter((o) => nfseEligibleAuto(o)
          && !nfseInvoiceFor(state.invoices, o.id, cfg.environment)
          && !nfseDraftDiscarded(state.invoices, o.id, cfg.environment)
          && !nfseAutoTriedRef.current.has(o.id)).slice(0, 20);
        for (const order of elegiveis) {
          nfseAutoTriedRef.current.add(order.id);
          try {
            await nfseSaveDraft(order.id, nfseDraftFromOrder(
              order, db.customers.find((c) => c.id === order.customerId), db.products,
            ));
          } catch { /* fica elegível na aba para gerar manual */ }
        }
        if (elegiveis.length && vivo) {
          const again = await nfseList().catch(() => null);
          if (again && vivo) setNfseInvoices(again.invoices);
        }
      } catch { /* sem rede/sessão: selo volta na próxima sincronização */ }
    })();
    return () => { vivo = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, db.orders, tab]);

  // Entrada no PDV depois de login/refresh conferidos no servidor.
  // Senha fraca/óbvia (mustChangePin) não entra: vai para a tela de
  // troca obrigatória antes de qualquer uso.
  function enterApp(u: User, mustChangePin: boolean, currentPin = '') {
    resetPinBubble();
    saveSessionMarker(u, mustChangePin);
    if (mustChangePin) {
      setMustChange({ user: u, currentPin });
      setUser(null);
      return;
    }
    setMustChange(null);
    setOfflineEntry(false);
    setUser(u);
    // Tela inicial por função: atendente no PDV, técnico nas OS,
    // dono no Painel. Só na entrada; depois a navegação é livre.
    setTab(initialOrderId ? 'orders' : initialTabForRole(u.role));
    setCloudStatus('connecting');
    void startCloud();
  }

  // Refresh de sessão na abertura (auditoria 30/12/2026): quem já
  // entrou neste aparelho volta direto pelo cookie de renovação, sem
  // digitar a senha a cada abertura. Sem rede, entra offline com o
  // cache deste aparelho (só quem já logou aqui antes); quando a
  // internet voltar, renova e sincroniza sozinho. Sessão encerrada
  // no servidor (401) volta para a tela de acesso.
  useEffect(() => {
    let alive = true;
    async function restore() {
      const marker = loadSessionMarker();
      try {
        const res = await fetch('/api/refresh', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ backend: 'supabase' }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          token?: string; user?: User; mustChangePin?: boolean;
        };
        if (!alive) return;
        if (res.ok && data.token && data.user) {
          const { loginWithCustomToken } = await import('./cloud');
          await loginWithCustomToken(data.token);
          if (alive) enterApp(data.user, data.mustChangePin === true);
          return;
        }
        if (res.status === 401 || res.status === 403) {
          // Sessão encerrada/expirada de verdade: marcador sai (cache
          // de dados fica para o próximo login abrir rápido).
          try { localStorage.removeItem('kactus-pdv-session-v1'); } catch { /* ok */ }
          return;
        }
        throw new Error('refresh indisponível');
      } catch {
        // Sem rede/servidor: entrada offline com cache, só para quem
        // já logou neste aparelho e não está devendo troca de senha.
        if (!alive || !marker || marker.mustChangePin) return;
        const snap = await loadLocalSnapshot().catch(() => null);
        const temCache =
          localHasData(dbRef.current) ||
          (snap !== null && snapshotRecordCount(snap.db) > 0);
        if (!alive || !temCache) return;
        setOfflineEntry(true);
        setUser(marker.user);
        setTab(initialTabForRole(marker.user.role));
        setCloudStatus('offline');
      } finally {
        if (alive) setRestoring(false);
      }
    }
    void restore();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Internet voltou depois da entrada offline: renova a sessão e
  // sincroniza (a fila offline gravada é lida pela nuvem ao iniciar).
  useEffect(() => {
    if (!offlineEntry) return;
    let vivo = true;
    async function renovar() {
      try {
        const res = await fetch('/api/refresh', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ backend: 'supabase' }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          token?: string; user?: User; mustChangePin?: boolean;
        };
        if (!vivo || !res.ok || !data.token || !data.user) return;
        const { loginWithCustomToken } = await import('./cloud');
        await loginWithCustomToken(data.token);
        if (vivo) enterApp(data.user, data.mustChangePin === true);
      } catch { /* segue offline; próximo evento tenta de novo */ }
    }
    const onOnline = () => void renovar();
    window.addEventListener('online', onOnline);
    const timer = setInterval(() => void renovar(), 60000);
    return () => {
      vivo = false;
      window.removeEventListener('online', onOnline);
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offlineEntry]);

  // PC aguardando o iPhone aprovar pelo QR (poll de 2s, QR de 3 min).
  useEffect(() => {
    if (!approvalQr) return;
    let vivo = true;
    const timer = setInterval(async () => {
      try {
        const { pollApproval } = await import('./passkey');
        const pk = await pollApproval(approvalQr.pendingToken, approvalQr.approvalId);
        if (!vivo || !pk) return;
        clearInterval(timer);
        const { loginWithCustomToken } = await import('./cloud');
        await loginWithCustomToken(pk.token);
        if (!vivo) return;
        setApprovalQr(null); setUsername(''); setPin(''); setLoginError('');
        enterApp(pk.user as User, pk.mustChangePin === true);
      } catch (err) {
        if (!vivo) return;
        clearInterval(timer);
        setApprovalQr(null);
        resetPinBubble();
        setLoginError(err instanceof Error ? err.message : 'Este QR expirou. Digite o PIN de novo.');
      }
    }, 2000);
    return () => { vivo = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalQr]);

  async function startApprovalQr(pendingToken: string) {
    const { createApprovalQr } = await import('./passkey');
    const qr = await createApprovalQr(pendingToken);
    setApprovalQr({ pendingToken, approvalId: qr.approvalId, qrUrl: qr.qrUrl });
    setLoginError('');
  }

  // iPhone abriu o QR (?aprovar=id.segredo): Face ID aprova o PC.
  async function confirmApproval() {
    if (!approveParam || approveState === 'working') return;
    const dot = approveParam.indexOf('.');
    if (dot < 1) { setApproveError('QR inválido. Gere um novo no computador.'); return; }
    setApproveState('working'); setApproveError('');
    try {
      const { approveWithPasskey } = await import('./passkey');
      await approveWithPasskey(approveParam.slice(0, dot), approveParam.slice(dot + 1));
      setApproveState('done');
    } catch (err) {
      setApproveState('idle');
      setApproveError(err instanceof Error ? err.message : 'Não foi possível aprovar.');
    }
  }

  // Login via servidor (POST /api/login): o PIN é verificado contra o
  // hash scrypt no servidor e o cliente entra com o JWT devolvido.
  // Sem fallback local: 503 mostra o erro honesto e NÃO entra.
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function pinOk() { setPinPhase('ok'); await sleep(550); }
  function pinFail(clear: boolean) {
    setPinPhase('error');
    window.setTimeout(() => {
      if (clear) setPin('');
      setPinPhase('typing');
      pinInputRef.current?.focus();
    }, 950);
  }

  async function login(e: React.FormEvent) {
    e.preventDefault();
    if (loggingIn) return;
    setLoggingIn(true);
    setPinPhase('checking');
    setLoginError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, pin, backend: 'supabase' }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        user?: User;
        error?: string;
        mustChangePin?: boolean;
        requiresPasskey?: boolean;
        requiresPasskeyEnrollment?: boolean;
      };
      // Dono com Face ID cadastrado, aparelho novo: PIN certo não
      // abre sozinho — confirma na chave cadastrada (Face ID aqui ou
      // QR do iPhone no PC) e só então entra.
      if (res.ok && data.requiresPasskey) {
        await pinOk();
        const pendingToken = (data as { pendingToken?: string }).pendingToken || '';
        try {
          const { isInstalledShell, loginWithPasskey } = await import('./passkey');
          // Programa instalado: a janela do Windows não alcança a
          // chave do iPhone ("Algo deu errado") — vai direto pro QR.
          if (isInstalledShell() && pendingToken) {
            await startApprovalQr(pendingToken);
            return;
          }
          try {
            const pk = await loginWithPasskey();
            const { loginWithCustomToken } = await import('./cloud');
            await loginWithCustomToken(pk.token);
            setUsername(''); setPin('');
            enterApp(pk.user as User, pk.mustChangePin === true);
          } catch (err) {
            // Navegador também pode falhar (Bluetooth desligado etc.):
            // cai para o QR próprio em vez de travar o Dono fora.
            if (pendingToken) {
              await startApprovalQr(pendingToken);
              setLoginError('Confirme pelo QR com o iPhone do Dono:');
            } else throw err;
          }
        } catch (err) {
          setPinPhase('typing');
          setLoginError(err instanceof Error ? err.message : 'PIN certo, mas falta confirmar com Face ID para abrir o Dono neste aparelho.');
        }
        return;
      }
      if (data.requiresPasskeyEnrollment) {
        await pinOk(); setPin(''); setPinPhase('typing');
        setLoginError(data.error || 'Recadastre o Face ID num aparelho conhecido do Dono.');
        return;
      }
      if (!res.ok || !data.token || !data.user) {
        // 503 = banco indisponível: mensagem honesta do servidor,
        // nunca culpa a senha (cota estourou em 29/12/2026).
        pinFail(res.status !== 503 && res.status !== 429);
        setLoginError(
          res.status === 503
            ? data.error || 'Login indisponível no momento. Aguarde e tente mais tarde.'
            : res.status === 429
              ? data.error || 'Muitas tentativas. Aguarde um pouco e tente de novo.'
              : 'Usuário ou senha incorretos.',
        );
        return;
      }
      const { loginWithCustomToken } = await import('./cloud');
      try {
        await loginWithCustomToken(data.token);
      } catch (err) {
        pinFail(false);
        setLoginError(err instanceof Error ? err.message : 'Login recusado pelo servidor.');
        return;
      }
      await pinOk();
      const enteredPin = pin;
      setUsername('');
      setPin('');
      enterApp(data.user, data.mustChangePin === true, enteredPin);
    } catch {
      pinFail(false);
      setLoginError('Não foi possível falar com o servidor. Verifique a internet e tente novamente.');
    } finally {
      setLoggingIn(false);
    }
  }

  // Troca obrigatória de senha fraca/óbvia: só libera o PDV depois de
  // trocar. Ao trocar, as sessões caem no servidor (token_version) —
  // volta para o acesso e a pessoa entra com a senha nova.
  async function submitMustChange(e: React.FormEvent) {
    e.preventDefault();
    if (!mustChange || changingPin) return;
    const err = newPinError(newPin);
    if (err) { setChangeError(err); return; }
    if (newPin !== newPin2) {
      setChangeError('As duas senhas novas não conferem. Digite de novo.');
      return;
    }
    if (newPin === mustChange.currentPin) {
      setChangeError('A senha nova precisa ser diferente da atual.');
      return;
    }
    setChangingPin(true);
    setChangeError('');
    try {
      const token = await getIdToken();
      const res = await fetch('/api/change-pin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          userId: mustChange.user.id,
          currentPin: mustChange.currentPin,
          newPin,
          backend: 'supabase',
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setChangeError(data.error || 'Não foi possível trocar a senha. Tente de novo.');
        return;
      }
      setMustChange(null);
      resetPinBubble();
      setNewPin('');
      setNewPin2('');
      setLoginError('Senha trocada. Entre com a senha nova.');
      void import('./cloud').then((m) => m.signOutCloud());
      try { localStorage.removeItem('kactus-pdv-session-v1'); } catch { /* ok */ }
    } catch {
      setChangeError('Não foi possível falar com o servidor. Verifique a internet e tente novamente.');
    } finally {
      setChangingPin(false);
    }
  }

  // Sair: encerra a sessão no servidor E limpa o cache de dados do
  // PDV neste aparelho (só dados do PDV — configuração do programinha
  // e da impressora fica). Alteração ainda não sincronizada pede
  // confirmação, porque sair apaga a cópia local dela.
  function logout() {
    if (hasPendingOutbox()) {
      const ok = window.confirm(
        'Há alterações neste aparelho que ainda não sincronizaram. ' +
        'Sair agora apaga a cópia local e elas se perdem. Sair mesmo assim?',
      );
      if (!ok) return;
    }
    if (cloudRetryRef.current) clearTimeout(cloudRetryRef.current);
    cloudRef.current?.stop();
    cloudRef.current = null;
    setCloudStatus('off');
    setOfflineEntry(false);
    void import('./cloud').then((m) => m.signOutCloud());
    clearPdvLocalCache();
    void clearLocalSnapshot();
    const seed = loadDB();
    dbRef.current = seed;
    setDb(seed);
    setUser(null);
    setUsername('');
    resetPinBubble();
    setLoginError('');
    setLoggingIn(false);
    setApprovalQr(null);
  }

  if (approveParam) {
    return (
      <>
        <PopupHost />
        <div className="center-wrap">
          <div className="login-card">
            <img className="logo" src={LOGO_DATA_URI} alt="Kactu's Assistência Técnica" />
            <h1>Confirmar entrada</h1>
            {approveState === 'done' ? (
              <p className="muted">Pronto, paizão: entrada aprovada. O computador abre sozinho e fica lembrado por 30 dias. Pode fechar esta página.</p>
            ) : (
              <>
                <p className="muted">Alguém digitou o PIN do Dono no computador e pediu confirmação. Só aprove se foi você, agora.</p>
                {approveError && <p className="error">{approveError}</p>}
                <button className="btn block" onClick={() => void confirmApproval()} disabled={approveState === 'working'}>
                  {approveState === 'working' ? 'Confirmando…' : 'Confirmar com Face ID'}
                </button>
              </>
            )}
          </div>
        </div>
      </>
    );
  }


  if (mustChange) {
    return (
      <>
        <PopupHost />
        <div className="center-wrap">
          <div className="login-card">
            <img className="logo" src={LOGO_DATA_URI} alt="Kactu's Assistência Técnica" />
            <h1>Troque sua senha</h1>
            <p className="muted">
              {mustChange.user.name}, sua senha atual é fácil de adivinhar.
              Escolha uma nova para continuar — sem sequência (1234),
              sem repetida (1111) e sem senha óbvia.
            </p>
            <form onSubmit={submitMustChange}>
              {!mustChange.currentPin && (
                <div className="field">
                  <label>Senha atual</label>
                  <input type="password" value={mustChange.currentPin}
                    onChange={(e) => setMustChange({ ...mustChange, currentPin: onlyPinDigits(e.target.value) })}
                    placeholder="Digite sua senha atual" autoComplete="current-password" inputMode="numeric" pattern="[0-9]*" />
                </div>
              )}
              <div className="field">
                <label>Nova senha</label>
                <input type="password" value={newPin} onChange={(e) => setNewPin(onlyPinDigits(e.target.value))}
                  placeholder="Nova senha (mín. 6 dígitos)" autoComplete="new-password" inputMode="numeric" pattern="[0-9]*" autoFocus />
              </div>
              <div className="field">
                <label>Repita a nova senha</label>
                <input type="password" value={newPin2} onChange={(e) => setNewPin2(onlyPinDigits(e.target.value))}
                  placeholder="Repita a nova senha" autoComplete="new-password" inputMode="numeric" pattern="[0-9]*" />
              </div>
              {changeError && <p className="error">{changeError}</p>}
              <button className="btn block" type="submit" disabled={changingPin}>
                {changingPin ? 'Trocando…' : 'Trocar senha'}
              </button>
            </form>
          </div>
        </div>
      </>
    );
  }

  if (!user) {
    return (
      <>
        <PopupHost />
        <div className="center-wrap">
          <div className="login-card">
          <img className="logo" src={LOGO_DATA_URI} alt="Kactu's Assistência Técnica" />
          <h1>{db.settings.shopName}</h1>
          <form onSubmit={login}>
            <div className="field">
              <label>Usuário</label>
              <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="Digite seu usuário" autoFocus autoComplete="username" />
            </div>
            <div className="field">
              <label>Senha</label>
              {/* PIN liquid glass só no celular (02/01/2027, opção 1
                  aprovada): caixinhas de vidro por cima do campo real,
                  que continua recebendo o teclado do aparelho. No PC
                  as caixinhas somem e o campo fica como sempre foi. */}
              <div className={`pin-liquid${pin.length >= 6 ? ' complete' : ''}${pinPhase !== 'typing' ? ` bubble ${pinPhase}` : ''}`}>
                <div className="pin-boxes" aria-hidden="true">
                  {Array.from({ length: Math.max(6, pin.length) }, (_, i) => (
                    <span
                      key={i}
                      className={
                        'pin-box' +
                        (i < pin.length ? ' full' : '') +
                        (i < pin.length - 1 ? ' bridge' : '') +
                        (pinFocused && i === pin.length && pin.length < 6 ? ' active' : '')
                      }
                    >
                      {i < pin.length && <span className="pin-dot" />}
                    </span>
                  ))}
                </div>
                <div className="pin-bubble-status" aria-hidden="true">
                  {pinPhase === 'checking' && <span className="pin-spinner" />}
                  {pinPhase === 'ok' && <span className="pin-check" />}
                  {pinPhase === 'error' && <span className="pin-cross" />}
                </div>
                <input
                  ref={pinInputRef}
                  readOnly={pinPhase !== 'typing'}
                  type="password"
                  value={pin}
                  onChange={(e) => setPin(onlyPinDigits(e.target.value))}
                  onFocus={() => setPinFocused(true)}
                  onBlur={() => setPinFocused(false)}
                  placeholder="Digite sua senha"
                  autoComplete="current-password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  aria-label="Senha"
                />
              </div>
            </div>
            {loginError && <p className="error">{loginError}</p>}
            <button className="btn block" type="submit" disabled={loggingIn || restoring}>{restoring ? 'Verificando sessão…' : loggingIn ? 'Entrando…' : 'Entrar'}</button>
          </form>
          {approvalQr && (
            <div style={{ textAlign: 'center', marginTop: 16 }}>
              <p className="muted">PIN certo. Aponte a câmera do iPhone do Dono para este QR e confirme com Face ID. Vale por 3 minutos; depois este aparelho fica lembrado por 30 dias.</p>
              <div dangerouslySetInnerHTML={{ __html: qrSvg(approvalQr.qrUrl, 52) }} />
              <p className="muted">Aguardando confirmação no iPhone…</p>
              <p><a href={approvalQr.qrUrl} target="_blank" rel="noreferrer">Estou no iPhone do Dono: confirmar aqui</a></p>
              <button className="link-btn" onClick={() => { setApprovalQr(null); resetPinBubble(); setLoginError(''); }}>Cancelar</button>
            </div>
          )}
        </div>
        </div>
      </>
    );
  }

  const visibleTabs = visibleTabsForRole(user.role);
  // Técnico só OS/Compatibilidade/Configurações básicas: se a aba atual
  // não é dele (ex.: sessão restaurada), volta para as OS.
  if (!tabAllowedForRole(tab, user.role)) setTab('orders');
  // Barrinha inferior do celular: 4 abas principais + “Mais” com o
  // restante (nenhuma função escondida). No PC ela nem aparece.
  const { main: mainBottomTabs, more: moreTabs } = bottomTabsForRole(user.role);
  const subsBadge = db.subscriptions.filter((x) => {
    const end = new Date(x.expiresAt + 'T12:00:00').getTime();
    const now = new Date(); now.setHours(12, 0, 0, 0);
    return Math.round((end - now.getTime()) / 86400000) <= 3;
  }).length;
  const nfseBadge = normalizeFiscalConfig(db.settings.fiscal).enabled
    ? nfsePendingCount(db.orders, nfseInvoices, normalizeFiscalConfig(db.settings.fiscal).environment)
    : 0;
  // Contadores: OS prontas, estoque baixo e os que já existiam.
  // Selo de avisos pendentes só da atendente (02/01/2027): ela vê a
  // lista na aba Avisos; o Dono continua sem lista/selinho.
  const badgeFor = (id: Tab) =>
    id === 'orders'
      ? db.orders.filter((o) => o.status === 'Pronto').length
      : id === 'nfse'
      ? nfseBadge
      : id === 'subscriptions'
      ? subsBadge
      : id === 'stock'
        ? db.products.filter((p) => p.stock <= p.minStock && canSeeProduct(p, user.role)).length
        : id === 'notices' && attendantNoticesRole(user.role)
          ? db.notifications.filter((n) => n.status === 'pendente').length
          : 0;

  return (
    <div className="shell">
      <PopupHost />
      {user.role === 'caixa' && <StatusToasts db={db} user={user} onOpenOrders={() => setTab('orders')} />}
      {/* Menu lateral compacto do PC (opção 2 aprovada em
          02/01/2027): barrinha estreita, ícone com nome pequeno
          embaixo, aba aberta em destaque e nome completo ao passar
          o mouse. No celular quem navega é a barrinha inferior. */}
      <aside className="sidebar">
        <div className="brand">
          <img src={LOGO_DATA_URI} alt="Kactu's Assistência Técnica" title={db.settings.shopName} />
          <div className="who">
            <strong>{user.name}</strong> • {roleLabel(user.role)}<br />
            <span className="muted" style={{ color: '#bfdbfe' }}>{db.settings.shopName}</span>
          </div>
        </div>
        <nav aria-label="Navegação principal">
          {visibleTabs.map((t, i) => (
            <Fragment key={t.id}>
              {i > 0 && visibleTabs[i - 1].group !== t.group && (
                <span className="menu-sep" aria-hidden="true" />
              )}
            <button
              className={tab === t.id ? 'active' : ''}
              title={tabLabelForRole(t.id, t.label, user.role)}
              aria-current={tab === t.id ? 'page' : undefined}
              onClick={() => setTab(t.id)}
            >
              <MenuIcon id={t.id} />
              <span>{shortTabLabelForRole(t.id, t.short, user.role)}</span>
              {badgeFor(t.id) > 0 && (
                <span className={`badge${t.id === 'stock' ? ' badge-red' : ''}`}>{badgeFor(t.id)}</span>
              )}
            </button>
            </Fragment>
          ))}
        </nav>
        <div className="foot">
          <div className="who-foot" title={`${user.name} • ${roleLabel(user.role)}`}>
            <span className="avatar" aria-hidden="true">{user.name.trim().charAt(0).toUpperCase()}</span>
            <span className="who-name">{user.name}</span>
            <span className="who-role">{roleLabel(user.role)}</span>
          </div>
          {cloudStatus !== 'off' && (
            <p className="cloud-line" title={cloudDetail || undefined}>
              <span className={`cloud-dot cloud-${cloudStatus}`} aria-hidden="true" />
              {cloudStatus === 'online' ? 'Sincronizado' : cloudStatus === 'offline' ? 'Sem internet' : cloudStatus === 'connecting' ? 'Conectando…' : cloudStatus === 'syncing' ? 'Enviando…' : 'Erro de sincronização'}
            </p>
          )}
          <button className="logout-btn" onClick={logout} title="Sair">
            <MenuIcon id="logout" size={20} />
            <span>Sair</span>
          </button>
        </div>
      </aside>
      <main className="main">
        {(cloudStatus === 'error' || cloudStatus === 'off') && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <strong>Sincronização com problema neste aparelho.</strong> As mudanças ficam salvas aqui e a conexão tenta de novo sozinha — se não voltar em alguns minutos, feche e abra o sistema de novo.
            {cloudDetail && <div className="small" style={{ marginTop: 4 }}>Detalhe: {cloudDetail}</div>}
          </div>
        )}
        {cloudStatus === 'offline' && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <strong>Sem internet neste aparelho.</strong> Você entrou com os dados guardados aqui; salvando local e, quando a conexão voltar, sincroniza sozinho com os outros aparelhos.
          </div>
        )}
        <Suspense fallback={<SkeletonAba tab={tab} />}>
        {tab === 'dashboard' && <Dashboard db={db} update={update} user={user} onOpenOrder={(o) => { setInitialOrderId(o.id); setTab('orders'); }} />}
        {tab === 'orders' && <Orders db={db} update={update} user={user} prefillCustomerId={newOrderCustomerId} onPrefillConsumed={() => setNewOrderCustomerId(null)} initialOrderId={initialOrderId} onInitialOrderConsumed={() => { setInitialOrderId(null); try { const u = new URL(window.location.href); u.searchParams.delete('os'); window.history.replaceState(null, '', u); } catch { /* ok */ } }} />}
        {tab === 'pos' && <Pos db={db} update={update} user={user} />}
        {tab === 'cash' && <CashRegister db={db} update={update} user={user} />}
        {tab === 'stock' && <Stock db={db} update={update} user={user} />}
        {tab === 'customers' && <Customers db={db} update={update} onNewOrder={(id) => { setNewOrderCustomerId(id); setTab('orders'); }} />}
        {tab === 'compat' && <Compatibility db={db} update={update} user={user} />}
        {tab === 'subscriptions' && <Subscriptions db={db} update={update} user={user} />}
        {tab === 'devices' && <DeviceSales db={db} update={update} user={user} />}
        {tab === 'receivables' && <Receivables db={db} update={update} user={user} />}
        {tab === 'nfse' && <NfseTab db={db} user={user} onInvoicesChanged={setNfseInvoices} />}
        {tab === 'notices' && (attendantNoticesRole(user.role) ? <AttendantNotices db={db} user={user} /> : settingsOnlyRole(user.role) ? <TechnicianSettings user={user} /> : <Notifications db={db} update={update} user={user} onOwnerSessionsRevoked={logout} />)}
        </Suspense>
      </main>
      {/* Barrinha inferior flutuante do celular (amostra aprovada em
          02/01/2027): ícone com nome pequeno embaixo, aba aberta em
          destaque e “Mais” expandindo a própria cápsula para cima
          com o restante das abas do login. */}
      <div
        className={`more-backdrop${showMoreTabs ? ' open' : ''}`}
        onClick={() => setShowMoreTabs(false)}
        aria-hidden="true"
      />
      <nav
        className={`bottom-nav${showMoreTabs ? ' expanded' : ''}`}
        aria-label="Navegação principal"
      >
        <div className="more-panel" aria-hidden={!showMoreTabs}>
          <div className="more-panel-inner">
            {moreTabs.map((t, i) => (
              <Fragment key={t.id}>
                {i > 0 && moreTabs[i - 1].group !== t.group && (
                  <span className="menu-sep-more" aria-hidden="true" />
                )}
              <button
                tabIndex={showMoreTabs ? 0 : -1}
                style={{ '--i': i } as React.CSSProperties}
                className={tab === t.id ? 'active' : ''}
                onClick={() => { setTab(t.id); setShowMoreTabs(false); }}
              >
                <span className="more-item-label"><MenuIcon id={t.id} size={20} />{tabLabelForRole(t.id, t.label, user.role)}</span>
                {badgeFor(t.id) > 0 && <span className={`badge${t.id === 'stock' ? ' badge-red' : ''}`}>{badgeFor(t.id)}</span>}
              </button>
              </Fragment>
            ))}
            <p
              className="more-cloud small"
              style={{ '--i': moreTabs.length } as React.CSSProperties}
            >
              Nuvem: {cloudStatus === 'online' ? 'sincronizado' : cloudStatus === 'offline' ? 'sem internet — salvando local' : cloudStatus === 'connecting' ? 'conectando…' : cloudStatus === 'syncing' ? `enviando para a nuvem… ${cloudDetail}` : cloudStatus === 'error' ? 'erro de sincronização' : 'desligada'}
            </p>
            <button
              tabIndex={showMoreTabs ? 0 : -1}
              style={{ '--i': moreTabs.length + 1 } as React.CSSProperties}
              onClick={logout}
            >
              <span className="more-item-label"><MenuIcon id="logout" size={20} />Sair</span>
            </button>
          </div>
        </div>
        <div className="bottom-row" style={{ '--nav-count': mainBottomTabs.length + 1 } as React.CSSProperties}>
          <span
            className="nav-lens"
            aria-hidden="true"
            style={{
              transform: `translateX(calc(${
                showMoreTabs || moreTabs.some((t) => t.id === tab)
                  ? mainBottomTabs.length
                  : Math.max(0, mainBottomTabs.findIndex((t) => t.id === tab))
              } * (100% + 4px)))`,
            }}
          />
          {mainBottomTabs.map((t) => (
            <button
              key={t.id}
              className={tab === t.id && !showMoreTabs ? 'active' : ''}
              onClick={() => { setTab(t.id); setShowMoreTabs(false); }}
            >
              <MenuIcon id={t.id} size={22} />
              <span>{shortTabLabelForRole(t.id, t.short, user.role)}</span>
              {badgeFor(t.id) > 0 && <span className={`badge${t.id === 'stock' ? ' badge-red' : ''}`}>{badgeFor(t.id)}</span>}
            </button>
          ))}
          <button
            className={moreTabs.some((t) => t.id === tab) || showMoreTabs ? 'active more-btn' : 'more-btn'}
            aria-expanded={showMoreTabs}
            aria-label={showMoreTabs ? 'Fechar mais funções' : 'Mais funções'}
            onClick={() => setShowMoreTabs((v) => !v)}
          >
            <span className="more-icon"><MenuIcon id="more" size={22} /></span>
            <span>Mais</span>
            {moreTabs.reduce((sum, t) => sum + badgeFor(t.id), 0) > 0 && (
              <span className="badge">{moreTabs.reduce((sum, t) => sum + badgeFor(t.id), 0)}</span>
            )}
          </button>
        </div>
      </nav>
    </div>
  );
}
