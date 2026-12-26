import { useEffect, useMemo, useRef, useState } from 'react';
import type { DB, Sale, SaleItem, User } from '../types';
import { brl, canSeeProduct, cartStockProblem, collectSaleOrderIds, findProductByBarcode, fmtDateTime, orderTotal, saleOrderNumbers, todayISO, uid, orderChargeItems } from '../store';
import { reserveSaleNumber, DataEpochChangedError } from '../cloud';
import { alertPopup, confirmPopup } from '../popupQueue';
import { PrintDoc, PrintPreview } from './PrintDoc';
import { SALE_PRINT_FORMATS, type PrintFormat } from '../printFormat';

export default function Pos({
  db,
  update,
  user,
}: {
  db: DB;
  update: (fn: (d: DB) => void) => void;
  user: User;
}) {
  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<SaleItem[]>([]);
  const [discount, setDiscount] = useState(0);
  const [payment, setPayment] = useState('Pix');
  const [received, setReceived] = useState(0);
  const [customName, setCustomName] = useState('');
  const [customPrice, setCustomPrice] = useState(0);
  const [lastSale, setLastSale] = useState<Sale | null>(null);
  const [printFormat, setPrintFormat] = useState<PrintFormat>('thermal-80');
  const [printSale, setPrintSale] = useState<Sale | null>(null);
  // Trava contra duplo envio enquanto o número da venda é reservado na nuvem.
  const [finishing, setFinishing] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const subtotal = cart.reduce((s, i) => s + i.price * i.qty, 0);
  const total = Math.max(0, subtotal - discount);
  const change = payment === 'Dinheiro' ? Math.max(0, received - total) : 0;

  const readyOrders = db.orders.filter((o) => o.status === 'Pronto' && !o.paid);

  // PDV separado por perfil: atendente/caixa só vende acessórios; admin vê tudo.
  const products = useMemo(() => {
    const q = search.trim().toLowerCase();
    return db.products.filter(
      (p) => canSeeProduct(p, user.role) && (!q || p.name.toLowerCase().includes(q) || (p.barcode || '').includes(q)),
    );
  }, [db.products, search, user.role]);

  // Atalhos: "/" foca a busca, Ctrl+Enter finaliza a venda
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
      if (e.key === '/' && !typing) { e.preventDefault(); searchRef.current?.focus(); }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && cart.length > 0) { e.preventDefault(); finishSale(); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart, discount, payment, received]);

  function addProduct(productId: string) {
    const p = db.products.find((x) => x.id === productId);
    if (!p) return;
    if (p.stock <= 0) { void alertPopup(`Sem estoque de ${p.name}.`); return; }
    // Não deixa o carrinho passar do estoque nem clicando no produto de novo.
    const inCart = cart.find((i) => i.productId === productId);
    if (inCart && inCart.qty + 1 > p.stock) { void alertPopup(`Só há ${p.stock} un. de ${p.name} em estoque.`); return; }
    setCart((c) => {
      const ex = c.find((i) => i.productId === productId);
      if (ex) return c.map((i) => (i.productId === productId ? { ...i, qty: i.qty + 1 } : i));
      return [...c, { productId, name: p.name, price: p.price, qty: 1 }];
    });
  }

  // Bipador: o leitor digita o código na busca e aperta Enter, como um
  // teclado. Enter com código exato joga o produto no carrinho e limpa a
  // busca para o próximo bipe; Enter com um único resultado da busca por
  // nome faz o mesmo. Código longo sem cadastro avisa, para o bipe não
  // falhar em silêncio.
  function onSearchEnter() {
    const code = search.trim();
    if (!code) return;
    const byBarcode = findProductByBarcode(
      db.products.filter((p) => canSeeProduct(p, user.role)),
      code,
    );
    const target = byBarcode || (products.length === 1 ? products[0] : undefined);
    if (target) {
      addProduct(target.id);
      setSearch('');
      searchRef.current?.focus();
      return;
    }
    if (/^\d{8,}$/.test(code)) {
      void alertPopup(`Código ${code} não cadastrado. Cadastre o produto no Estoque com esse código de barras.`);
      setSearch('');
      searchRef.current?.focus();
    }
  }

  async function setQty(productId: string | null, name: string, delta: number) {
    // O botão + não deixa passar do estoque (Fase 2, item 2d): o estoque
    // pode ter baixado em outro aparelho depois que o item entrou no
    // carrinho. Itens sem productId (avulso, peças de OS) não têm estoque.
    if (delta > 0 && productId) {
      const item = cart.find((i) => i.productId === productId && i.name === name);
      const p = db.products.find((x) => x.id === productId);
      if (item && p && item.qty + delta > p.stock) {
        await alertPopup(`Só há ${p.stock} un. de ${p.name} em estoque.`);
        return;
      }
    }
    setCart((c) =>
      c
        .map((i) => (i.productId === productId && i.name === name ? { ...i, qty: i.qty + delta } : i))
        .filter((i) => i.qty > 0),
    );
  }

  function addCustom() {
    if (!customName.trim() || customPrice <= 0) return;
    setCart((c) => [...c, { productId: null, name: customName.trim(), price: customPrice, qty: 1 }]);
    setCustomName('');
    setCustomPrice(0);
  }

  function chargeOrder(orderId: string) {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) return;
    // A OS já está no carrinho quando algum item carrega o id dela (antes
    // era pelo nome "OS #N ...", frágil e incapaz de achar a segunda OS).
    if (cart.some((i) => i.orderId === orderId)) {
      void alertPopup(`A OS #${o.number} já está no carrinho.`);
      return;
    }
    const customer = db.customers.find((c) => c.id === o.customerId);
    // As peças da OS já tiveram baixa de estoque quando entraram na OS:
    // por isso entram no carrinho com productId null, para a venda NÃO
    // baixar o estoque uma segunda vez. Todos os itens da OS carregam o
    // id dela (SaleItem.orderId), para o fechamento marcar TODAS as OS do
    // carrinho como pagas/entregues (Fase 2, item 2b).
    // Peças/serviços da OS (valor já com mão de obra) e, em OS antiga, o
    // valor de serviço já lançado — ver orderChargeItems em store.ts.
    const items: SaleItem[] = orderChargeItems(o);
    // Acrescenta ao carrinho em vez de substituir: o que já estava lá não se perde.
    setCart((c) => [...c, ...items]);
    setDiscount((d) => d + o.discount);
    void alertPopup(`OS #${o.number} carregada no carrinho (${customer?.name || ''}). Finalize a venda para marcar a OS como paga e entregue.`);
  }

  async function finishSale() {
    if (cart.length === 0 || finishing) return;
    if (payment === 'Dinheiro' && received < total) { await alertPopup('Valor recebido menor que o total.'); return; }
    // Rechecagem de estoque antes de baixar (Fase 2, item 2d): o estoque
    // pode ter mudado em outro aparelho depois que o item entrou no
    // carrinho. Aborta a venda com aviso em vez de zerar/vender no negativo.
    const problem = cartStockProblem(cart, db.products);
    if (problem) {
      await alertPopup(`Estoque insuficiente de ${problem.name} (disponível: ${problem.available}, no carrinho: ${problem.needed}). Remova o item ou diminua a quantidade.`);
      return;
    }
    setFinishing(true);
    // Reserva o número na nuvem (transação atômica) para dois computadores
    // nunca criarem duas vendas com o mesmo número. Sem nuvem (offline),
    // usa o contador local como antes. Geração nova na nuvem (limpeza em
    // outro aparelho) aborta a venda pelo mesmo motivo da OS.
    let reserved: number | null;
    try {
      reserved = await reserveSaleNumber(db.nextSaleNumber, db.dataEpoch ?? 0);
    } catch (e) {
      setFinishing(false);
      void alertPopup(e instanceof DataEpochChangedError ? e.message : 'Não foi possível reservar o número da venda. Tente de novo.');
      return;
    }
    const number = reserved ?? db.nextSaleNumber;
    // TODAS as OS do carrinho, pelo id guardado no item (Fase 2, item 2b)
    // — antes só a primeira era achada pelo nome "OS #N" e as outras
    // ficavam em aberto. Sale.orderId é o id da primeira (compatibilidade)
    // e orderIds guarda a lista. O cliente da venda é o da primeira OS;
    // se o carrinho tiver OS de clientes diferentes, vale o primeiro.
    const orderIds = collectSaleOrderIds(cart);
    const firstOrder = orderIds.length > 0 ? db.orders.find((o) => o.id === orderIds[0]) : undefined;
    const sale: Sale = {
      id: uid(),
      number,
      items: cart,
      subtotal,
      discount,
      total,
      paymentMethod: payment,
      change,
      orderId: orderIds[0] ?? null,
      orderIds,
      customerId: firstOrder?.customerId ?? null,
      cashier: user.name,
      createdAt: new Date().toISOString(),
    };
    update((d) => {
      d.sales.push(sale);
      d.nextSaleNumber = Math.max(d.nextSaleNumber + 1, number + 1);
      for (const item of cart) {
        if (item.productId) {
          const p = d.products.find((x) => x.id === item.productId);
          if (p) p.stock = Math.max(0, p.stock - item.qty);
        }
      }
      for (const oid of orderIds) {
        const o = d.orders.find((x) => x.id === oid);
        if (o) {
          o.paid = true;
          o.paymentMethod = payment;
          o.status = 'Entregue';
          if (!o.deliveredAt) o.deliveredAt = todayISO(); // dia local de Brasília (Fase 3, 3a)
        }
      }
    });
    setLastSale(sale);
    setPrintSale(sale);
    setCart([]);
    setDiscount(0);
    setReceived(0);
    setFinishing(false);
  }

  return (
    <div>
      <h1>PDV — Caixa</h1>
      <p className="subtitle">Venda de produtos e acessórios e cobrança de OS pronta. Atalhos: <kbd>/</kbd> buscar produto • <kbd>Ctrl</kbd>+<kbd>Enter</kbd> fechar venda.</p>

      <div className="panel">
        <h2>Cobrar OS pronta</h2>
        {readyOrders.length === 0 ? (
          <p className="muted">Nenhuma OS pronta aguardando pagamento.</p>
        ) : (
          <div className="toolbar">
            {readyOrders.map((o) => {
              const customer = db.customers.find((c) => c.id === o.customerId);
              return (
                <button key={o.id} className="btn secondary" onClick={() => chargeOrder(o.id)}>
                  Carregar OS #{o.number} — {o.deviceBrand} {o.deviceModel} ({customer?.name || ''}) — {brl(orderTotal(o))}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="pos-layout">
        <div className="panel">
          <div className="toolbar">
            <input
              ref={searchRef}
              type="search"
              placeholder="Buscar produto ou bipar código…  ( / )"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onSearchEnter(); } }}
              autoFocus
            />
            <span className="spacer" />
            <span className="muted small">{products.length} produto(s)</span>
          </div>
          <div className="pos-grid">
            {products.map((p) => (
              <button key={p.id} className="pos-item" onClick={() => addProduct(p.id)} disabled={p.stock <= 0}>
                <div className="name">{p.name}</div>
                <div className="price">{brl(p.price)}</div>
                <div className="stock">{p.category === 'peca' ? 'Peça' : 'Acessório'} • estoque: {p.stock}</div>
              </button>
            ))}
            {products.length === 0 && <div className="empty">Nenhum produto. Cadastre no Estoque.</div>}
          </div>
          <h3>Item avulso</h3>
          <div className="toolbar">
            <input placeholder="Descrição do item" value={customName} onChange={(e) => setCustomName(e.target.value)} />
            <input type="number" min={0} step="0.01" placeholder="Preço (R$)" value={customPrice || ''} onChange={(e) => setCustomPrice(Number(e.target.value))} style={{ width: 140 }} />
            <button className="btn secondary" onClick={addCustom}>Adicionar</button>
          </div>
        </div>

        <div className="panel cart">
          <h2>Carrinho</h2>
          {cart.length === 0 && <div className="empty">Carrinho vazio. Clique num produto para adicionar.</div>}
          {cart.map((i, idx) => (
            <div className="cart-line" key={idx}>
              <span>{i.name}<br /><span className="muted small">{brl(i.price)} un.</span></span>
              <span className="qty">
                <button onClick={() => setQty(i.productId, i.name, -1)} aria-label="Diminuir">−</button>
                {i.qty}
                <button onClick={() => setQty(i.productId, i.name, 1)} aria-label="Aumentar">+</button>
              </span>
              <strong>{brl(i.price * i.qty)}</strong>
            </div>
          ))}
          {cart.length > 0 && (
            <>
              <div className="cart-line"><span>Subtotal</span><strong>{brl(subtotal)}</strong></div>
              <div className="field" style={{ marginTop: 10 }}>
                <label>Desconto (R$)</label>
                <input type="number" min={0} step="0.01" value={discount || ''} onChange={(e) => setDiscount(Number(e.target.value))} />
              </div>
              <div className="field">
                <label>Pagamento</label>
                <select value={payment} onChange={(e) => setPayment(e.target.value)}>
                  <option>Pix</option><option>Dinheiro</option><option>Cartão de crédito</option><option>Cartão de débito</option>
                </select>
              </div>
              {payment === 'Dinheiro' && (
                <div className="field">
                  <label>Valor recebido (R$)</label>
                  <input type="number" min={0} step="0.01" value={received || ''} onChange={(e) => setReceived(Number(e.target.value))} />
                  {received > 0 && <p className="small">Troco: <strong>{brl(change)}</strong></p>}
                </div>
              )}
              <div className="total-row"><span>Total</span><span>{brl(total)}</span></div>
              <button className="btn success block" style={{ marginTop: 12 }} onClick={finishSale} disabled={finishing}>{finishing ? 'Fechando…' : <>Fechar venda <kbd>Ctrl</kbd>+<kbd>Enter</kbd></>}</button>
              <button className="btn ghost block" style={{ marginTop: 8 }} onClick={async () => { if (await confirmPopup(`Limpar o carrinho? Os ${cart.length} ${cart.length === 1 ? 'item' : 'itens'} e o desconto serão removidos. A venda ainda não foi fechada.`, 'Limpar carrinho')) { setCart([]); setDiscount(0); } }}>Limpar carrinho</button>
            </>
          )}
        </div>
      </div>

      {lastSale && (
        <div className="panel">
          <h2>Última venda concluída</h2>
          <p>Venda #{lastSale.number} — {brl(lastSale.total)} ({lastSale.paymentMethod}) — {fmtDateTime(lastSale.createdAt)}</p>
          <button className="btn secondary" onClick={() => setPrintSale(lastSale)}>Imprimir cupom</button>
        </div>
      )}

      {printSale && (
        <>
          <PrintDoc format={printFormat} settings={db.settings} sale={printSale} orderNumbers={saleOrderNumbers(printSale, db.orders)} />
          <PrintPreview title={`Imprimir cupom #${printSale.number}`} format={printFormat} onFormat={setPrintFormat} allowedFormats={SALE_PRINT_FORMATS} hint="A venda sai na impressora térmica. Escolha a impressora de cupom na janela de impressão." onClose={() => setPrintSale(null)}>
            <p>Venda #{printSale.number} — Total <strong>{brl(printSale.total)}</strong> ({printSale.paymentMethod})</p>
            <p className="muted small">O documento impresso sai com logo, endereço, WhatsApp e garantia de {db.settings.warrantyMonths} meses no cupom térmico.</p>
          </PrintPreview>
        </>
      )}
    </div>
  );
}
