// Mapa base, camadas de fundo, marcadores dos armazéns e painel de detalhes
import { fmt, esc } from "./utils.js";

/* global L */

export const CORES_SITUACAO = {
  "Não fiscalizado": "#d64545",
  "Em fiscalização": "#f2a20c",
  "Em andamento": "#f2a20c",
  "Fiscalizado": "#2e9e5b",
  "Mista": "#7d5ba6",
};
export const COR_PADRAO = "#8a97a3";

export function criarMapa(elId, base) {
  const map = L.map(elId, { zoomControl: false, preferCanvas: false }).setView([base.lat, base.lon], 8);
  L.control.zoom({ position: "topright" }).addTo(map);
  L.control.scale({ imperial: false, position: "bottomright" }).addTo(map);

  const camadas = {
    "OpenStreetMap (ruas/rodovias)": L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }),
    "Satélite (Esri World Imagery)": L.layerGroup([
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
        maxZoom: 19, attribution: "Imagens &copy; Esri, Maxar, Earthstar Geographics",
      }),
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
        maxZoom: 19, opacity: 0.9,
      }),
    ]),
    "CartoDB Positron (limpo)": L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
      maxZoom: 20, subdomains: "abcd",
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    }),
  };
  camadas["OpenStreetMap (ruas/rodovias)"].addTo(map);
  L.control.layers(camadas, null, { position: "topright", collapsed: true }).addTo(map);

  // Panes para controlar sobreposição: rotas < marcadores < rótulos
  map.createPane("rotas").style.zIndex = 410;
  map.createPane("rotaIndividual").style.zIndex = 420;
  map.createPane("armazens").style.zIndex = 450;
  map.createPane("rotulos").style.zIndex = 640;

  const iconeBase = L.divIcon({
    className: "base-icon", iconSize: [34, 34], iconAnchor: [17, 17],
    html: '<div><svg viewBox="0 0 24 24"><path d="M12 2l9 6v13h-6v-7H9v7H3V8z"/></svg></div>',
  });
  L.marker([base.lat, base.lon], { icon: iconeBase, pane: "rotulos", zIndexOffset: 1000, keyboard: false })
    .bindTooltip(`<b>${esc(base.nome)}</b><br><small>Ponto de partida das rotas</small>`, { className: "tt", direction: "top", offset: [0, -16] })
    .addTo(map);

  return map;
}

/** Camada com um circleMarker por ponto único. */
export class CamadaArmazens {
  constructor(map, onSelect) {
    this.map = map;
    this.onSelect = onSelect;
    this.grupo = L.featureGroup().addTo(map);
    this.marcadores = new Map();
    this.selecionado = null;
  }

  construir(features, corFn) {
    this.grupo.clearLayers();
    this.marcadores.clear();
    for (const f of features) {
      const p = f.properties;
      const raio = 5 + Math.min(7, Math.sqrt(p.cap_estatica_total_t / 1000) * 0.9);
      const m = L.circleMarker([p.lat, p.lon], {
        pane: "armazens", radius: raio, weight: 1.5, color: "#ffffff", fillColor: corFn(p), fillOpacity: 0.95,
      });
      m._raio = raio;
      m.bindTooltip(
        `<b>${esc(p.nome)}</b><br><small>${esc(p.municipio)} · ${p.n_cdas} CDA${p.n_cdas > 1 ? "s" : ""} · ${fmt.t(p.cap_estatica_total_t)}</small>`,
        { className: "tt", direction: "top", offset: [0, -raio] },
      );
      m.on("click", () => this.onSelect(p.id, { origem: "mapa" }));
      this.marcadores.set(p.id, m);
    }
  }

  filtrar(idsVisiveis) {
    for (const [id, m] of this.marcadores) {
      const deve = idsVisiveis.has(id) || id === this.selecionado;
      const esta = this.grupo.hasLayer(m);
      if (deve && !esta) this.grupo.addLayer(m);
      else if (!deve && esta) this.grupo.removeLayer(m);
    }
  }

  recolorir(features, corFn) {
    for (const f of features) this.marcadores.get(f.properties.id)?.setStyle({ fillColor: corFn(f.properties) });
  }

  destacar(id) {
    if (this.selecionado) {
      const ant = this.marcadores.get(this.selecionado);
      ant?.setStyle({ color: "#ffffff", weight: 1.5 }).setRadius(ant._raio);
    }
    this.selecionado = id;
    const m = id && this.marcadores.get(id);
    if (m) {
      if (!this.grupo.hasLayer(m)) this.grupo.addLayer(m);
      m.setStyle({ color: "#082a40", weight: 4 }).setRadius(m._raio + 4).bringToFront();
    }
  }

  limites(ids) {
    const b = L.latLngBounds([]);
    for (const id of ids) { const m = this.marcadores.get(id); if (m) b.extend(m.getLatLng()); }
    return b;
  }
}

/** HTML do painel de detalhes de um ponto consolidado. */
export function htmlDetalhe(p, { rotaIndividual, rotaMunicipio, cor }) {
  const cdas = p.cdas.map((c) => `
    <div class="cda">
      <div class="cda__top"><span>${esc(c.cda)}</span><span>${fmt.t(c.cap_estatica_t)}</span></div>
      <small>${esc(c.tipo ?? "–")} · ${esc(c.especie ?? "–")}${c.armazem && c.armazem !== p.nome ? ` · ${esc(c.armazem)}` : ""}</small>
      ${c.cnpj_cpf && c.cnpj_cpf !== p.cnpj_cpf ? `<small>CNPJ/CPF: ${esc(c.cnpj_cpf)}</small>` : ""}
      <small>Recepção ${fmt.th(c.cap_recepcao_th)} · Expedição ${fmt.th(c.cap_expedicao_th)}</small>
      ${c.dist_ponto_km > 1 ? `<small>⚠ Coordenada própria a ${fmt.km(c.dist_ponto_km)} do ponto: ${fmt.coord(c.lat)}, ${fmt.coord(c.lon)}</small>` : ""}
      ${c.situacao ? `<small>Situação: ${esc(c.situacao)}${c.data_ultima ? ` (${esc(c.data_ultima)})` : ""}</small>` : ""}
      ${c.observacoes ? `<small>Obs.: ${esc(c.observacoes)}</small>` : ""}
    </div>`).join("");

  const ri = rotaIndividual;
  const ordem = p.ordem_municipio && rotaMunicipio
    ? `Parada <b>${p.ordem_municipio}</b> de ${rotaMunicipio.n_pontos} no roteiro de ${esc(p.municipio)}` : "";

  return `
    <div class="detail__head">
      <span class="detail__muni"><i style="background:${cor}"></i>${esc(p.municipio)} – ${esc(p.uf)} · ${p.id}</span>
      <h3>${esc(p.nome)}</h3>
      <button class="icon-btn" data-acao="fechar" aria-label="Fechar detalhes">✕</button>
    </div>
    <div class="detail__body">
      <div class="detail__actions">
        <a class="btn btn--gmaps" href="${esc(p.google_maps)}" target="_blank" rel="noopener">Google Maps</a>
        <a class="btn btn--waze" href="${esc(p.waze)}" target="_blank" rel="noopener">Waze</a>
        <button class="btn btn--ghost btn--sm" data-acao="enquadrar">Rota desde Dourados</button>
        <button class="btn btn--ghost btn--sm" data-acao="roteiro">Roteiro do município</button>
      </div>
      ${p.alerta_localizacao ? `<div class="alert">⚠ Este ponto está a ${fmt.km(p.dist_centro_municipio_km)} dos demais armazéns de ${esc(p.municipio)} — a coordenada da planilha provavelmente está incorreta.</div>` : ""}
      ${p.alerta_coordenadas ? `<div class="alert">⚠ CDAs deste endereço têm coordenadas divergentes (até ${fmt.km(p.dispersao_cdas_km)}). Confirme a localização em campo.</div>` : ""}
      <div class="stats">
        <div class="stat stat--route"><b>${fmt.km(ri?.km)}</b><small>Desde Dourados</small></div>
        <div class="stat stat--route"><b>${fmt.tempo(ri?.min)}</b><small>Tempo estimado</small></div>
        <div class="stat"><b>${fmt.t(p.cap_estatica_total_t)}</b><small>Cap. estática total</small></div>
        <div class="stat"><b>${p.n_cdas}</b><small>CDA${p.n_cdas > 1 ? "s" : ""} vinculado${p.n_cdas > 1 ? "s" : ""}</small></div>
        <div class="stat"><b>${fmt.th(p.cap_recepcao_total_th)}</b><small>Recepção</small></div>
        <div class="stat"><b>${fmt.th(p.cap_expedicao_total_th)}</b><small>Expedição</small></div>
      </div>
      ${ri?.km_fora_estrada > 0.05 ? `<p class="hint">Inclui ${fmt.km(ri.km_fora_estrada)} estimados fora da malha viária mapeada (conexão ao ponto viário mais próximo).</p>` : ""}
      ${ordem ? `<p class="hint">${ordem}</p>` : ""}
      <dl class="kv">
        <dt>Endereço</dt><dd>${esc(p.endereco)}</dd>
        <dt>Coordenadas</dt><dd>${fmt.coord(p.lat)}, ${fmt.coord(p.lon)}</dd>
        <dt>Tipo</dt><dd>${esc(p.tipos.join(", ") || "–")}</dd>
        <dt>Espécie</dt><dd>${esc(p.especies.join(", ") || "–")}</dd>
        <dt>Entidade</dt><dd>${esc(p.entidade ?? "–")}</dd>
        <dt>Pessoa</dt><dd>${esc(p.pessoa ?? "–")}</dd>
        <dt>CNPJ/CPF</dt><dd>${p.cnpj_cpf ? esc(p.cnpj_cpf) : '<span class="muted">não informado</span>'}</dd>
        <dt>E-mail</dt><dd>${p.email ? p.email.split(", ").map((e) => `<a href="mailto:${esc(e)}">${esc(e)}</a>`).join("<br>") : "–"}</dd>
        <dt>Dist. da sede</dt><dd>${fmt.km(p.dist_sede_km)}</dd>
        <dt>Situação</dt><dd>${esc(p.situacao ?? "–")}</dd>
        <dt>Fiscal</dt><dd>${esc(p.fiscal ?? "–")}</dd>
        <dt>Equipe</dt><dd>${p.equipe_nome ? esc(p.equipe_nome) : '<span class="muted">não atribuída</span>'}</dd>
      </dl>
      <h4>CDAs vinculados (${p.n_cdas})</h4>
      ${cdas}
    </div>`;
}
