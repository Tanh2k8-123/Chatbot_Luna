// Trang demo Site A tái hiện đúng hash #sp/<id> và bộ chọn biến thể #pdOpts [data-po][aria-pressed="true"]
// Chỉ dùng cho kiểm thử local / E2E 2 origin. Không gọi POST đơn hàng.

let catalog = null;
let cartQty = 0;
let selectedOptionName = "";

function formatVnd(n) {
  return Number(n).toLocaleString("vi-VN") + "đ";
}

function updateCart() {
  document.getElementById("cartCount").textContent = `Giỏ hàng demo: ${cartQty}`;
}

function renderPdp() {
  const match = /^#sp\/(\d+)$/.exec(location.hash);
  const pdpSection = document.getElementById("pdpSection");
  if (!match || !catalog) {
    pdpSection.hidden = true;
    return;
  }
  const pid = match[1];
  const product = catalog.products.find((p) => p.product_id === pid);
  if (!product) {
    pdpSection.hidden = true;
    return;
  }
  const variants = catalog.variants.filter((v) => v.product_id === pid);
  if (!variants.some((v) => v.source_option === selectedOptionName)) {
    selectedOptionName = variants.length === 1 ? variants[0].source_option : "";
  }

  pdpSection.hidden = false;
  document.getElementById("pdTitle").textContent = product.name;
  const currentVar = variants.find((v) => v.source_option === selectedOptionName);
  document.getElementById("pdPrice").textContent = currentVar
    ? formatVnd(currentVar.price_vnd)
    : `Từ ${formatVnd(product.listing_price_vnd)}`;

  const optsEl = document.getElementById("pdOpts");
  optsEl.textContent = "";
  for (const v of variants) {
    if (!v.source_option) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "opt";
    btn.dataset.po = v.source_option;
    btn.setAttribute("aria-pressed", String(v.source_option === selectedOptionName));
    const title = document.createElement("span");
    title.textContent = v.source_option;
    const price = document.createElement("small");
    price.textContent = formatVnd(v.price_vnd);
    btn.append(title, price);
    btn.addEventListener("click", () => {
      selectedOptionName = v.source_option;
      renderPdp();
    });
    optsEl.append(btn);
  }
}

async function init() {
  const res = await fetch("/demo-catalog.json");
  catalog = await res.json();
  const grid = document.getElementById("productGrid");
  grid.textContent = "";

  for (const p of catalog.products) {
    const card = document.createElement("article");
    card.className = "pcard";
    const name = document.createElement("strong");
    name.textContent = p.name;
    const price = document.createElement("div");
    price.textContent = `Niêm yết từ ${formatVnd(p.listing_price_vnd)} · Mã #${p.product_id}`;
    const link = document.createElement("a");
    link.href = `#sp/${p.product_id}`;
    link.textContent = "Xem biến thể";
    card.append(name, price, link);
    grid.append(card);
  }

  document.getElementById("pdpAddCart").addEventListener("click", () => {
    cartQty += 1;
    updateCart();
  });
  document.getElementById("stickyBuyBtn").addEventListener("click", () => {
    cartQty += 1;
    updateCart();
  });

  window.addEventListener("hashchange", () => {
    selectedOptionName = "";
    renderPdp();
  });
  renderPdp();
}

init();
