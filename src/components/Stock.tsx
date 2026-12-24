import { useState } from 'react';
import type { DB, Product, User } from '../types';
import { brl, canSeeProduct, findProductByBarcode, lockedCategory, uid } from '../store';
import { alertPopup, confirmPopup } from '../popupQueue';

export default function Stock({
  db,
  update,
  user,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
  user: User;
}) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('todos');
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [barcode, setBarcode] = useState('');
  // Tipo travado por perfil: técnico só cadastra peça, caixa só acessório.
  const locked = lockedCategory(user.role);
  const [category, setCategory] = useState<'peca' | 'acessorio'>(locked ?? 'peca');
  const [cost, setCost] = useState(0);
  const [price, setPrice] = useState(0);
  const [stock, setStock] = useState(0);
  const [minStock, setMinStock] = useState(2);
  const [adjustId, setAdjustId] = useState('');
  const [adjustQty, setAdjustQty] = useState(0);

  // Estoque separado por perfil: cada perfil só vê a sua parte do estoque.
  const visibleProducts = db.products.filter((p) => canSeeProduct(p, user.role));

  const filtered = visibleProducts.filter((p) => {
    if (filter === 'baixo' && p.stock > p.minStock) return false;
    if (filter === 'peca' && p.category !== 'peca') return false;
    if (filter === 'acessorio' && p.category !== 'acessorio') return false;
    const q = search.trim().toLowerCase();
    return !q || p.name.toLowerCase().includes(q) || (p.barcode || '').includes(q);
  });

  const lowCount = visibleProducts.filter((p) => p.stock <= p.minStock).length;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || price <= 0) return;
    const code = barcode.trim();
    // Dois produtos com o mesmo código quebram o bipador no PDV
    // (ele sempre acharia o primeiro) — barra o cadastro duplicado.
    const dup = code ? findProductByBarcode(db.products, code) : undefined;
    if (dup) {
      await alertPopup(`O código ${code} já está cadastrado em "${dup.name}". Confira se não é o mesmo produto.`);
      return;
    }
    const product: Product = { id: uid(), name: name.trim(), category, cost, price, stock, minStock, barcode: code };
    update((d) => { d.products.push(product); });
    setShowForm(false);
    setName(''); setBarcode(''); setCost(0); setPrice(0); setStock(0); setMinStock(2);
  }

  function adjust() {
    if (!adjustId || adjustQty === 0) return;
    update((d) => {
      const p = d.products.find((x) => x.id === adjustId);
      if (p) p.stock = Math.max(0, p.stock + adjustQty);
    });
    setAdjustQty(0);
  }

  return (
    <div>
      <h1>Estoque</h1>
      <p className="subtitle">Peças e acessórios. A baixa é automática quando a peça entra numa OS ou é vendida no PDV.</p>
      {lowCount > 0 && (
        <div className="alert-red">
          <strong>⚠ Estoque baixo:</strong> {lowCount} produto(s) com estoque baixo ou zerado —{' '}
          {visibleProducts.filter((p) => p.stock <= p.minStock).map((p) => `${p.name} (${p.stock})`).join(', ')}. Repor antes de ficar sem peça para vender ou consertar.
        </div>
      )}
      <div className="toolbar">
        <input type="search" placeholder="Buscar produto…" value={search} onChange={(e) => setSearch(e.target.value)} />
        <select value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="todos">Todos</option>
          <option value="baixo">Estoque baixo</option>
          {locked !== 'acessorio' && <option value="peca">Peças</option>}
          {locked !== 'peca' && <option value="acessorio">Acessórios</option>}
        </select>
        <span className="spacer" />
        <button className="btn" onClick={() => setShowForm(true)}>+ Novo produto</button>
      </div>
      <div className="panel" style={{ padding: 0 }}>
        <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Produto</th><th>Tipo</th><th className="num">Custo</th><th className="num">Preço</th><th className="num">Margem</th><th className="num">Estoque</th><th className="num">Mín.</th><th></th></tr></thead>
          <tbody>
            {filtered.map((p) => (
              <tr key={p.id}>
                <td><strong>{p.name}</strong>{p.barcode && <div className="muted small">{p.barcode}</div>}</td>
                <td>{p.category === 'peca' ? 'Peça' : 'Acessório'}</td>
                <td className="num">{brl(p.cost)}</td>
                <td className="num">{brl(p.price)}</td>
                <td className="num">{brl(p.price - p.cost)}</td>
                <td className="num">{p.stock <= p.minStock ? <span className="pill red">{p.stock} — baixo</span> : p.stock}</td>
                <td className="num">{p.minStock}</td>
                <td><button className="link-btn" onClick={async () => {
                  const inUse = db.orders.some((o) => o.parts.some((x) => x.productId === p.id));
                  if (inUse) { await alertPopup(`Não dá para excluir ${p.name}: ela já foi usada numa OS. Zere o estoque se não quiser mais vender.`); return; }
                  if (await confirmPopup(`Excluir ${p.name} do estoque?`, 'Excluir produto')) update((d) => { d.products = d.products.filter((x) => x.id !== p.id); });
                }}>Excluir</button></td>
              </tr>
            ))}
            {filtered.length === 0 && <tr><td colSpan={8}><div className="empty">Nenhum produto. Cadastre peças e acessórios para vender e usar nas OS.</div></td></tr>}
          </tbody>
        </table>
        </div>
      </div>
      <div className="panel">
        <h2>Entrada / saída manual</h2>
        <div className="toolbar">
          <select value={adjustId} onChange={(e) => setAdjustId(e.target.value)}>
            <option value="">Escolher produto…</option>
            {visibleProducts.map((p) => <option key={p.id} value={p.id}>{p.name} (atual: {p.stock})</option>)}
          </select>
          <input type="number" value={adjustQty || ''} onChange={(e) => setAdjustQty(Number(e.target.value))} placeholder="+ entrada / − saída" style={{ width: 180 }} />
          <button className="btn secondary" onClick={adjust}>Aplicar ajuste</button>
        </div>
      </div>
      {showForm && (
        <div className="modal-backdrop" onClick={() => setShowForm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>Novo produto</h2>
            <form onSubmit={submit}>
              <div className="field"><label>Nome</label><input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Tela Samsung A14, película 3D, capinha…" autoFocus /></div>
              <div className="field">
                <label>Código de barras (opcional — bipe com o leitor ou digite)</label>
                <input
                  value={barcode}
                  onChange={(e) => setBarcode(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
                  placeholder="Ex.: 7891234567890"
                  inputMode="numeric"
                />
              </div>
              <div className="grid-2">
                {locked ? (
                  <div className="field"><label>Tipo</label><input value={locked === 'peca' ? 'Peça' : 'Acessório'} readOnly /></div>
                ) : (
                  <div className="field"><label>Tipo</label><select value={category} onChange={(e) => setCategory(e.target.value as 'peca' | 'acessorio')}><option value="peca">Peça</option><option value="acessorio">Acessório</option></select></div>
                )}
                <div className="field"><label>Estoque mínimo (alerta)</label><input type="number" min={0} value={minStock} onChange={(e) => setMinStock(Number(e.target.value))} /></div>
              </div>
              <div className="grid-3">
                <div className="field"><label>Custo (R$)</label><input type="number" min={0} step="0.01" value={cost || ''} onChange={(e) => setCost(Number(e.target.value))} /></div>
                <div className="field"><label>Preço de venda (R$)</label><input type="number" min={0} step="0.01" value={price || ''} onChange={(e) => setPrice(Number(e.target.value))} /></div>
                <div className="field"><label>Estoque inicial</label><input type="number" min={0} value={stock} onChange={(e) => setStock(Number(e.target.value))} /></div>
              </div>
              <div className="actions">
                <button type="button" className="btn ghost" onClick={() => setShowForm(false)}>Cancelar</button>
                <button type="submit" className="btn">Salvar produto</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
