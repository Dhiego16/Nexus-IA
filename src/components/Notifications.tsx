import { useState } from 'react';
import type { DB, OrderStatus, User } from '../types';
import { ORDER_STATUSES } from '../types';
import { fmtDateTime, normalizeDB, roleLabel, todayISO, uid, whatsappLink } from '../store';
import { clearedDB } from '../cloudSync';
import { getIdToken } from '../cloud';
import { alertPopup, confirmPopup } from '../popupQueue';
import {
  gatewayEnviar, gatewayEstadoEnvio, gatewayStatus,
  loadWhatsappConfig, saveWhatsappConfig, type WhatsappLocalConfig,
} from '../whatsappLocal';

/** Chama POST /api/change-pin com o idToken do usuário logado. */
async function callChangePin(body: Record<string, unknown>): Promise<string | null> {
  const idToken = await getIdToken();
  if (!idToken) return 'Sessão expirada. Saia e entre novamente.';
  try {
    const res = await fetch('/api/change-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    return res.ok ? null : data.error || 'O servidor recusou a operação.';
  } catch {
    return 'Não foi possível falar com o servidor.';
  }
}

export default function Notifications({
  db,
  update,
  user,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
  user: User;
}) {
  const [tab, setTab] = useState<'avisos' | 'modelos' | 'loja' | 'equipe'>('avisos');
  const [editingId, setEditingId] = useState('');
  const [editingText, setEditingText] = useState('');
  const [shopName, setShopName] = useState(db.settings.shopName);
  const [address, setAddress] = useState(db.settings.address);
  const [phone, setPhone] = useState(db.settings.phone);
  const [cnpj, setCnpj] = useState(db.settings.cnpj || '');
  const [warranty, setWarranty] = useState(db.settings.warrantyMonths);
  const [commission, setCommission] = useState(db.settings.commissionPercent ?? 20);
  const [templates, setTemplates] = useState<Record<string, string>>(db.settings.templates);
  const [newUserName, setNewUserName] = useState('');
  const [newUserRole, setNewUserRole] = useState<'admin' | 'caixa' | 'tecnico'>('caixa');
  const [newUserPin, setNewUserPin] = useState('');
  // Senha digitada para trocar a senha de cada usuário (aba Equipe, admin).
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const [resetting, setResetting] = useState(false);

  const pending = db.notifications.filter((n) => n.status === 'pendente');
  // WhatsApp automático pelo PC da loja: configuração só deste aparelho.
  const [waCfg, setWaCfg] = useState<WhatsappLocalConfig>(() => loadWhatsappConfig());
  const [waStatus, setWaStatus] = useState('');
  const [waTesteNumero, setWaTesteNumero] = useState('');

  function salvarWaCfg(cfg: WhatsappLocalConfig) {
    setWaCfg(cfg);
    saveWhatsappConfig(cfg);
  }

  async function testarWaConexao() {
    setWaStatus('Testando…');
    try {
      const st = await gatewayStatus(waCfg);
      setWaStatus(st.pareado
        ? (st.conectado ? `Conectado${st.numero ? ' no número ' + st.numero : ''}. Pronto para enviar.` : 'Pareado, mas reconectando. Aguarde um pouco.')
        : 'Programa no ar, mas ainda sem pareamento. Abra http://127.0.0.1:3333 no PC da loja e escaneie o QR com o WhatsApp da loja.');
    } catch {
      setWaStatus('Não achei o programa neste PC. Confira se ele está aberto (janela preta) e se a chave está certa.');
    }
  }

  async function enviarWaTeste() {
    if (!waTesteNumero.trim()) { void alertPopup('Digite o seu número para receber o teste.'); return; }
    setWaStatus('Enviando teste…');
    try {
      const id = 'teste-' + Date.now();
      let estado = await gatewayEnviar(waCfg, {
        id, phone: waTesteNumero,
        message: 'Teste do WhatsApp automático da Kactu\'s: se chegou, está funcionando.',
      });
      for (let i = 0; estado === 'fila' && i < 20; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        estado = (await gatewayEstadoEnvio(waCfg, id)) || 'fila';
      }
      setWaStatus(estado === 'enviado' ? 'Teste enviado. Confira no seu WhatsApp.' : 'Teste ficou na fila do PC. Confira o programa e o pareamento.');
    } catch {
      setWaStatus('Não consegui falar com o programa neste PC. Confira se ele está aberto e a chave está certa.');
    }
  }
  const isAdmin = user.role === 'admin';

  function saveSettings() {
    // As regras do Firestore só deixam o admin escrever em meta/settings:
    // sem esta trava, caixa/técnico clicariam em Salvar e a escrita seria
    // negada (e o diff ficaria retentando na fila). Modelos de mensagem
    // fazem parte das configurações, então valem a mesma regra.
    if (!isAdmin) {
      void alertPopup('Somente o dono (admin) pode alterar as configurações da loja.');
      return;
    }
    update((d) => {
      d.settings.shopName = shopName;
      d.settings.address = address;
      d.settings.phone = phone;
      d.settings.cnpj = cnpj;
      d.settings.warrantyMonths = warranty;
      d.settings.commissionPercent = commission;
      d.settings.templates = templates;
    });
    alertPopup('Dados da loja e modelos salvos.');
  }

  function exportBackup() {
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kactus-pdv-backup-${todayISO()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function importBackup(file: File) {
    if (!isAdmin) {
      void alertPopup('Somente o dono (admin) pode importar backup.');
      return;
    }
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        if (!parsed || !parsed.users || !parsed.settings) throw new Error('formato inválido');
        // Backup de antes da limpeza total não volta: importar ressuscitaria
        // os registros apagados e a numeração antiga.
        const backupEpoch = typeof parsed.dataEpoch === 'number' ? parsed.dataEpoch : 0;
        if (backupEpoch !== (db.dataEpoch ?? 0)) {
          await alertPopup('Este backup é de outra geração dos dados da loja (de antes ou depois de uma limpeza) e não pode ser importado, para não trazer de volta registros apagados nem travar este aparelho.');
          return;
        }
        if (!(await confirmPopup('Importar o backup vai SUBSTITUIR todos os dados atuais deste aparelho (OS, vendas, estoque, clientes). Continuar?', 'Importar backup'))) return;
        const normalized = normalizeDB(parsed);
        update((d) => {
          Object.assign(d, normalized);
        });
        await alertPopup('Backup importado. A página vai recarregar.');
        window.location.reload();
      } catch {
        await alertPopup('Arquivo de backup inválido.');
      }
    };
    reader.readAsText(file);
  }

  // Criar usuário: o doc vai SEM senha (o cliente nunca guarda PIN);
  // a senha inicial é definida no servidor via /api/change-pin (admin).
  async function addUser(e: React.FormEvent) {
    e.preventDefault();
    if (!isAdmin) return;
    if (!newUserName.trim() || newUserPin.length < 4) { void alertPopup('Informe nome e uma senha com pelo menos 4 dígitos.'); return; }
    const id = uid();
    update((d) => { d.users.push({ id, name: newUserName.trim(), role: newUserRole }); });
    const err = await callChangePin({ userId: id, newPin: newUserPin });
    if (err) {
      void alertPopup(`Usuário criado, mas a senha inicial NÃO foi definida (${err}). Defina a senha na tabela abaixo.`);
    }
    setNewUserName(''); setNewUserPin('');
  }

  async function changeUserPin(u: User) {
    const v = (pinInputs[u.id] || '').trim();
    if (v.length < 4) { void alertPopup('A nova senha precisa ter pelo menos 4 dígitos.'); return; }
    const err = await callChangePin({ userId: u.id, newPin: v });
    if (err) {
      void alertPopup(`Não foi possível trocar a senha: ${err}`);
      return;
    }
    setPinInputs((p) => ({ ...p, [u.id]: '' }));
    void alertPopup(`Senha de ${u.name} trocada.`);
  }

  async function deleteUser(u: User) {
    if (!(await confirmPopup(`Excluir ${u.name} da equipe? Essa pessoa perde o acesso ao PDV.`, 'Excluir usuário'))) return;
    update((d) => { d.users = d.users.filter((y) => y.id !== u.id); });
    // Apaga também as credenciais no servidor, senão o login continuaria
    // existindo mesmo sem o usuário na lista.
    const err = await callChangePin({ userId: u.id, deleteCredentials: true });
    if (err) void alertPopup(`Usuário excluído da lista, mas as credenciais NÃO foram apagadas (${err}). Avise o dono.`);
  }

  // Limpeza total (só Dono): apaga os dados da loja na nuvem e neste
  // aparelho, zera a numeração e preserva equipe, senhas e configurações.
  // O servidor incrementa a geração dos dados, então outro aparelho não
  // ressuscita registro apagado nem restaura a numeração antiga.
  async function resetStoreData() {
    if (!isAdmin || resetting) return;
    const total =
      db.customers.length + db.products.length + db.orders.length +
      db.sales.length + db.expenses.length + db.cashSessions.length +
      db.notifications.length;
    const ok = await confirmPopup(
      `Apagar TODOS os dados da loja? Vão sair ${db.orders.length} OS, ${db.sales.length} venda(s), ${db.customers.length} cliente(s), ${db.products.length} produto(s) e ${db.notifications.length} aviso(s) (${total} registros), na nuvem e nos aparelhos. A numeração recomeça: próxima OS #1001 e próxima venda #5001. Equipe, senhas e configurações da loja ficam. Faça backup antes se quiser guardar uma cópia. Não use o PDV em outro aparelho durante a limpeza.`,
      'Apagar todos os dados',
    );
    if (!ok) return;
    setResetting(true);
    try {
      const idToken = await getIdToken();
      if (!idToken) {
        await alertPopup('Sessão expirada. Saia e entre novamente.');
        return;
      }
      const res = await fetch('/api/reset-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ confirm: 'APAGAR_TODOS_OS_DADOS' }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        dataEpoch?: number;
        remaining?: Record<string, number>;
      };
      if (!res.ok || typeof data.dataEpoch !== 'number') {
        await alertPopup(data.error || 'O servidor recusou a limpeza. Confira as contagens na tela antes de tentar de novo.');
        return;
      }
      const epoch = data.dataEpoch;
      update((d) => {
        Object.assign(d, clearedDB(d, epoch));
      });
      const left = Object.values(data.remaining || {}).reduce((a, b) => a + b, 0);
      await alertPopup(
        left === 0
          ? 'Dados da loja apagados e numeração zerada: próxima OS #1001 e próxima venda #5001. Equipe, senhas e configurações foram mantidas.'
          : 'A limpeza rodou, mas ainda restaram registros na nuvem. Confira a tela e tente de novo se precisar.',
      );
    } catch {
      await alertPopup('Não foi possível falar com o servidor. A limpeza pode ter sido parcial: confira as contagens na tela e, se ainda houver registros, tente de novo.');
    } finally {
      setResetting(false);
    }
  }

  return (
    <div>
      <h1>Avisos e configurações</h1>
      <p className="subtitle">Mensagens de WhatsApp, modelos, dados da loja e equipe.</p>
      <div className="toolbar">
        <button className={tab === 'avisos' ? 'btn' : 'btn ghost'} onClick={() => setTab('avisos')}>Avisos {pending.length > 0 && `(${pending.length})`}</button>
        <button className={tab === 'modelos' ? 'btn' : 'btn ghost'} onClick={() => setTab('modelos')}>Mensagens automáticas</button>
        <button className={tab === 'loja' ? 'btn' : 'btn ghost'} onClick={() => setTab('loja')}>Dados da loja</button>
        <button className={tab === 'equipe' ? 'btn' : 'btn ghost'} onClick={() => setTab('equipe')}>Equipe</button>
      </div>

      {tab === 'avisos' && (
        <div className="panel">
          <h2>Avisos de WhatsApp</h2>
          <div className="notice">
            O sistema monta o aviso sozinho quando uma OS é aberta ou muda de status. Com o WhatsApp automático ligado neste PC, ele sai sozinho; senão, o envio é com um toque — clique em “Enviar no WhatsApp”, confira a mensagem e toque em enviar no WhatsApp. Depois marque como enviado aqui.
          </div>
          <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 14, marginBottom: 12 }}>
            <strong>WhatsApp automático (programa no PC da loja)</strong>
            <p className="small" style={{ margin: '8px 0' }}>
              Com o programinha aberto e pareado neste PC, os avisos pendentes saem sozinhos pelo WhatsApp da loja.
              Se o PC estiver desligado, o aviso fica pendente e o botão manual continua valendo. A chave fica só neste aparelho.
            </p>
            <div className="toolbar" style={{ marginBottom: 8 }}>
              <input value={waCfg.endereco} onChange={(e) => salvarWaCfg({ ...waCfg, endereco: e.target.value })} style={{ width: 210 }} aria-label="Endereço do programa no PC" />
              <input value={waCfg.chave} onChange={(e) => salvarWaCfg({ ...waCfg, chave: e.target.value.trim() })} placeholder="Chave do programa (config.json)" style={{ width: 260 }} aria-label="Chave do programa no PC" />
              <button className="btn secondary" onClick={() => void testarWaConexao()}>Testar conexão</button>
            </div>
            <div className="toolbar" style={{ marginBottom: 8 }}>
              <input value={waTesteNumero} onChange={(e) => setWaTesteNumero(e.target.value)} placeholder="Seu número para o teste" style={{ width: 210 }} aria-label="Número para teste" />
              <button className="btn secondary" onClick={() => void enviarWaTeste()}>Enviar teste para mim</button>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input type="checkbox" checked={waCfg.ativo} onChange={(e) => salvarWaCfg({ ...waCfg, ativo: e.target.checked })} />
                Enviar avisos automaticamente neste PC
              </label>
            </div>
            {waStatus && <p className="small" style={{ margin: 0 }}>{waStatus}</p>}
          </div>
          {db.notifications.length === 0 && <p className="muted">Nenhum aviso gerado ainda. Abra uma OS ou mude o status de uma OS existente.</p>}
          {db.notifications.map((n) => (
            <div key={n.id} style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 14, marginBottom: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <strong>OS #{n.orderNumber} — {n.phone || 'cliente sem telefone (aviso interno)'}</strong>
                <span className={n.status === 'pendente' ? 'pill amber' : n.status === 'enviado' ? 'pill green' : 'pill gray'}>{n.status}{n.sentVia === 'automatico' ? ' · automático' : ''}</span>
              </div>
              <p className="small" style={{ margin: '8px 0' }}>{fmtDateTime(n.createdAt)}{n.autoError && n.status === 'pendente' ? ` — ${n.autoError}` : ''}</p>
              {editingId === n.id ? (
                <textarea rows={3} value={editingText} onChange={(e) => setEditingText(e.target.value)} style={{ width: '100%', padding: 10, borderRadius: 8, border: '1px solid var(--line)' }} />
              ) : (
                <p style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>{n.message}</p>
              )}
              <div className="toolbar" style={{ marginBottom: 0 }}>
                {editingId === n.id ? (
                  <button className="btn" onClick={() => { update((d) => { const x = d.notifications.find((y) => y.id === n.id); if (x) x.message = editingText; }); setEditingId(''); }}>Salvar texto</button>
                ) : (
                  <button className="btn secondary" onClick={() => { setEditingId(n.id); setEditingText(n.message); }}>Editar texto</button>
                )}
                {n.phone && <a className="btn" href={whatsappLink(n.phone, editingId === n.id ? editingText : n.message)} target="_blank" rel="noreferrer">Enviar no WhatsApp</a>}
                {n.status === 'pendente' && (
                  <>
                    <button className="btn success" onClick={() => update((d) => { const x = d.notifications.find((y) => y.id === n.id); if (x) { x.status = 'enviado'; x.sentVia = 'manual'; x.sentAt = new Date().toISOString(); } })}>Marcar como enviado</button>
                    <button className="btn ghost" onClick={async () => { if (await confirmPopup(`Descartar o aviso da OS #${n.orderNumber}? Ele sai da lista de pendentes e não será enviado ao cliente.`, 'Descartar aviso')) update((d) => { const x = d.notifications.find((y) => y.id === n.id); if (x) x.status = 'descartado'; }); }}>Descartar</button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'modelos' && (
        <div className="panel">
          <h2>Modelos de mensagem</h2>
          <p className="muted">Variáveis disponíveis: {'{nome}'} {'{aparelho}'} {'{os}'} {'{status}'} {'{valor}'} {'{previsao}'} {'{garantia}'} {'{loja}'} {'{endereco}'} {'{whatsapp}'} — {'{garantia}'} é a garantia da loja em meses (ex.: “3 meses”).</p>
          {ORDER_STATUSES.map((s: OrderStatus) => (
            <div className="field" key={s}>
              <label>{s}</label>
              <textarea rows={2} value={templates[s] || ''} onChange={(e) => setTemplates({ ...templates, [s]: e.target.value })} />
            </div>
          ))}
          <button className="btn" onClick={saveSettings} disabled={!isAdmin}>Salvar modelos e dados da loja</button>
          {!isAdmin && <p className="muted small">Somente o dono (admin) pode alterar os modelos e os dados da loja.</p>}
        </div>
      )}

      {tab === 'loja' && (
        <div className="panel">
          <h2>Dados da loja</h2>
          <p className="muted">Esses dados aparecem no cabeçalho, no cupom/OS impresso e nas mensagens de WhatsApp.</p>
          <div className="field"><label>Nome da loja</label><input value={shopName} onChange={(e) => setShopName(e.target.value)} /></div>
          <div className="field"><label>Endereço</label><input value={address} onChange={(e) => setAddress(e.target.value)} /></div>
          <div className="grid-2">
            <div className="field"><label>WhatsApp da loja</label><input value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
            <div className="field"><label>CNPJ (sai no cabeçalho da OS em A4)</label><input value={cnpj} onChange={(e) => setCnpj(e.target.value)} placeholder="00.000.000/0001-00" /></div>
          </div>
          <div className="field"><label>Garantia padrão (meses)</label><input type="number" min={0} value={warranty} onChange={(e) => setWarranty(Number(e.target.value))} /></div>
          <div className="field"><label>Comissão do técnico (% do serviço já lançado nas OS pagas e entregues)</label><input type="number" min={0} max={100} value={commission} onChange={(e) => setCommission(Number(e.target.value))} /></div>
          <button className="btn" onClick={saveSettings} disabled={!isAdmin}>Salvar dados da loja</button>
          {!isAdmin && <p className="muted small">Somente o dono (admin) pode alterar os dados da loja.</p>}
        </div>
      )}

      {tab === 'loja' && (
        <div className="panel">
          <h2>Backup dos dados</h2>
          <p className="muted">Os dados ficam salvos só neste navegador. Faça backup regularmente e guarde o arquivo em outro lugar (pendrive, Drive, outro PC).</p>
          <div className="toolbar">
            <button className="btn secondary" onClick={exportBackup}>Exportar backup (JSON)</button>
            {isAdmin ? (
              <label className="btn secondary" style={{ cursor: 'pointer' }}>
                Importar backup
                <input type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files?.[0]; if (f) importBackup(f); e.target.value = ''; }} />
              </label>
            ) : (
              <span className="muted small">Importar backup: somente o dono (admin).</span>
            )}
          </div>
          <p className="muted small">{db.orders.length} OS • {db.sales.length} venda(s) • {db.customers.length} cliente(s) • {db.products.length} produto(s) neste aparelho.</p>
        </div>
      )}

      {tab === 'loja' && isAdmin && (
        <div className="panel">
          <h2>Apagar dados da loja</h2>
          <p className="muted">
            Apaga clientes, produtos, OS, vendas, despesas, caixa e avisos na nuvem e nos aparelhos,
            e recomeça a numeração (próxima OS #1001, próxima venda #5001).
            Equipe, senhas e configurações da loja são mantidas. Exporte o backup antes se quiser guardar uma cópia.
          </p>
          <p className="muted small">
            Hoje: {db.orders.length} OS • {db.sales.length} venda(s) • {db.customers.length} cliente(s) • {db.products.length} produto(s) • {db.notifications.length} aviso(s).
          </p>
          <button className="btn danger" onClick={() => void resetStoreData()} disabled={resetting}>
            {resetting ? 'Apagando…' : 'Apagar todos os dados e zerar a numeração'}
          </button>
        </div>
      )}

      {tab === 'equipe' && (
        <div className="panel">
          <h2>Equipe</h2>
          <p className="muted">As senhas não ficam mais salvas no banco: ficam só como código secreto no servidor, e só o dono (admin) pode definir ou trocar a senha de alguém. Se algum perfil ainda usa a senha inicial <strong>1234</strong>, troque aqui. {user.role !== 'admin' && 'Somente o dono (admin) pode gerenciar a equipe.'}</p>
          <table className="data">
            <thead><tr><th>Nome</th><th>Perfil</th><th>Nova senha</th><th></th></tr></thead>
            <tbody>
              {db.users.map((u: User) => (
                <tr key={u.id}>
                  <td><strong>{u.name}</strong></td>
                  <td>{roleLabel(u.role)}</td>
                  <td>
                    <input type="password" placeholder="Nova senha (mín. 4 dígitos)" value={pinInputs[u.id] || ''} style={{ width: 170, padding: '6px 8px', border: '1px solid var(--line)', borderRadius: 6 }}
                      disabled={user.role !== 'admin'}
                      onChange={(e) => setPinInputs((p) => ({ ...p, [u.id]: e.target.value }))} />
                    {user.role === 'admin' && (
                      <button className="btn secondary" style={{ marginLeft: 8 }} onClick={() => void changeUserPin(u)}>Definir senha</button>
                    )}
                  </td>
                  <td>{user.role === 'admin' && db.users.length > 1 && <button className="link-btn" onClick={() => void deleteUser(u)}>Excluir</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {user.role === 'admin' && (
            <form onSubmit={(e) => void addUser(e)} style={{ marginTop: 16 }}>
              <h3>Adicionar pessoa</h3>
              <div className="toolbar">
                <input placeholder="Nome" value={newUserName} onChange={(e) => setNewUserName(e.target.value)} />
                <select value={newUserRole} onChange={(e) => setNewUserRole(e.target.value as 'admin' | 'caixa' | 'tecnico')}>
                  <option value="caixa">Atendente / Caixa</option>
                  <option value="tecnico">Técnico</option>
                  <option value="admin">Admin / Dono</option>
                </select>
                <input placeholder="Senha inicial (mín. 4 dígitos)" value={newUserPin} onChange={(e) => setNewUserPin(e.target.value)} style={{ width: 190 }} />
                <button className="btn" type="submit">Adicionar</button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
}
