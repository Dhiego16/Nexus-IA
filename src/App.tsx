import { useEffect, useRef, useState } from 'react';
import type { DB, User } from './types';
import { loadDB, roleLabel, saveDB, canSeeProduct } from './store';
import { applyRemoteDB, deepEqual } from './cloudSync';
import { initCloud, loginWithCustomToken, signOutCloud, type CloudHandle, type CloudStatus } from './cloud';
import { LOGO_DATA_URI } from './logo';
import Orders from './components/Orders';
import Pos from './components/Pos';
import Stock from './components/Stock';
import Customers from './components/Customers';
import Dashboard from './components/Dashboard';
import CashRegister from './components/CashRegister';
import Notifications from './components/Notifications';
import StatusLookup from './components/StatusLookup';
import { PopupHost } from './components/Popup';
import { StatusToasts } from './components/StatusToasts';
import { initialTabForRole, type AppTab } from './initialTab';
import {
  deveEnviarAutomatico, gatewayEnviar, gatewayEstadoEnvio, gatewayStatus,
  loadWhatsappConfig,
} from './whatsappLocal';

type Tab = AppTab;

const TABS: { id: Tab; label: string; roles: string[] }[] = [
  { id: 'dashboard', label: 'Painel do dono', roles: ['admin'] },
  { id: 'orders', label: 'Ordens de serviço', roles: ['admin', 'caixa', 'tecnico'] },
  { id: 'pos', label: 'PDV — Caixa', roles: ['admin', 'caixa'] },
  { id: 'cash', label: 'Caixa do dia', roles: ['admin', 'caixa'] },
  { id: 'stock', label: 'Estoque', roles: ['admin', 'caixa', 'tecnico'] },
  { id: 'customers', label: 'Clientes', roles: ['admin', 'caixa'] },
  { id: 'notices', label: 'Avisos e configurações', roles: ['admin', 'caixa', 'tecnico'] },
];

export default function App() {
  const [db, setDb] = useState<DB>(() => loadDB());
  const dbRef = useRef(db);
  const cloudRef = useRef<CloudHandle | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CloudStatus>('off');
  const [user, setUser] = useState<User | null>(null);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [showLookup, setShowLookup] = useState(false);
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  // Cliente pré-selecionado para a próxima OS (botão "Nova OS" em Clientes)
  const [newOrderCustomerId, setNewOrderCustomerId] = useState<string | null>(null);

  // Nuvem (Firestore): só inicia DEPOIS do login, com o usuário já
  // autenticado via custom token (POST /api/login). Antes do login, a
  // tela de acesso não carrega nenhum dado da nuvem — a consulta pública
  // (StatusLookup) vai direto ao servidor, sem Firestore no cliente.
  // Depois, cada mudança local é empurrada e cada mudança remota chega
  // pelo listener em tempo real.
  const cloudRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  async function startCloud(attempt = 0) {
    cloudRef.current?.stop();
    cloudRef.current = null;
    const handle = await initCloud({
      local: dbRef.current,
      onRemote: (remote) => {
        const prev = dbRef.current;
        const merged = applyRemoteDB(prev, remote);
        if (!deepEqual(prev, merged)) {
          dbRef.current = merged;
          setDb(merged);
          saveDB(merged);
        }
      },
      onStatus: (s) => setCloudStatus(s),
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
    const prev = dbRef.current;
    const next = structuredClone(prev);
    fn(next);
    dbRef.current = next;
    setDb(next);
    saveDB(next);
    cloudRef.current?.pushDiff(prev, next);
  }

  // WhatsApp automático pelo PC da loja: se este aparelho tem o gateway
  // local configurado e ligado (Avisos → WhatsApp automático), os avisos
  // pendentes com telefone são enviados sozinhos. O gateway reconhece o
  // id do aviso, então repetir a tentativa nunca duplica a mensagem.
  // Sem gateway no ar, o aviso segue pendente e o botão manual é a reserva.
  const enviandoRef = useRef(false);
  useEffect(() => {
    if (!user) return;
    let vivo = true;
    async function tentarEnviar() {
      const cfg = loadWhatsappConfig();
      if (!cfg.ativo || !cfg.chave || enviandoRef.current) return;
      const pendentes = dbRef.current.notifications.filter(deveEnviarAutomatico);
      if (pendentes.length === 0) return;
      enviandoRef.current = true;
      try {
        const st = await gatewayStatus(cfg);
        if (!st.conectado || !st.pareado) return;
        for (const aviso of pendentes) {
          if (!vivo) break;
          try {
            let estado = await gatewayEnviar(cfg, aviso);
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

  // Login via servidor (POST /api/login): o PIN é verificado contra o
  // hash scrypt no servidor e o cliente entra com o custom token
  // devolvido. Sem fallback local: se o servidor responder 503 (sem a
  // chave da conta de serviço), mostra o erro e NÃO entra (fail closed).
  async function login(e: React.FormEvent) {
    e.preventDefault();
    if (loggingIn) return;
    setLoggingIn(true);
    setLoginError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, pin }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        token?: string;
        user?: User;
        error?: string;
      };
      if (!res.ok || !data.token || !data.user) {
        setLoginError(
          res.status === 503
            ? 'Login indisponível no momento: o servidor ainda não foi configurado (falta a chave da conta de serviço do Firebase). Avise o dono da loja.'
            : 'Usuário ou senha incorretos.',
        );
        return;
      }
      await loginWithCustomToken(data.token);
      setUser(data.user);
      // Tela inicial por função: atendente no PDV, técnico nas OS,
      // dono no Painel. Só na entrada; depois a navegação é livre.
      setTab(initialTabForRole(data.user.role));
      setUsername('');
      setPin('');
      setCloudStatus('connecting');
      void startCloud();
    } catch {
      setLoginError('Não foi possível falar com o servidor. Verifique a internet e tente novamente.');
    } finally {
      setLoggingIn(false);
    }
  }

  function logout() {
    if (cloudRetryRef.current) clearTimeout(cloudRetryRef.current);
    cloudRef.current?.stop();
    cloudRef.current = null;
    setCloudStatus('off');
    void signOutCloud();
    setUser(null);
    setUsername('');
    setPin('');
    setShowLookup(false);
  }

  if (showLookup) {
    return (
      <>
        <StatusLookup />
        <button
          onClick={() => setShowLookup(false)}
          style={{ position: 'fixed', bottom: 16, left: 16, zIndex: 10 }}
          className="btn secondary"
        >
          ← Voltar ao acesso da loja
        </button>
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
              <input type="password" value={pin} onChange={(e) => setPin(e.target.value)} placeholder="Digite sua senha" autoComplete="current-password" />
            </div>
            {loginError && <p className="error">{loginError}</p>}
            <button className="btn block" type="submit" disabled={loggingIn}>{loggingIn ? 'Entrando…' : 'Entrar'}</button>
          </form>
          <button className="link-btn" onClick={() => setShowLookup(true)}>Consultar o status do meu aparelho</button>
        </div>
        </div>
      </>
    );
  }

  const visibleTabs = TABS.filter((t) => t.roles.includes(user.role));

  return (
    <div className="shell">
      <PopupHost />
      <StatusToasts db={db} user={user} onOpenNotices={() => setTab('notices')} />
      <aside className="sidebar">
        <div className="brand">
          <img src={LOGO_DATA_URI} alt="Kactu's Assistência Técnica" />
          <div className="who">
            <strong>{user.name}</strong> • {roleLabel(user.role)}<br />
            <span className="muted" style={{ color: '#bfdbfe' }}>{db.settings.shopName}</span>
          </div>
        </div>
        <nav>
          {visibleTabs.map((t) => (
            <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>
              {t.label}
              {t.id === 'notices' && db.notifications.filter((n) => n.status === 'pendente').length > 0 && (
                <span className="badge">{db.notifications.filter((n) => n.status === 'pendente').length}</span>
              )}
              {t.id === 'stock' && db.products.filter((p) => p.stock <= p.minStock && canSeeProduct(p, user.role)).length > 0 && (
                <span className="badge" style={{ background: '#b91c1c' }}>{db.products.filter((p) => p.stock <= p.minStock && canSeeProduct(p, user.role)).length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="foot">
          <button className="btn secondary block" onClick={logout}>Sair</button>
          <p className="small" style={{ color: '#bfdbfe', margin: '10px 0 0' }}>{db.settings.address}<br />WhatsApp {db.settings.phone}</p>
          {cloudStatus !== 'off' && (
            <p className="small" style={{ color: '#bfdbfe', margin: '6px 0 0' }}>
              Nuvem: {cloudStatus === 'online' ? 'sincronizado' : cloudStatus === 'offline' ? 'sem internet — salvando local' : cloudStatus === 'connecting' ? 'conectando…' : 'erro de sincronização'}
            </p>
          )}
        </div>
      </aside>
      <main className="main">
        {(cloudStatus === 'error' || cloudStatus === 'off') && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <strong>Sincronização com problema neste aparelho.</strong> As mudanças ficam salvas aqui e a conexão tenta de novo sozinha — se não voltar em alguns minutos, feche e abra o sistema de novo.
          </div>
        )}
        {cloudStatus === 'offline' && (
          <div className="notice" style={{ marginBottom: 12 }}>
            <strong>Sem internet neste aparelho.</strong> Salvando local; quando a conexão voltar, sincroniza sozinho com os outros aparelhos.
          </div>
        )}
        {tab === 'dashboard' && <Dashboard db={db} update={update} />}
        {tab === 'orders' && <Orders db={db} update={update} user={user} prefillCustomerId={newOrderCustomerId} onPrefillConsumed={() => setNewOrderCustomerId(null)} />}
        {tab === 'pos' && <Pos db={db} update={update} user={user} />}
        {tab === 'cash' && <CashRegister db={db} update={update} user={user} />}
        {tab === 'stock' && <Stock db={db} update={update} user={user} />}
        {tab === 'customers' && <Customers db={db} update={update} onNewOrder={(id) => { setNewOrderCustomerId(id); setTab('orders'); }} />}
        {tab === 'notices' && <Notifications db={db} update={update} user={user} />}
      </main>
    </div>
  );
}
