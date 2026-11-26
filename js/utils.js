// Utilidades compartilhadas (formatação, texto, polyline)

const nf0 = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf5 = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 5, maximumFractionDigits: 5 });

export const fmt = {
  int: (v) => (v == null ? "–" : nf0.format(v)),
  km: (v) => (v == null ? "–" : `${nf1.format(v)} km`),
  t: (v) => (v == null ? "–" : `${nf0.format(v)} t`),
  th: (v) => (v == null ? "–" : `${nf0.format(v)} t/h`),
  coord: (v) => nf5.format(v),
  compacto(v) {
    if (v == null) return "–";
    if (v >= 1e6) return `${nf1.format(v / 1e6).replace(/,0$/, "")} mi`;
    if (v >= 1e4) return `${nf0.format(v / 1e3)} mil`;
    return nf0.format(v);
  },
  tempo(min) {
    if (min == null) return "–";
    const h = Math.floor(min / 60), m = Math.round(min % 60);
    return h ? `${h} h ${String(m).padStart(2, "0")} min` : `${m} min`;
  },
};

/** Remove acentos e caixa para busca. */
export const norm = (s) =>
  (s ?? "").toString().normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export const esc = (s) =>
  (s ?? "").toString().replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Destaca o termo buscado (texto já escapado). */
export function destacar(texto, termo) {
  const t = esc(texto);
  if (!termo) return t;
  const alvo = norm(texto), q = norm(termo);
  const i = alvo.indexOf(q);
  if (i < 0) return t;
  // posições equivalem porque a normalização NFD + remoção mantém 1 char por letra base
  const orig = (texto ?? "").toString();
  return esc(orig.slice(0, i)) + "<mark>" + esc(orig.slice(i, i + q.length)) + "</mark>" + esc(orig.slice(i + q.length));
}

/** Decodifica Google encoded polyline (precisão 5) -> [[lat, lon], ...] */
export function decodePolyline(str, precisao = 5) {
  const fator = 10 ** precisao, pts = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    for (const eixo of [0, 1]) {
      let res = 0, shift = 0, b;
      do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = res & 1 ? ~(res >> 1) : res >> 1;
      if (eixo === 0) lat += d; else lon += d;
    }
    pts.push([lat / fator, lon / fator]);
  }
  return pts;
}

export function baixarArquivo(nome, conteudo, tipo = "text/plain") {
  const blob = new Blob([conteudo], { type: `${tipo};charset=utf-8` });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: nome });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

/** Cor de texto legível sobre uma cor de fundo. */
export function corTexto(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255];
  return (r * 299 + g * 587 + b * 114) / 1000 > 160 ? "#17222c" : "#ffffff";
}
