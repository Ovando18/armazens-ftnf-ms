// Ponto de entrada: carrega os dados, monta a interface e conecta mapa, rotas e equipes
import { fmt, norm, esc, destacar, baixarArquivo } from "./utils.js";
import { criarMapa, CamadaArmazens, htmlDetalhe, CORES_SITUACAO, COR_PADRAO } from "./map.js";
import { GerenciadorRotas } from "./routes.js";
import * as Equipes from "./equipes.js";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const estado = {
  municipios: new Set(),   // municípios visíveis
  tipos: new Set(),        // vazio = todos
  especies: new Set(),
  entidades: new Set(),
  busca: "",
  modoCor: "municipio",
  selecionado: null,
  rotaMuni: null,          // município do roteiro aberto na aba Rotas
};

let dados, rotas, features, pontos, mapa, camada, gRotas, corMuni;

// ------------------------------------------------------------------ cores
function corDe(p) {
  if (estado.modoCor === "situacao") return CORES_SITUACAO[p.situacao] ?? COR_PADRAO;
  if (estado.modoCor === "equipe") return Equipes.corEquipe(p.equipe_id);
  return corMuni[p.municipio] ?? COR_PADRAO;
}

function renderLegenda() {
  const el = $("#legenda");
  let itens = [];
  if (estado.modoCor === "situacao") {
    const presentes = new Set(features.map((f) => f.properties.situacao ?? "Sem informação"));
    itens = [...presentes].map((s) => [s, CORES_SITUACAO[s] ?? COR_PADRAO]);
  } else if (estado.modoCor === "equipe") {
    itens = Equipes.resumo(features).map((e) => [e.nome, e.cor]);
    if (!itens.length) itens = [["Sem equipes atribuídas", COR_PADRAO]];
  } else {
    el.innerHTML = '<span class="hint">Cores conforme a lista de municípios acima. Tamanho do círculo ∝ capacidade estática.</span>';
    return;
  }
  el.innerHTML = itens.map(([n, c]) => `<span><i style="background:${c}"></i>${esc(n)}</span>`).join("");
}

// --------------------------------------------------------------- filtros
function passaFiltros(p) {
  if (!estado.municipios.has(p.municipio)) return false;
  if (estado.tipos.size && !p.tipos.some((t) => estado.tipos.has(t))) return false;
  if (estado.especies.size && !p.especies.some((t) => estado.especies.has(t))) return false;
  if (estado.entidades.size && !estado.entidades.has(p.entidade)) return false;
  if (estado.busca.length >= 2 && !p._busca.includes(estado.busca)) return false;
  return true;
}

function aplicarFiltros() {
  const vis = features.filter((f) => passaFiltros(f.properties)).map((f) => f.properties);
  camada.filtrar(new Set(vis.map((p) => p.id)));

  const cdas = vis.reduce((s, p) => s + p.n_cdas, 0);
  const cap = vis.reduce((s, p) => s + p.cap_estatica_total_t, 0);
  const nMun = new Set(vis.map((p) => p.municipio)).size;
  const m = dados.metadata;
  const kpi = (id, v, tot, txt = fmt.int(v)) => {
    $(id).innerHTML = txt + (v !== tot ? `<span class="kpi__sub">de ${fmt.compacto(tot)}</span>` : "");
  };
  kpi("#kpiPontos", vis.length, m.total_pontos);
  kpi("#kpiCdas", cdas, m.total_cdas);
  kpi("#kpiMunis", nMun, m.total_municipios);
  kpi("#kpiCap", cap, m.cap_estatica_total_t, fmt.compacto(cap));
  $("#kpiCap").title = fmt.t(cap);
  $("#contadorMapa").textContent = `${fmt.int(vis.length)} pontos · ${fmt.int(cdas)} CDAs · ${fmt.t(cap)}`;

  renderBusca(vis);
}

function renderBusca(vis) {
  const box = $("#resultadosBusca");
  if (estado.busca.length < 2) { box.hidden = true; return; }
  const termo = $("#busca").value.trim();
  const lista = vis.slice(0, 40);
  box.hidden = false;
  box.innerHTML = lista.length
    ? lista.map((p) => {
        const cdaHit = p.cdas.find((c) => norm(c.cda).includes(estado.busca));
        return `<button class="result" data-id="${p.id}">
          <strong>${destacar(p.nome, termo)}</strong>
          <small>${esc(p.municipio)} · ${cdaHit ? `CDA ${destacar(cdaHit.cda, termo)}` : `${p.n_cdas} CDA(s)`}</small><br>
          <small>${destacar(p.endereco, termo)}</small></button>`;
      }).join("") + (vis.length > 40 ? `<p class="hint" style="padding:6px 10px;margin:0">+${vis.length - 40} resultados — refine a busca.</p>` : "")
    : '<p class="hint" style="padding:8px 10px;margin:0">Nenhum armazém encontrado com os filtros atuais.</p>';
}

// ------------------------------------------------------------ municípios
function renderMunicipios() {
  const ul = $("#listaMunicipios");
  ul.innerHTML = dados.metadata.municipios.map((m) => `
    <li class="muni" data-muni="${esc(m.municipio)}">
      <input type="checkbox" ${estado.municipios.has(m.municipio) ? "checked" : ""} aria-label="Exibir ${esc(m.municipio)}">
      <span class="muni__sw" style="background:${m.cor}"></span>
      <span class="muni__name" title="Enquadrar ${esc(m.municipio)}">${esc(m.municipio)}</span>
      <span class="muni__meta">${m.n_pontos} pts · ${fmt.compacto(m.cap_estatica_total_t)} t</span>
      <button class="muni__route ${gRotas.ativos.has(m.municipio) ? "is-on" : ""}" title="Rota de ${esc(m.municipio)}" aria-pressed="${gRotas.ativos.has(m.municipio)}"><span class="route-ico"></span></button>
    </li>`).join("");
}

function sincronizarBotoesRota() {
  $$(".muni").forEach((li) => {
    const on = gRotas.ativos.has(li.dataset.muni);
    const b = $(".muni__route", li);
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", on);
  });
  $("#tTodasRotas").checked = gRotas.ativos.size === Object.keys(rotas.municipios).length;
}

// ---------------------------------------------------------------- chips
function montarChips(elId, campo, alvo) {
  const cont = new Map();
  for (const f of features) {
    const v = f.properties[campo];
    for (const x of Array.isArray(v) ? v : [v]) if (x) cont.set(x, (cont.get(x) ?? 0) + 1);
  }
  const el = $(elId);
  el.innerHTML = [...cont].sort((a, b) => b[1] - a[1])
    .map(([v, n]) => `<button class="chip" data-v="${esc(v)}" aria-pressed="false">${esc(v)}<span>${n}</span></button>`).join("");
  el.addEventListener("click", (e) => {
    const b = e.target.closest(".chip");
    if (!b) return;
    const v = b.dataset.v;
    alvo.has(v) ? alvo.delete(v) : alvo.add(v);
    b.classList.toggle("is-on", alvo.has(v));
    b.setAttribute("aria-pressed", alvo.has(v));
    aplicarFiltros();
  });
}

// ------------------------------------------------------------- seleção
function selecionar(id, { origem = "lista", enquadrarRota = false } = {}) {
  const p = pontos.get(id);
  if (!p) return;
  estado.selecionado = id;
  camada.destacar(id);
  const ri = rotas.individuais[id];
  if ($("#tRotaIndividual").checked || enquadrarRota) gRotas.mostrarIndividual(id, { enquadrar: enquadrarRota });
  if (origem !== "mapa" && !enquadrarRota) mapa.flyTo([p.lat, p.lon], Math.max(mapa.getZoom(), 13), { duration: 0.6 });

  const det = $("#detalhe");
  det.innerHTML = htmlDetalhe(p, { rotaIndividual: ri, rotaMunicipio: rotas.municipios[p.municipio], cor: corDe(p) });
  det.hidden = false;
  $$("#tabelaParadas tr[data-id]").forEach((tr) => tr.classList.toggle("is-sel", tr.dataset.id === id));
  history.replaceState(null, "", `#${id}`);
  if (window.matchMedia("(max-width: 900px)").matches) $("#sidebar").classList.remove("is-open");
}

function fecharDetalhe() {
  estado.selecionado = null;
  camada.destacar(null);
  gRotas.limparIndividual();
  $("#detalhe").hidden = true;
  history.replaceState(null, "", location.pathname + location.search);
  aplicarFiltros();
}

// ---------------------------------------------------------------- rotas
function renderRoteiro(muni) {
  estado.rotaMuni = muni;
  $("#selRotaMuni").value = muni;
  const r = rotas.municipios[muni];
  const base = rotas.base;
  $("#resumoRota").innerHTML = `
    <div><b>${fmt.km(r.total_km)}</b><small>Total</small></div>
    <div><b>${fmt.tempo(r.total_min)}</b><small>Tempo est.</small></div>
    <div><b>${r.n_pontos}</b><small>Paradas</small></div>
    <div class="wide">Tronco Dourados → 1ª parada: <b>${fmt.km(r.tronco_km)}</b> (${fmt.tempo(r.tronco_min)}) ·
      Interno: <b>${fmt.km(r.interno_km)}</b> · Retorno a Dourados: <b>${fmt.km(r.retorno_dourados_km)}</b></div>`;
  const tb = $("#tabelaParadas tbody");
  tb.innerHTML = `<tr class="base"><td><span class="ord" style="background:#082a40">D</span></td><td>${esc(base.nome)}</td><td class="n">–</td><td class="n">0,0 km</td></tr>` +
    r.paradas.map((s) => `
      <tr data-id="${s.id}" class="${s.id === estado.selecionado ? "is-sel" : ""}">
        <td><span class="ord" style="background:${r.cor}">${s.ordem}</span></td>
        <td>${esc(s.nome)}${pontos.get(s.id)?.alerta_localizacao ? " ⚠" : ""}<small>${fmt.tempo(s.trecho_min)}${s.km_fora_estrada > 0.05 ? ` · ${fmt.km(s.km_fora_estrada)} fora de estrada` : ""}</small></td>
        <td class="n">${fmt.km(s.trecho_km)}</td>
        <td class="n">${fmt.km(s.acumulado_km)}<small>${fmt.tempo(s.acumulado_min)}</small></td>
      </tr>`).join("");
}

function abrirRoteiro(muni, { enquadrar = true } = {}) {
  if (!gRotas.ativos.has(muni)) gRotas.definirMunicipio(muni, true);
  if (!estado.municipios.has(muni)) { estado.municipios.add(muni); renderMunicipios(); aplicarFiltros(); }
  gRotas.destacar(muni);
  renderRoteiro(muni);
  sincronizarBotoesRota();
  if (enquadrar) gRotas.enquadrarMunicipio(muni);
}

// --------------------------------------------------------------- equipes
function atualizarEquipes() {
  const res = Equipes.resumo(features);
  const tb = $("#tabelaEquipes tbody");
  tb.innerHTML = res.length
    ? res.map((e) => `<tr><td><span class="ord" style="background:${e.cor}">${e.id}</span> ${esc(e.nome)}<small>${esc([...e.municipios].join(", "))}</small></td>
        <td class="n">${e.pontos}</td><td class="n">${e.cdas}</td><td class="n">${fmt.compacto(e.cap)}</td></tr>`).join("")
    : '<tr><td colspan="4" class="muted">Nenhuma equipe atribuída.</td></tr>';
  $('#modoCor [data-modo="equipe"]').disabled = !res.length;
  if (!res.length && estado.modoCor === "equipe") definirModoCor("municipio");
  else { camada.recolorir(features, corDe); renderLegenda(); }
  if (estado.selecionado) selecionar(estado.selecionado, { origem: "mapa" });
}

function definirModoCor(modo) {
  estado.modoCor = modo;
  $$("#modoCor button").forEach((b) => b.classList.toggle("is-active", b.dataset.modo === modo));
  camada.recolorir(features, corDe);
  renderLegenda();
}

// ----------------------------------------------------------------- eventos
function ligarEventos() {
  // abas
  $$(".tab").forEach((t) => t.addEventListener("click", () => {
    $$(".tab").forEach((x) => { x.classList.toggle("is-active", x === t); x.setAttribute("aria-selected", x === t); });
    $$(".pane").forEach((p) => p.classList.toggle("is-active", p.dataset.pane === t.dataset.tab));
    if (t.dataset.tab === "rotas" && estado.rotaMuni) gRotas.destacar(estado.rotaMuni);
  }));

  // busca
  let tmr;
  $("#busca").addEventListener("input", (e) => {
    clearTimeout(tmr);
    tmr = setTimeout(() => { estado.busca = norm(e.target.value.trim()); aplicarFiltros(); }, 150);
  });
  $("#busca").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { const b = $("#resultadosBusca .result"); if (b) selecionar(b.dataset.id); }
  });
  $("#resultadosBusca").addEventListener("click", (e) => {
    const b = e.target.closest(".result");
    if (b) selecionar(b.dataset.id);
  });

  // municípios
  $("#listaMunicipios").addEventListener("click", (e) => {
    const li = e.target.closest(".muni");
    if (!li) return;
    const muni = li.dataset.muni;
    if (e.target.closest(".muni__route")) {
      const ligar = !gRotas.ativos.has(muni);
      gRotas.definirMunicipio(muni, ligar);
      if (ligar) { gRotas.destacar(null); renderRoteiro(muni); }
      sincronizarBotoesRota();
    } else if (e.target.closest(".muni__name")) {
      mapa.fitBounds(camada.limites(features.filter((f) => f.properties.municipio === muni).map((f) => f.properties.id)), { padding: [40, 40], maxZoom: 13 });
    }
  });
  $("#listaMunicipios").addEventListener("change", (e) => {
    const li = e.target.closest(".muni");
    if (!li) return;
    e.target.checked ? estado.municipios.add(li.dataset.muni) : estado.municipios.delete(li.dataset.muni);
    aplicarFiltros();
  });
  $$("[data-muni-all]").forEach((b) => b.addEventListener("click", () => {
    estado.municipios = b.dataset.muniAll === "1" ? new Set(Object.keys(corMuni)) : new Set();
    renderMunicipios();
    aplicarFiltros();
  }));

  $("#modoCor").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b && !b.disabled) definirModoCor(b.dataset.modo);
  });

  $("#btnLimpar").addEventListener("click", () => {
    estado.tipos.clear(); estado.especies.clear(); estado.entidades.clear();
    estado.municipios = new Set(Object.keys(corMuni));
    estado.busca = ""; $("#busca").value = "";
    $$(".chip").forEach((c) => { c.classList.remove("is-on"); c.setAttribute("aria-pressed", "false"); });
    renderMunicipios();
    aplicarFiltros();
  });

  // rotas
  $("#tTodasRotas").addEventListener("change", (e) => {
    gRotas.definirTodos(e.target.checked);
    gRotas.destacar(null);
    sincronizarBotoesRota();
    if (e.target.checked) mapa.fitBounds(camada.limites([...pontos.keys()]), { padding: [30, 30] });
  });
  $("#tSetas").addEventListener("change", (e) => gRotas.definirSetas(e.target.checked));
  $("#tRotaIndividual").addEventListener("change", (e) => {
    if (!e.target.checked) gRotas.limparIndividual();
    else if (estado.selecionado) gRotas.mostrarIndividual(estado.selecionado);
  });
  $("#selRotaMuni").addEventListener("change", (e) => abrirRoteiro(e.target.value));
  $("#tabelaParadas").addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-id]");
    if (tr) selecionar(tr.dataset.id);
  });
  $("#btnCsvRota").addEventListener("click", () => {
    if (!estado.rotaMuni) return;
    baixarArquivo(`roteiro_${norm(estado.rotaMuni).replace(/\W+/g, "_")}.csv`, "﻿" + gRotas.csv(estado.rotaMuni), "text/csv");
  });

  // detalhe
  $("#detalhe").addEventListener("click", (e) => {
    const a = e.target.closest("[data-acao]")?.dataset.acao;
    if (!a) return;
    const p = pontos.get(estado.selecionado);
    if (a === "fechar") fecharDetalhe();
    if (a === "enquadrar") gRotas.mostrarIndividual(p.id, { enquadrar: true });
    if (a === "roteiro") {
      $('.tab[data-tab="rotas"]').click();
      abrirRoteiro(p.municipio);
    }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#detalhe").hidden) fecharDetalhe(); });

  // equipes
  $("#btnEqMunicipio").addEventListener("click", () => { Equipes.atribuirPorMunicipio(features); atualizarEquipes(); definirModoCor("equipe"); });
  $("#btnEqBalancear").addEventListener("click", () => { Equipes.atribuirBalanceado(features, rotas.base, rotas); atualizarEquipes(); definirModoCor("equipe"); });
  $("#btnEqLimpar").addEventListener("click", () => { Equipes.limpar(features); atualizarEquipes(); });
  $("#btnEqExportar").addEventListener("click", () => baixarArquivo("equipes.json", Equipes.exportar(features), "application/json"));

  // mobile
  $("#btnAbrirSidebar").addEventListener("click", () => $("#sidebar").classList.add("is-open"));
  $("#btnFecharSidebar").addEventListener("click", () => $("#sidebar").classList.remove("is-open"));
}

// ------------------------------------------------------------------ início
async function carregarJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function iniciar() {
  try {
    [dados, rotas] = await Promise.all([carregarJSON("data/armazens_unicos.json"), carregarJSON("data/rotas_dourados.json")]);
  } catch (err) {
    const l = $("#loading");
    l.classList.add("is-error");
    l.innerHTML = `<b>Não foi possível carregar os dados.</b><span>${esc(err.message)}</span>
      <small>Abra via servidor HTTP (ex.: <code>python -m http.server</code>) ou GitHub Pages — navegadores bloqueiam <code>fetch</code> em <code>file://</code>.</small>`;
    return;
  }
  features = dados.features;
  pontos = new Map();
  for (const f of features) {
    const p = f.properties;
    p._busca = norm([p.nome, p.endereco, p.municipio, ...p.cdas.map((c) => c.cda), ...p.cdas.map((c) => c.armazem)].join(" | "));
    pontos.set(p.id, p);
  }
  corMuni = Object.fromEntries(dados.metadata.municipios.map((m) => [m.municipio, m.cor]));
  estado.municipios = new Set(Object.keys(corMuni));

  mapa = criarMapa("map", rotas.base);
  camada = new CamadaArmazens(mapa, (id, o) => selecionar(id, o));
  camada.construir(features, corDe);
  gRotas = new GerenciadorRotas(mapa, rotas, pontos);
  mapa.fitBounds(camada.limites([...pontos.keys()]), { padding: [30, 30] });

  renderMunicipios();
  montarChips("#fTipo", "tipos", estado.tipos);
  montarChips("#fEspecie", "especies", estado.especies);
  montarChips("#fEntidade", "entidade", estado.entidades);
  $("#selRotaMuni").innerHTML = Object.values(rotas.municipios)
    .sort((a, b) => a.municipio.localeCompare(b.municipio, "pt-BR"))
    .map((r) => `<option value="${esc(r.municipio)}">${esc(r.municipio)} — ${r.n_pontos} paradas · ${fmt.km(r.total_km)}</option>`).join("");
  renderRoteiro($("#selRotaMuni").value);
  $("#infoFonteRotas").innerHTML = `Rotas pré-calculadas em ${new Date(rotas.gerado_em).toLocaleDateString("pt-BR")} · ${esc(rotas.fonte)}.
    Sequência por município: vizinho mais próximo + 2-opt sobre a matriz rodoviária. Linha tracejada = tronco desde Dourados; pontilhada = acesso fora da malha mapeada (estimado).`;

  ligarEventos();
  if (await Equipes.carregarDistribuicao(features)) atualizarEquipes();
  else $('#modoCor [data-modo="equipe"]').disabled = true;
  renderLegenda();
  aplicarFiltros();
  $("#loading").hidden = true;

  const hash = location.hash.slice(1);
  if (pontos.has(hash)) selecionar(hash);

  // exposto para depuração / próximas etapas
  window.FTN = { dados, rotas, estado, mapa, gRotas, Equipes, selecionar, abrirRoteiro };
}

iniciar();
