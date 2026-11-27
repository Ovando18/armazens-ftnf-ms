#!/usr/bin/env python3
"""
Pré-processamento — Força Tarefa Nacional de Fiscalização
Armazéns da região sul de Mato Grosso do Sul.

Etapas
  1. Lê a aba `Armazéns` do Excel.
  2. Deduplica por Endereço normalizado (strip().upper()) -> 1 ponto por endereço.
  3. Valida coordenadas (dentro do retângulo envolvente de MS).
  4. Calcula, via OSRM, as rotas rodoviárias reais:
       a) Dourados -> cada armazém (rota individual);
       b) por município: Dourados -> 1º ponto (tronco) + sequência otimizada
          (vizinho mais próximo + 2-opt sobre a matriz de distâncias rodoviárias).
     Pontos sem via mapeada são conectados ao ponto viário mais próximo
     (snap do OSRM) com um trecho "fora de estrada" estimado.
  5. Grava data/armazens_unicos.json (GeoJSON) e data/rotas_dourados.json.

Uso
  python scripts/processar_dados.py [--excel ARQ] [--sem-rotas] [--osrm URL]

As respostas do OSRM ficam em cache em scripts/.cache_osrm/ (reexecução rápida).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import requests

RAIZ = Path(__file__).resolve().parent.parent
DATA = RAIZ / "data"
CACHE = Path(__file__).resolve().parent / ".cache_osrm"

EXCEL_PADRAO = DATA / "Armazéns região sul MS.xlsx"
ABA = "Armazéns"
OSRM_PADRAO = "https://router.project-osrm.org"

BASE = {"nome": "Base Operacional — Dourados/MS", "lat": -22.2231, "lon": -54.8120}

# Retângulo envolvente de Mato Grosso do Sul (com pequena folga)
MS_BBOX = {"lat_min": -24.10, "lat_max": -17.10, "lon_min": -58.20, "lon_max": -50.90}

COLUNAS = [
    "UF", "Município", "Nº do CDA", "Armazém", "CNPJ/CPF", "Tipo de armazém", "Espécie", "Entidade",
    "Pessoa", "Capacidade estática (t)", "Capacidade de recepção (t/h)",
    "Capacidade de expedição (t/h)", "Endereço", "E-mail", "Latitude", "Longitude",
    "Distância da sede do município (km)", "Google Maps", "Fiscal responsável",
    "Situação da fiscalização", "Data da última fiscalização", "Observações",
]

SNAP_LIMIAR_M = 50          # acima disso, desenha/contabiliza o conector fora de estrada
FATOR_TORTUOSIDADE = 1.3    # distância real estimada = reta * fator
VEL_FORA_ESTRADA_KMH = 20   # velocidade em estrada de terra / interna de fazenda
ALERTA_DISPERSAO_KM = 1.0   # CDAs do mesmo endereço com coordenadas mais distantes que isso
ALERTA_OUTLIER_KM = 100     # ponto distante da mediana dos pontos do seu município (provável erro)

# Paleta de 18 cores distintas (uma por município / equipe)
PALETA = [
    "#e6194b", "#3cb44b", "#4363d8", "#f58231", "#911eb4", "#42d4f4", "#f032e6",
    "#9a6324", "#469990", "#800000", "#808000", "#000075", "#bfef45", "#fabed4",
    "#dcbeff", "#aaffc3", "#ffd8b1", "#a9a9a9",
]


# ---------------------------------------------------------------- utilidades
def limpa(v):
    """Converte NaN/strings vazias em None e remove espaços."""
    if v is None:
        return None
    if isinstance(v, float) and math.isnan(v):
        return None
    if isinstance(v, str):
        v = v.strip()
        return v or None
    if hasattr(v, "item"):  # numpy -> python
        v = v.item()
    if isinstance(v, (pd.Timestamp, datetime)):
        return v.strftime("%Y-%m-%d")
    return v


def mascara_doc(v):
    """LGPD: CNPJ é mantido; CPF (11 dígitos) é mascarado no padrão do Portal da
    Transparência -> ***.123.456-** (apenas os 6 dígitos centrais visíveis)."""
    v = limpa(v)
    if v is None:
        return None
    d = "".join(ch for ch in str(v) if ch.isdigit())
    if len(d) == 11:
        return f"***.{d[3:6]}.{d[6:9]}-**"
    if len(d) == 14:
        return f"{d[:2]}.{d[2:5]}.{d[5:8]}/{d[8:12]}-{d[12:]}"
    return str(v)


def num(v, padrao=0):
    v = limpa(v)
    try:
        return float(v) if v is not None else padrao
    except (TypeError, ValueError):
        return padrao


def slug(txt: str) -> str:
    t = unicodedata.normalize("NFKD", txt).encode("ascii", "ignore").decode()
    return "".join(c if c.isalnum() else "-" for c in t.lower()).strip("-")


def haversine_km(lat1, lon1, lat2, lon2):
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def coord_valida(lat, lon):
    return (
        lat is not None and lon is not None
        and MS_BBOX["lat_min"] <= lat <= MS_BBOX["lat_max"]
        and MS_BBOX["lon_min"] <= lon <= MS_BBOX["lon_max"]
    )


# ---- simplificação (Douglas-Peucker) e codificação polyline (precisão 5)
def _dist_ponto_seg(p, a, b):
    (y, x), (y1, x1), (y2, x2) = p, a, b
    dx, dy = x2 - x1, y2 - y1
    if dx == dy == 0:
        return math.hypot(x - x1, y - y1)
    t = max(0, min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
    return math.hypot(x - (x1 + t * dx), y - (y1 + t * dy))


def simplifica(pts, tol=0.00008):
    """Douglas-Peucker iterativo. pts = [(lat, lon), ...]. tol em graus (~9 m)."""
    if len(pts) < 3:
        return pts
    manter = [False] * len(pts)
    manter[0] = manter[-1] = True
    pilha = [(0, len(pts) - 1)]
    while pilha:
        i, j = pilha.pop()
        dmax, idx = 0.0, -1
        for k in range(i + 1, j):
            d = _dist_ponto_seg(pts[k], pts[i], pts[j])
            if d > dmax:
                dmax, idx = d, k
        if dmax > tol:
            manter[idx] = True
            pilha += [(i, idx), (idx, j)]
    return [p for p, m in zip(pts, manter) if m]


def codifica_polyline(pts, precisao=5):
    fator = 10 ** precisao
    saida, plat, plon = [], 0, 0
    for lat, lon in pts:
        ilat, ilon = round(lat * fator), round(lon * fator)
        for d in (ilat - plat, ilon - plon):
            d = ~(d << 1) if d < 0 else d << 1
            while d >= 0x20:
                saida.append(chr((0x20 | (d & 0x1F)) + 63))
                d >>= 5
            saida.append(chr(d + 63))
        plat, plon = ilat, ilon
    return "".join(saida)


# ----------------------------------------------------------- 1. dados/dedup
def carregar_planilha(caminho: Path) -> pd.DataFrame:
    df = pd.read_excel(caminho, sheet_name=ABA)
    faltando = [c for c in COLUNAS if c not in df.columns]
    if faltando:
        sys.exit(f"ERRO: colunas ausentes na planilha: {faltando}")
    df = df[COLUNAS].copy()
    df["_chave"] = df["Endereço"].astype(str).str.strip().str.upper()
    return df


def consolidar(df: pd.DataFrame):
    pontos, problemas = [], []
    municipios = sorted(df["Município"].dropna().unique(), key=lambda s: slug(s))
    cor_muni = {m: PALETA[i % len(PALETA)] for i, m in enumerate(municipios)}

    for chave, g in df.groupby("_chave", sort=False):
        g = g.reset_index(drop=True)
        nomeadas = g[g["Armazém"].notna() & (g["Armazém"].astype(str).str.strip() != "")]
        principal = nomeadas.iloc[0] if len(nomeadas) else g.iloc[0]
        nome = (limpa(principal["Armazém"]) if len(nomeadas)
                else f"Armazém não identificado - {limpa(principal['Nº do CDA'])}")

        lat, lon = num(principal["Latitude"], None), num(principal["Longitude"], None)
        if not coord_valida(lat, lon):  # tenta outra linha do grupo com coordenada válida
            for _, r in g.iterrows():
                la, lo = num(r["Latitude"], None), num(r["Longitude"], None)
                if coord_valida(la, lo):
                    lat, lon = la, lo
                    break
        if not coord_valida(lat, lon):
            problemas.append({"endereco": chave, "motivo": "coordenada inválida/fora de MS"})
            continue

        cdas = []
        for _, r in g.iterrows():
            la, lo = num(r["Latitude"], None), num(r["Longitude"], None)
            cdas.append({
                "cda": limpa(r["Nº do CDA"]),
                "armazem": limpa(r["Armazém"]),
                "cnpj_cpf": mascara_doc(r["CNPJ/CPF"]),
                "tipo": limpa(r["Tipo de armazém"]),
                "especie": limpa(r["Espécie"]),
                "cap_estatica_t": num(r["Capacidade estática (t)"]),
                "cap_recepcao_th": num(r["Capacidade de recepção (t/h)"]),
                "cap_expedicao_th": num(r["Capacidade de expedição (t/h)"]),
                "lat": la, "lon": lo,
                "dist_ponto_km": round(haversine_km(lat, lon, la, lo), 2) if coord_valida(la, lo) else None,
                "fiscal": limpa(r["Fiscal responsável"]),
                "situacao": limpa(r["Situação da fiscalização"]),
                "data_ultima": limpa(r["Data da última fiscalização"]),
                "observacoes": limpa(r["Observações"]),
            })
        dispersao = max((c["dist_ponto_km"] or 0) for c in cdas)

        def unicos(col):
            return sorted({str(limpa(v)) for v in g[col] if limpa(v) is not None})

        situacoes = unicos("Situação da fiscalização")
        pontos.append({
            "nome": nome,
            "municipio": limpa(principal["Município"]),
            "uf": limpa(principal["UF"]),
            "endereco": limpa(principal["Endereço"]),
            "endereco_chave": chave,
            "lat": round(lat, 6), "lon": round(lon, 6),
            "google_maps": limpa(principal["Google Maps"]) or f"https://www.google.com/maps?q={lat},{lon}",
            "waze": f"https://waze.com/ul?ll={lat},{lon}&navigate=yes",
            "email": ", ".join(unicos("E-mail")) or None,
            "entidade": ", ".join(unicos("Entidade")) or None,
            "pessoa": ", ".join(unicos("Pessoa")) or None,
            "cnpj_cpf": ", ".join(sorted({mascara_doc(v) for v in g["CNPJ/CPF"] if limpa(v)})) or None,
            "tipos": unicos("Tipo de armazém"),
            "especies": unicos("Espécie"),
            "n_cdas": len(cdas),
            "cap_estatica_total_t": sum(c["cap_estatica_t"] for c in cdas),
            "cap_recepcao_total_th": sum(c["cap_recepcao_th"] for c in cdas),
            "cap_expedicao_total_th": sum(c["cap_expedicao_th"] for c in cdas),
            "dist_sede_km": num(principal["Distância da sede do município (km)"], None),
            "situacao": situacoes[0] if len(situacoes) == 1 else ("Mista" if situacoes else None),
            "fiscal": ", ".join(unicos("Fiscal responsável")) or None,
            "data_ultima": max(unicos("Data da última fiscalização"), default=None),
            "alerta_coordenadas": dispersao > ALERTA_DISPERSAO_KM,
            "dispersao_cdas_km": round(dispersao, 2),
            "cor_municipio": cor_muni[limpa(principal["Município"])],
            # ---- Etapa 2 (divisão em 18 equipes) ----
            "equipe_id": None,
            "equipe_nome": None,
            # preenchidos pela roteirização
            "dourados_km": None, "dourados_min": None, "ordem_municipio": None,
            "cdas": cdas,
        })

    # Pontos atípicos: muito distantes da mediana dos demais pontos do município
    from statistics import median
    por_muni = {}
    for p in pontos:
        por_muni.setdefault(p["municipio"], []).append(p)
    for ps in por_muni.values():
        mlat, mlon = median(p["lat"] for p in ps), median(p["lon"] for p in ps)
        for p in ps:
            d = haversine_km(mlat, mlon, p["lat"], p["lon"])
            p["alerta_localizacao"] = d > ALERTA_OUTLIER_KM
            p["dist_centro_municipio_km"] = round(d, 1)

    pontos.sort(key=lambda p: (slug(p["municipio"]), slug(p["nome"])))
    for i, p in enumerate(pontos, 1):
        p["id"] = f"P{i:03d}"
    return pontos, problemas, cor_muni


# ------------------------------------------------------------------ 2. OSRM
class OSRM:
    def __init__(self, base_url: str, pausa=0.35):
        self.base = base_url.rstrip("/")
        self.pausa = pausa
        self.s = requests.Session()
        self.s.headers["User-Agent"] = "armazens-sul-ms-preprocessor/1.0"
        CACHE.mkdir(parents=True, exist_ok=True)
        self.chamadas = self.cache_hits = 0

    def _get(self, servico, coords, params):
        c = ";".join(f"{lon:.6f},{lat:.6f}" for lat, lon in coords)
        url = f"{self.base}/{servico}/v1/driving/{c}"
        chave = hashlib.sha1((url + json.dumps(params, sort_keys=True)).encode()).hexdigest()
        arq = CACHE / f"{chave}.json"
        if arq.exists():
            self.cache_hits += 1
            return json.loads(arq.read_text())
        for tentativa in range(5):
            try:
                time.sleep(self.pausa)
                r = self.s.get(url, params=params, timeout=60)
                self.chamadas += 1
                if r.status_code == 429 or r.status_code >= 500:
                    raise requests.HTTPError(f"HTTP {r.status_code}")
                js = r.json()
                if js.get("code") in ("Ok", "NoRoute", "NoSegment"):
                    if js["code"] == "Ok":
                        arq.write_text(json.dumps(js))
                    return js
                raise requests.HTTPError(f"OSRM {js.get('code')}: {js.get('message')}")
            except (requests.RequestException, ValueError) as e:
                espera = 2 ** tentativa
                print(f"   ! falha OSRM ({e}); nova tentativa em {espera}s", file=sys.stderr)
                time.sleep(espera)
        raise RuntimeError(f"OSRM indisponível para {servico}")

    def tabela(self, coords, lote=90):
        """Matriz de distâncias (m) e durações (s), montada em blocos (limite do servidor público)."""
        n = len(coords)
        D = [[0.0] * n for _ in range(n)]
        T = [[0.0] * n for _ in range(n)]
        idx = list(range(n))
        blocos = [idx[i:i + lote // 2] for i in range(0, n, lote // 2)] if n > lote else [idx]
        for src in blocos:
            for dst in blocos:
                sub = sorted(set(src) | set(dst))
                pos = {g: i for i, g in enumerate(sub)}
                js = self._get("table", [coords[k] for k in sub], {
                    "annotations": "distance,duration",
                    "sources": ";".join(str(pos[k]) for k in src),
                    "destinations": ";".join(str(pos[k]) for k in dst),
                })
                for a, i in enumerate(src):
                    for b, j in enumerate(dst):
                        d = js["distances"][a][b] if js.get("distances") else None
                        t = js["durations"][a][b] if js.get("durations") else None
                        if d is None:  # sem ligação: estimativa geométrica
                            d = haversine_km(*coords[i], *coords[j]) * 1000 * FATOR_TORTUOSIDADE
                            t = d / (VEL_FORA_ESTRADA_KMH / 3.6)
                        D[i][j], T[i][j] = d, t
        return D, T

    def rota(self, coords):
        return self._get("route", coords, {
            "overview": "full", "geometries": "geojson", "steps": "true",
            "continue_straight": "false",
        })


def _trecho(osrm: OSRM, a, b):
    """Calcula um trecho a->b com fallback para pontos sem via mapeada."""
    js = None
    try:
        js = osrm.rota([a, b])
    except RuntimeError:
        pass
    if js and js.get("code") == "Ok":
        rt = js["routes"][0]
        leg = rt["legs"][0]
        geo = [(lat, lon) for lon, lat in rt["geometry"]["coordinates"]]
        return _monta_trecho(a, b, geo, leg["distance"], leg["duration"], js["waypoints"])
    # Fallback total: segmento estimado
    d = haversine_km(*a, *b) * 1000 * FATOR_TORTUOSIDADE
    return {
        "geometria": codifica_polyline([a, b]), "km": round(d / 1000, 2),
        "min": round(d / (VEL_FORA_ESTRADA_KMH / 3.6) / 60, 1),
        "estimado": True, "conectores": [],
    }


def _monta_trecho(a, b, geo, dist_m, dur_s, waypoints, conectar_inicio=True):
    conectores, extra_m = [], 0.0
    wa, wb = waypoints[0], waypoints[-1]
    # Conector inicial (ponto real -> via mais próxima)
    if conectar_inicio and wa.get("distance", 0) > SNAP_LIMIAR_M:
        s = (wa["location"][1], wa["location"][0])
        conectores.append(codifica_polyline([a, s]))
        extra_m += wa["distance"] * FATOR_TORTUOSIDADE
    # Conector final (via mais próxima -> armazém)
    if wb.get("distance", 0) > SNAP_LIMIAR_M:
        s = (wb["location"][1], wb["location"][0])
        conectores.append(codifica_polyline([s, b]))
        extra_m += wb["distance"] * FATOR_TORTUOSIDADE
    extra_s = extra_m / (VEL_FORA_ESTRADA_KMH / 3.6)
    return {
        "geometria": codifica_polyline(simplifica(geo)),
        "km": round((dist_m + extra_m) / 1000, 2),
        "min": round((dur_s + extra_s) / 60, 1),
        "km_viario": round(dist_m / 1000, 2),
        "km_fora_estrada": round(extra_m / 1000, 2),
        "snap_destino_m": round(wb.get("distance", 0), 1),
        "estimado": False,
        "conectores": conectores,
    }


def _rota_multipontos(osrm: OSRM, seq_coords):
    """Uma única requisição com todos os waypoints; geometria separada por perna via steps."""
    js = osrm.rota(seq_coords)
    if js.get("code") != "Ok":
        return None
    rt, wps = js["routes"][0], js["waypoints"]
    pernas = []
    for i, leg in enumerate(rt["legs"]):
        geo = []
        for st in leg["steps"]:
            pts = [(lat, lon) for lon, lat in st["geometry"]["coordinates"]]
            geo += pts if not geo else pts[1:]
        # pernas internas: conector de saída já foi desenhado na chegada da perna anterior
        pernas.append(_monta_trecho(seq_coords[i], seq_coords[i + 1], geo or [seq_coords[i], seq_coords[i + 1]],
                                    leg["distance"], leg["duration"], [wps[i], wps[i + 1]],
                                    conectar_inicio=(i == 0)))
        if i > 0 and wps[i].get("distance", 0) > SNAP_LIMIAR_M:
            # custo de sair do armazém de volta à via
            extra = wps[i]["distance"] * FATOR_TORTUOSIDADE
            pernas[-1]["km"] = round(pernas[-1]["km"] + extra / 1000, 2)
            pernas[-1]["km_fora_estrada"] = round(pernas[-1]["km_fora_estrada"] + extra / 1000, 2)
            pernas[-1]["min"] = round(pernas[-1]["min"] + extra / (VEL_FORA_ESTRADA_KMH / 3.6) / 60, 1)
    return pernas


# --------------------------------------------------------- 3. otimização TSP
def tsp_caminho_aberto(D):
    """Caminho aberto partindo do nó 0 (Dourados): vizinho mais próximo + 2-opt."""
    n = len(D)
    if n <= 2:
        return list(range(n))
    rota, livres = [0], set(range(1, n))
    while livres:
        u = rota[-1]
        v = min(livres, key=lambda j: D[u][j])
        rota.append(v)
        livres.remove(v)

    def custo(r):
        return sum(D[r[k]][r[k + 1]] for k in range(len(r) - 1))

    melhor = custo(rota)
    melhorou = True
    while melhorou:
        melhorou = False
        for i in range(1, n - 1):
            for k in range(i + 1, n):
                nova = rota[:i] + rota[i:k + 1][::-1] + rota[k + 1:]
                c = custo(nova)  # custo completo: a matriz é assimétrica (vias de mão única)
                if c + 1e-6 < melhor:
                    rota, melhor, melhorou = nova, c, True
    return rota


# ------------------------------------------------------------- 4. roteirizar
def roteirizar(pontos, cor_muni, osrm: OSRM):
    base = (BASE["lat"], BASE["lon"])
    individuais, municipios = {}, {}

    print(f"→ Rotas individuais Dourados → armazém ({len(pontos)})")
    for i, p in enumerate(pontos, 1):
        t = _trecho(osrm, base, (p["lat"], p["lon"]))
        individuais[p["id"]] = t
        p["dourados_km"], p["dourados_min"] = t["km"], t["min"]
        if i % 25 == 0 or i == len(pontos):
            print(f"   {i}/{len(pontos)}  (requisições: {osrm.chamadas}, cache: {osrm.cache_hits})")

    por_muni = {}
    for p in pontos:
        por_muni.setdefault(p["municipio"], []).append(p)

    print(f"→ Rotas otimizadas por município ({len(por_muni)})")
    for muni, pts in sorted(por_muni.items(), key=lambda kv: slug(kv[0])):
        coords = [base] + [(p["lat"], p["lon"]) for p in pts]
        D, _ = osrm.tabela(coords)
        ordem = tsp_caminho_aberto(D)
        seq = [pts[k - 1] for k in ordem[1:]]
        seq_coords = [base] + [(p["lat"], p["lon"]) for p in seq]

        pernas = None
        try:
            pernas = _rota_multipontos(osrm, seq_coords)
        except RuntimeError:
            pass
        if not pernas:  # fallback perna a perna
            pernas = [_trecho(osrm, seq_coords[i], seq_coords[i + 1]) for i in range(len(seq))]

        acum_km = acum_min = 0.0
        paradas = []
        for k, (p, leg) in enumerate(zip(seq, pernas), 1):
            acum_km += leg["km"]
            acum_min += leg["min"]
            p["ordem_municipio"] = k
            paradas.append({
                "ordem": k, "id": p["id"], "nome": p["nome"],
                "trecho_km": leg["km"], "trecho_min": leg["min"],
                "acumulado_km": round(acum_km, 2), "acumulado_min": round(acum_min, 1),
                "geometria": leg["geometria"], "conectores": leg["conectores"],
                "estimado": leg.get("estimado", False),
                "km_fora_estrada": leg.get("km_fora_estrada", 0),
            })
        tronco = paradas[0]
        retorno_km = round(D[ordem[-1]][0] / 1000, 2)
        municipios[muni] = {
            "municipio": muni,
            "cor": cor_muni[muni],
            "n_pontos": len(seq),
            "tronco_km": tronco["trecho_km"], "tronco_min": tronco["trecho_min"],
            "interno_km": round(acum_km - tronco["trecho_km"], 2),
            "total_km": round(acum_km, 2), "total_min": round(acum_min, 1),
            "retorno_dourados_km": retorno_km,
            "algoritmo": "vizinho_mais_proximo+2opt (matriz OSRM de distâncias rodoviárias)",
            "paradas": paradas,
        }
        print(f"   {muni:<20} {len(seq):>3} pts  {acum_km:>8.1f} km  {acum_min/60:>5.1f} h")
    return individuais, municipios


# ------------------------------------------------------------------ 5. saída
def validar(pontos, df, rotas):
    erros = []
    if len({p["id"] for p in pontos}) != len(pontos):
        erros.append("IDs duplicados")
    if sum(p["n_cdas"] for p in pontos) != len(df):
        erros.append(f"Soma de CDAs ({sum(p['n_cdas'] for p in pontos)}) ≠ linhas ({len(df)})")
    if len({p['endereco_chave'] for p in pontos}) != len(pontos):
        erros.append("Endereços duplicados após consolidação")
    for p in pontos:
        if not coord_valida(p["lat"], p["lon"]):
            erros.append(f"{p['id']} fora de MS")
        if rotas and p["id"] not in rotas["individuais"]:
            erros.append(f"{p['id']} sem rota individual")
    cap_planilha = float(df["Capacidade estática (t)"].fillna(0).sum())
    cap_pontos = sum(p["cap_estatica_total_t"] for p in pontos)
    if abs(cap_planilha - cap_pontos) > 0.5:
        erros.append(f"Capacidade divergente: {cap_planilha} vs {cap_pontos}")
    return erros


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--excel", type=Path, default=EXCEL_PADRAO)
    ap.add_argument("--osrm", default=OSRM_PADRAO)
    ap.add_argument("--sem-rotas", action="store_true", help="gera apenas armazens_unicos.json")
    a = ap.parse_args()

    print(f"→ Lendo {a.excel.name} / aba '{ABA}'")
    df = carregar_planilha(a.excel)
    pontos, problemas, cor_muni = consolidar(df)
    print(f"   {len(df)} linhas (CDAs) → {len(pontos)} pontos únicos em {len(cor_muni)} municípios")
    for pr in problemas:
        print(f"   ! descartado: {pr}")
    alertas = [p for p in pontos if p["alerta_coordenadas"]]
    print(f"   {len(alertas)} endereços com CDAs a mais de {ALERTA_DISPERSAO_KM} km entre si (alerta)")
    for p in pontos:
        if p["alerta_localizacao"]:
            print(f"   ! {p['id']} {p['nome']} ({p['municipio']}): a {p['dist_centro_municipio_km']} km dos demais "
                  f"pontos do município — coordenada provavelmente incorreta na planilha")

    rotas = None
    if not a.sem_rotas:
        osrm = OSRM(a.osrm)
        individuais, municipios = roteirizar(pontos, cor_muni, osrm)
        rotas = {
            "gerado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "fonte": f"OSRM ({a.osrm}) — perfil driving, dados OpenStreetMap",
            "codificacao": "Google encoded polyline, precisão 5 ([lat, lon])",
            "base": BASE,
            "parametros": {
                "snap_limiar_m": SNAP_LIMIAR_M, "fator_tortuosidade": FATOR_TORTUOSIDADE,
                "vel_fora_estrada_kmh": VEL_FORA_ESTRADA_KMH,
            },
            "individuais": individuais,
            "municipios": municipios,
        }

    erros = validar(pontos, df, rotas)
    if erros:
        for e in erros:
            print(f"   ✗ {e}", file=sys.stderr)
        sys.exit(1)

    muni_resumo = {}
    for p in pontos:
        m = muni_resumo.setdefault(p["municipio"], {"municipio": p["municipio"], "cor": p["cor_municipio"],
                                                    "n_pontos": 0, "n_cdas": 0, "cap_estatica_total_t": 0})
        m["n_pontos"] += 1
        m["n_cdas"] += p["n_cdas"]
        m["cap_estatica_total_t"] += p["cap_estatica_total_t"]

    geojson = {
        "type": "FeatureCollection",
        "metadata": {
            "titulo": "Armazéns — Região Sul de MS (Força Tarefa Nacional de Fiscalização)",
            "gerado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "fonte": a.excel.name,
            "regra_dedup": "1 ponto por Endereço normalizado (strip().upper())",
            "total_pontos": len(pontos),
            "total_cdas": int(sum(p["n_cdas"] for p in pontos)),
            "total_municipios": len(muni_resumo),
            "cap_estatica_total_t": sum(p["cap_estatica_total_t"] for p in pontos),
            "pontos_com_alerta_coordenadas": len(alertas),
            "pontos_com_alerta_localizacao": [p["id"] for p in pontos if p["alerta_localizacao"]],
            "base": BASE,
            "municipios": sorted(muni_resumo.values(), key=lambda m: slug(m["municipio"])),
        },
        "features": [
            {
                "type": "Feature",
                "id": p["id"],
                "geometry": {"type": "Point", "coordinates": [p["lon"], p["lat"]]},
                "properties": p,
            }
            for p in pontos
        ],
    }
    DATA.mkdir(exist_ok=True)
    (DATA / "armazens_unicos.json").write_text(json.dumps(geojson, ensure_ascii=False, indent=1))
    print(f"✓ data/armazens_unicos.json  ({(DATA / 'armazens_unicos.json').stat().st_size/1024:.0f} KB)")
    if rotas:
        (DATA / "rotas_dourados.json").write_text(json.dumps(rotas, ensure_ascii=False, separators=(",", ":")))
        print(f"✓ data/rotas_dourados.json   ({(DATA / 'rotas_dourados.json').stat().st_size/1024:.0f} KB)")
    print("✓ Validação OK")


if __name__ == "__main__":
    main()
