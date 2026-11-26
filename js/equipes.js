// ============================================================================
// Etapa 2 — Divisão dos pontos em 18 equipes de fiscalização
// ----------------------------------------------------------------------------
// Cada Feature de data/armazens_unicos.json possui `equipe_id` e `equipe_nome`
// (null nesta etapa). Este módulo concentra tudo o que diz respeito a equipes:
//   • cadastro das equipes (EQUIPES) e suas cores;
//   • estratégias de distribuição preliminar (por município / varredura balanceada);
//   • carga de uma distribuição oficial em data/equipes.json (se existir);
//   • resumo e exportação.
// A interface (app.js) só usa as funções exportadas abaixo, então novas
// estratégias (ex.: VRP com capacidade, k-means rodoviário) entram aqui sem
// mexer no restante do código.
// ============================================================================

export const NUM_EQUIPES = 18;

const PALETA_EQUIPES = [
  "#1f77b4", "#ff7f0e", "#2ca02c", "#d62728", "#9467bd", "#8c564b", "#e377c2", "#7f7f7f", "#bcbd22",
  "#17becf", "#393b79", "#637939", "#8c6d31", "#843c39", "#7b4173", "#3182bd", "#e6550d", "#31a354",
];

/** Cadastro das equipes. Edite nomes/coordenadores aqui (ou em data/equipes.json). */
export const EQUIPES = Array.from({ length: NUM_EQUIPES }, (_, i) => ({
  id: i + 1,
  nome: `Equipe ${String(i + 1).padStart(2, "0")}`,
  cor: PALETA_EQUIPES[i],
  coordenador: null,
  fiscais: [],
}));

const porId = new Map(EQUIPES.map((e) => [e.id, e]));
export const equipe = (id) => porId.get(id) ?? null;
export const corEquipe = (id) => porId.get(id)?.cor ?? "#8a97a3";
export const temAtribuicao = (features) => features.some((f) => f.properties.equipe_id != null);

function atribuir(p, id) {
  const e = equipe(id);
  p.equipe_id = e ? e.id : null;
  p.equipe_nome = e ? e.nome : null;
}

export function limpar(features) {
  for (const f of features) atribuir(f.properties, null);
}

/** Estratégia A: 1 equipe por município (18 municípios = 18 equipes). */
export function atribuirPorMunicipio(features) {
  const munis = [...new Set(features.map((f) => f.properties.municipio))]
    .sort((a, b) => a.localeCompare(b, "pt-BR"));
  const idx = new Map(munis.map((m, i) => [m, (i % NUM_EQUIPES) + 1]));
  for (const f of features) atribuir(f.properties, idx.get(f.properties.municipio));
}

/**
 * Estratégia B: varredura angular (sweep) a partir de Dourados, cortando o
 * círculo em NUM_EQUIPES setores com carga equivalente.
 * Carga de um ponto = 1 visita + 0,25 por CDA adicional + deslocamento (h)/4.
 * É uma distribuição preliminar para discussão; ajuste os pesos em `pesos`.
 */
export function atribuirBalanceado(features, base, rotas, pesos = { visita: 1, cdaExtra: 0.25, horaDesloc: 0.25 }) {
  const carga = (p) => {
    const desloc = (rotas?.individuais?.[p.id]?.min ?? 0) / 60;
    return pesos.visita + pesos.cdaExtra * (p.n_cdas - 1) + pesos.horaDesloc * desloc;
  };
  const itens = features.map((f) => {
    const p = f.properties;
    const ang = Math.atan2(p.lat - base.lat, (p.lon - base.lon) * Math.cos((base.lat * Math.PI) / 180));
    return { p, ang, c: carga(p) };
  });
  // começa a varredura no maior "vazio" angular para não partir um aglomerado ao meio
  itens.sort((a, b) => a.ang - b.ang);
  let maiorGap = -1, inicio = 0;
  itens.forEach((it, i) => {
    const prox = itens[(i + 1) % itens.length];
    const gap = (prox.ang - it.ang + 2 * Math.PI) % (2 * Math.PI);
    if (gap > maiorGap) { maiorGap = gap; inicio = (i + 1) % itens.length; }
  });
  const ordem = itens.slice(inicio).concat(itens.slice(0, inicio));
  const total = ordem.reduce((s, it) => s + it.c, 0);
  const alvo = total / NUM_EQUIPES;
  let acum = 0;
  for (const it of ordem) {
    const id = Math.min(NUM_EQUIPES, Math.floor(acum / alvo) + 1);
    atribuir(it.p, id);
    acum += it.c;
  }
}

/**
 * Carrega uma distribuição oficial de data/equipes.json, no formato:
 * { "equipes": [{ "id": 1, "nome": "Equipe Alfa", "cor": "#..." , ...}],
 *   "atribuicoes": { "P001": 1, "P002": 5, ... } }
 * Retorna true se o arquivo existir e for aplicado.
 */
export async function carregarDistribuicao(features, url = "data/equipes.json") {
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) return false;
    const js = await r.json();
    for (const e of js.equipes ?? []) {
      const atual = porId.get(e.id);
      if (atual) Object.assign(atual, e);
    }
    const at = js.atribuicoes ?? {};
    for (const f of features) atribuir(f.properties, at[f.properties.id] ?? null);
    return true;
  } catch {
    return false;
  }
}

/** Resumo por equipe para a tabela da interface. */
export function resumo(features) {
  const m = new Map();
  for (const f of features) {
    const p = f.properties;
    if (p.equipe_id == null) continue;
    const r = m.get(p.equipe_id) ?? { ...equipe(p.equipe_id), pontos: 0, cdas: 0, cap: 0, municipios: new Set() };
    r.pontos += 1; r.cdas += p.n_cdas; r.cap += p.cap_estatica_total_t; r.municipios.add(p.municipio);
    m.set(p.equipe_id, r);
  }
  return [...m.values()].sort((a, b) => a.id - b.id);
}

/** JSON pronto para salvar como data/equipes.json. */
export function exportar(features) {
  const atribuicoes = {};
  for (const f of features) if (f.properties.equipe_id != null) atribuicoes[f.properties.id] = f.properties.equipe_id;
  return JSON.stringify({ gerado_em: new Date().toISOString(), equipes: EQUIPES, atribuicoes }, null, 2);
}
