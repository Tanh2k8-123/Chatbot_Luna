async function probe(path) {
  const out = document.getElementById("healthOut");
  out.textContent = `Đang gọi ${path}...`;
  try {
    const res = await fetch(path, { cache: "no-store", credentials: "omit" });
    const data = await res.json();
    out.textContent = JSON.stringify({ status: res.status, body: data }, null, 2);
  } catch (err) {
    out.textContent = `Lỗi kết nối: ${err instanceof Error ? err.message : String(err)}`;
  }
}

document.getElementById("btnLive")?.addEventListener("click", () => {
  probe("/.netlify/functions/health-live");
});

document.getElementById("btnReady")?.addEventListener("click", () => {
  probe("/.netlify/functions/health-ready");
});
