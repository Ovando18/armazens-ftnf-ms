// Rotas rodoviárias pré-calculadas (OSRM): roteiros por município e rota individual
import { decodePolyline, esc, fmt, corTexto } from "./utils.js";

/* global L */

const COR_INDIVIDUAL = "#082a40";

function setas(linha, cor, repetir = "140px") {
  if (!L.polylineDecorator) return null;
  return L.polylineDecorator(linha, {
    patterns: [{
      offset: "40px", repeat: repetir,
      symbol: L.Symbol.arrowHead({ pixelSize: 9, polygon: true, pathOptions: { pane: "rotas", stroke: false, fill: true, fillColor: cor, fillOpacity: 1 } }),
    }],
  });
}

function rotuloParada(latlng, n, cor) {
  return L.marker(latlng, {
    pane: "rotulos", interactive: false, keyboard: false,
    icon: L.divIcon({ className: "stop-label", iconSize: [22, 22], iconAnchor: [11, 26],
      html: `<div style="background:${cor};color:${corTexto(cor)}">${n}</div>` }),
  });
}

export class GerenciadorRotas {
  /**
   * @param {L.Map} map
   * @param {object} rotas conteúdo de data/rotas_dourados.json
   * @param {Map<string, object>} pontos id -> properties
   */
  constructor(map, rotas, pontos) {
    this.map = map;
    this.rotas = rotas;
    this.pontos = pontos;
    this.camadasMuni = new Map();   // muni -> { linhas: L.LayerGroup, setas: L.LayerGroup, bounds }
    this.ativos = new Set();
    this.comSetas = true;
    this.destaque = null;
    this.individual = L.layerGroup().addTo(map);
  }

  get municipios() { return this.rotas.municipios; }
  individualDe(id) { return this.rotas.individuais[id]; }

  _construirMunicipio(muni) {
    const r = this.rotas.municipios[muni];
    if (!r) return null;
    const linhas = L.featureGroup(), extras = L.layerGroup();
    for (const parada of r.paradas) {
      const pts = decodePolyline(parada.geometria);
      const tronco = parada.ordem === 1;
      const linha = L.polyline(pts, {
        pane: "rotas", color: r.cor, weight: tronco ? 3.5 : 4.5, opacity: tronco ? 0.75 : 0.95,
        dashArray: tronco ? "10 7" : null, lineJoin: "round",
      });
      linha.bindTooltip(
        `<b>${esc(muni)}</b> · ${tronco ? "Tronco Dourados → " : `Trecho ${parada.ordem - 1} → `}${parada.ordem}<br>` +
        `<small>${esc(parada.nome)}<br>${fmt.km(parada.trecho_km)} · ${fmt.tempo(parada.trecho_min)} — acumulado ${fmt.km(parada.acumulado_km)}</small>`,
        { className: "tt", sticky: true },
      );
      linhas.addLayer(linha);
      const s = setas(linha, r.cor);
      if (s) extras.addLayer(s);
      for (const c of parada.conectores) {
        linhas.addLayer(L.polyline(decodePolyline(c), { pane: "rotas", color: r.cor, weight: 2.5, opacity: 0.9, dashArray: "2 6" }));
      }
      const p = this.pontos.get(parada.id);
      if (p) extras.addLayer(rotuloParada([p.lat, p.lon], parada.ordem, r.cor));
    }
    const c = { linhas, extras, bounds: linhas.getBounds() };
    this.camadasMuni.set(muni, c);
    return c;
  }

  _camada(muni) { return this.camadasMuni.get(muni) ?? this._construirMunicipio(muni); }

  definirMunicipio(muni, ligado) {
    const c = this._camada(muni);
    if (!c) return;
    if (ligado) {
      this.ativos.add(muni);
      c.linhas.addTo(this.map);
      if (this.comSetas) c.extras.addTo(this.map);
    } else {
      this.ativos.delete(muni);
      c.linhas.remove();
      c.extras.remove();
    }
  }

  definirTodos(ligado) {
    for (const muni of Object.keys(this.rotas.municipios)) this.definirMunicipio(muni, ligado);
  }

  definirSetas(ligado) {
    this.comSetas = ligado;
    for (const muni of this.ativos) {
      const c = this.camadasMuni.get(muni);
      if (ligado) c.extras.addTo(this.map); else c.extras.remove();
    }
    if (this._indivSetas) (ligado ? this._indivSetas.addTo(this.individual) : this._indivSetas.remove());
  }

  /** Destaca o roteiro do município (linhas mais grossas, demais esmaecidas). */
  destacar(muni) {
    this.destaque = muni;
    for (const [m, c] of this.camadasMuni) {
      const foco = !muni || m === muni;
      c.linhas.eachLayer((l) => l.setStyle({ opacity: foco ? (l.options.dashArray === "10 7" ? 0.75 : 0.95) : 0.18 }));
      if (m === muni) c.linhas.bringToFront();
    }
  }

  enquadrarMunicipio(muni) {
    const c = this._camada(muni);
    if (c) this.map.fitBounds(c.bounds, { padding: [40, 40] });
  }

  /** Rota individual Dourados -> armazém. */
  mostrarIndividual(id, { enquadrar = false } = {}) {
    this.limparIndividual();
    const r = this.rotas.individuais[id];
    if (!r) return null;
    const pts = decodePolyline(r.geometria);
    const casing = L.polyline(pts, { pane: "rotaIndividual", color: "#ffffff", weight: 8, opacity: 0.9, interactive: false });
    const linha = L.polyline(pts, { pane: "rotaIndividual", color: COR_INDIVIDUAL, weight: 4.5, opacity: 1, dashArray: r.estimado ? "6 6" : null });
    linha.bindTooltip(`<b>Dourados → ${esc(this.pontos.get(id)?.nome ?? id)}</b><br><small>${fmt.km(r.km)} · ${fmt.tempo(r.min)}${r.estimado ? " (estimado)" : ""}</small>`, { className: "tt", sticky: true });
    this.individual.addLayer(casing).addLayer(linha);
    for (const c of r.conectores) {
      this.individual.addLayer(L.polyline(decodePolyline(c), { pane: "rotaIndividual", color: COR_INDIVIDUAL, weight: 3, dashArray: "2 6" }));
    }
    this._indivSetas = setas(linha, COR_INDIVIDUAL, "110px");
    if (this._indivSetas && this.comSetas) this.individual.addLayer(this._indivSetas);
    if (enquadrar) this.map.fitBounds(linha.getBounds(), { padding: [50, 50] });
    return r;
  }

  limparIndividual() {
    this.individual.clearLayers();
    this._indivSetas = null;
  }

  /** Linhas CSV do roteiro de um município. */
  csv(muni) {
    const r = this.rotas.municipios[muni];
    const lin = [["ordem", "id", "armazem", "municipio", "lat", "lon", "trecho_km", "trecho_min", "acumulado_km", "acumulado_min", "km_fora_estrada", "google_maps"]];
    lin.push([0, "BASE", this.rotas.base.nome, "Dourados", this.rotas.base.lat, this.rotas.base.lon, 0, 0, 0, 0, 0, ""]);
    for (const s of r.paradas) {
      const p = this.pontos.get(s.id);
      lin.push([s.ordem, s.id, s.nome, muni, p.lat, p.lon, s.trecho_km, s.trecho_min, s.acumulado_km, s.acumulado_min, s.km_fora_estrada, p.google_maps]);
    }
    return lin.map((l) => l.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(";")).join("\n");
  }
}
