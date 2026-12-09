import { useEffect, useRef, useState } from 'react';
import type { DB, User } from './types';
import { loadDB, findUserForLogin, roleLabel, saveDB, canSeeProduct } from './store';
import { applyRemoteDB, deepEqual } from './cloudSync';
import { initCloud, type CloudHandle, type CloudStatus } from './cloud';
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

type Tab = 'dashboard' | 'orders' | 'pos' | 'stock' | 'customers' | 'cash' | 'notices';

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
  // Cliente pré-selecionado para a próxima OS (botão "Nova OS" em Clientes)
  const [newOrderCustomerId, setNewOrderCustomerId] = useState<string | null>(null);

  // Nuvem (Firestore): na primeira abertura, migra o local para a nuvem
  // se ela estiver vazia, ou baixa os dados da nuvem se ela já tiver.
  // Depois, cada mudança local é empurrada e cada mudança remota chega
  // pelo listener em tempo real.
  useEffect(() => {
    let handle: CloudHandle | null = null;
    let cancelled = false;
    initCloud({
      local: dbRef.current,
      onRemote: (remote) => {
        if (cancelled) return;
        const prev = dbRef.current;
        const merged = applyRemoteDB(prev, remote);
        if (!deepEqual(prev, merged)) {
          dbRef.current = merged;
          setDb(merged);
          saveDB(merged);
        }
      },
      onStatus: (s) => {
        if (!cancelled) setCloudStatus(s);
      },
    }).then((h) => {
      if (cancelled) h?.stop();
      else {
        handle = h;
        cloudRef.current = h;
      }
    });
    return () => {
      cancelled = true;
      handle?.stop();
      cloudRef.current = null;
    };
  }, []);

  function update(fn: (d: DB) => void) {
    const prev = dbRef.current;
    const next = structuredClone(prev);
    fn(next);
    dbRef.current = next;
    setDb(next);
    saveDB(next);
    cloudRef.current?.pushDiff(prev, next);
  }

  function login(e: React.FormEvent) {
    e.preventDefault();
    const u = findUserForLogin(db.users, username, pin);
    if (u) {
      setUser(u);
      setTab(u.role === 'admin' ? 'dashboard' : 'orders');
      setLoginError('');
      setUsername('');
      setPin('');
    } else {
      setLoginError('Usuário ou senha incorretos.');
    }
  }

  function logout() {
    setUser(null);
    setUsername('');
    setPin('');
    setShowLookup(false);
  }

  if (showLookup) {
    return (
      <>
        <StatusLookup db={db} />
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
            <button className="btn block" type="submit">Entrar</button>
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
