import { useEffect, useRef, useState } from 'react';
import type { DB, User } from './types';
import { loadDB, roleLabel, saveDB } from './store';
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
  const [selectedUserId, setSelectedUserId] = useState('');
  const [pin, setPin] = useState('');
  const [loginError, setLoginError] = useState('');
  // Cliente pré-selecionado para a próxima OS (botão "Nova OS" em Clientes)
  const [newOrderCustomerId, setNewOrderCustomerId] = useState<string | null>(null);
  const anyDefaultPin = db.users.some((u) => u.pin === '1234');

  useEffect(() => {
    if (db.users.length > 0 && !selectedUserId) setSelectedUserId(db.users[0].id);
  }, [db.users, selectedUserId]);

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
    const u = db.users.find((x) => x.id === selectedUserId);
    if (!u) return;
    if (u.pin === pin.trim()) {
      setUser(u);
      setTab(u.role === 'admin' ? 'dashboard' : 'orders');
      setLoginError('');
      setPin('');
    } else {
      setLoginError('PIN incorreto. Tente novamente.');
    }
  }

  function logout() {
    setUser(null);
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
      <div className="center-wrap">
        <div className="login-card">
          <img className="logo" src={LOGO_DATA_URI} alt="Kactu's Assistência Técnica" />
          <h1>{db.settings.shopName}</h1>
          <p className="sub">{db.settings.address} • WhatsApp {db.settings.phone}</p>
          <form onSubmit={login}>
            <div className="field">
              <label>Quem está acessando?</label>
              <select value={selectedUserId} onChange={(e) => setSelectedUserId(e.target.value)}>
                {db.users.map((u) => (
                  <option key={u.id} value={u.id}>{u.name} — {roleLabel(u.role)}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label>PIN</label>
              <input type="password" inputMode="numeric" value={pin} onChange={(e) => setPin(e.target.value)} placeholder="Digite o PIN" autoFocus />
            </div>
            {loginError && <p className="error">{loginError}</p>}
            <button className="btn block" type="submit">Entrar</button>
          </form>
          {anyDefaultPin && (
            <p className="muted small" style={{ marginTop: 14 }}>PIN inicial de alguns perfis ainda é <strong>1234</strong> — troque em Avisos → Equipe.</p>
          )}
          <div className="notice">
            {cloudStatus === 'online' && (
              <><strong>Nuvem ativa:</strong> os dados sincronizam entre os computadores da loja em tempo real.</>
            )}
            {cloudStatus === 'offline' && (
              <><strong>Sem internet:</strong> os dados estão sendo salvos só neste aparelho e sincronizam quando a internet voltar.</>
            )}
            {cloudStatus === 'connecting' && (
              <><strong>Conectando à nuvem…</strong></>
            )}
            {cloudStatus === 'error' && (
              <><strong>Nuvem com erro:</strong> os dados estão sendo salvos só neste aparelho. Confira as regras e a autenticação anônima no console do Firebase.</>
            )}
            {cloudStatus === 'off' && (
              <><strong>Versão Vercel:</strong> os dados ficam salvos neste navegador/aparelho (localStorage) e não sincronizam entre o caixa e o técnico em aparelhos diferentes. A sincronização multi-aparelho vem numa fase 2, com backend.</>
            )}
          </div>
          <button className="link-btn" onClick={() => setShowLookup(true)}>Consultar o status do meu aparelho</button>
        </div>
      </div>
    );
  }

  const visibleTabs = TABS.filter((t) => t.roles.includes(user.role));

  return (
    <div className="shell">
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
              {t.id === 'stock' && db.products.filter((p) => p.stock <= p.minStock).length > 0 && (
                <span className="badge" style={{ background: '#b91c1c' }}>{db.products.filter((p) => p.stock <= p.minStock).length}</span>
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
        {tab === 'stock' && <Stock db={db} update={update} />}
        {tab === 'customers' && <Customers db={db} update={update} onNewOrder={(id) => { setNewOrderCustomerId(id); setTab('orders'); }} />}
        {tab === 'notices' && <Notifications db={db} update={update} user={user} />}
      </main>
    </div>
  );
}
