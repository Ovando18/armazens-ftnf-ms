# Armazéns · Região Sul de MS — Força Tarefa Nacional de Fiscalização

Mapa interativo (100% estático, pronto para **GitHub Pages / Vercel / Netlify**) dos armazéns
da região sul de Mato Grosso do Sul, com **rotas rodoviárias reais** pré-calculadas a partir da
base operacional em **Dourados/MS**.

| Indicador | Valor |
|---|---|
| Linhas da planilha (CDAs) | 467 |
| Pontos únicos no mapa (endereços) | 327 |
| Municípios | 18 |
| Capacidade estática total | 8.112.442 t |

## Estrutura

```
├── index.html                 # interface (Leaflet)
├── css/style.css
├── js/
│   ├── app.js                 # orquestração: estado, filtros, dashboard, abas
│   ├── map.js                 # mapa base, camadas, marcadores, painel de detalhes
│   ├── routes.js              # rotas por município, rota individual, setas, CSV
│   ├── equipes.js             # Etapa 2: divisão em 18 equipes
│   └── utils.js               # formatação, decodificação de polyline
├── data/
│   ├── Armazéns região sul MS.xlsx   # fonte (aba "Armazéns")
│   ├── armazens_unicos.json   # GeoJSON gerado (327 features)
│   ├── rotas_dourados.json    # rotas OSRM pré-calculadas
│   └── equipes.json           # cadastro das 18 equipes + atribuições (Etapa 2)
├── scripts/processar_dados.py # pré-processamento (dedup + roteirização)
├── vendor/                    # Leaflet 1.9.4 + leaflet-polylinedecorator 1.6.0 (sem CDN)
└── requirements.txt
```

## Executar localmente

```bash
python -m http.server 8000
```

Abra <http://localhost:8000>. É necessário um servidor HTTP porque os navegadores bloqueiam
`fetch()` em `file://`.

## Publicar no GitHub Pages

1. Suba a pasta para um repositório.
2. Em **Settings → Pages**, escolha *Deploy from a branch* → `main` / `(root)`.
3. O arquivo `.nojekyll` já está incluído. Em Vercel/Netlify, publique a raiz sem nenhum comando de build.

## Regenerar os dados

```bash
pip install -r requirements.txt
python scripts/processar_dados.py                 # dedup + rotas (OSRM público)
python scripts/processar_dados.py --sem-rotas     # apenas armazens_unicos.json
python scripts/processar_dados.py --osrm http://localhost:5000   # OSRM próprio
```

As respostas do OSRM ficam em cache em `scripts/.cache_osrm/`, então reexecuções são instantâneas.
A primeira execução faz cerca de 350 requisições, com pausa de 0,35 s entre elas, para respeitar o servidor público.

### Regras de tratamento

* **Deduplicação:** os registros são agrupados por `Endereço.strip().upper()`, gerando 1 ponto por endereço.
* **Nome principal:** vem da linha com `Armazém` preenchido. Se nenhuma linha tiver, o nome é `Armazém não identificado - <Nº do CDA>` (8 casos).
* **Consolidação:** cada ponto lista todos os CDAs, com tipo, espécie e capacidades individuais, e traz as capacidades estática, de recepção e de expedição somadas.
* **CNPJ/CPF (LGPD):** o CNPJ é publicado completo. O CPF de pessoa física é mascarado no padrão do Portal da Transparência (`***.123.456-**`), tanto pelo script (no JSON) quanto na planilha versionada. A planilha com documentos completos não deve ser commitada, porque o repositório é público.
* **Validação:** coordenadas dentro do retângulo de MS. O script também confere que a soma de CDAs é 467, que a capacidade bate com a planilha e que todo ponto tem rota.
* **Alertas de qualidade dos dados** (exibidos no painel):
  * `alerta_coordenadas`: CDAs do mesmo endereço com coordenadas a mais de 1 km entre si (9 endereços). O mapa usa a coordenada da linha principal.
  * `alerta_localizacao`: ponto a mais de 100 km dos demais pontos do seu município, ou seja, coordenada provavelmente incorreta na planilha:
    * **P004** GENEALL – Armazéns Gerais (Angélica): coordenada perto de Ponta Porã;
    * **P084** José Valentin Venturini (Dourados): endereço urbano, mas coordenada perto de Miranda.

### Roteirização

* **Base:** Dourados/MS (−22,2231; −54,8120).
* **Rota individual:** Dourados → cada armazém, via OSRM `route` (perfil *driving*).
* **Roteiro por município:**
  1. Monta a matriz OSRM `table` de distâncias rodoviárias.
  2. Monta o caminho aberto saindo de Dourados por **vizinho mais próximo**.
  3. Refina a ordem com **2-opt**, usando o custo completo, porque a matriz é assimétrica.
  4. Traça a rota final com OSRM `route` multiponto e separa a geometria por trecho.
* **Fallback para áreas rurais:** quando o armazém está a mais de 50 m da via mapeada, o OSRM o liga ao ponto viário mais próximo (*snap*). O trecho restante é desenhado pontilhado e entra na conta como distância em linha reta × 1,3, a 20 km/h. Se não houver rota alguma, o trecho inteiro é estimado e marcado com `estimado: true`.
* **Formato:** as geometrias são simplificadas (Douglas-Peucker, ~9 m) e codificadas como *Google encoded polyline* (precisão 5).

## Funcionalidades

* **Camadas de mapa:** OpenStreetMap, Satélite (Esri World Imagery) e CartoDB Positron.
* **Marcadores:** cor por município, situação de fiscalização ou equipe; o tamanho é proporcional à capacidade.
* **Painel de detalhes:** endereço, coordenadas, CDAs com capacidades, tipo, espécie, entidade, pessoa, e-mail, distância até a sede, distância e tempo desde Dourados, botões de Google Maps e Waze, e link direto (`#P123`).
* **Busca:** por nome, CDA ou endereço, sem diferenciar acentos.
* **Filtros:** município (com contagem e capacidade), tipo, espécie e entidade. O dashboard acompanha os filtros.
* **Rotas:** liga e desliga por município ou todas de uma vez; tronco tracejado; setas de direção; numeração das paradas; tabela sequencial (ordem, trecho, acumulado); exportação em CSV.

## Etapa 2 — 18 equipes

* Cada feature já tem `equipe_id` e `equipe_nome`, ambos `null` por enquanto.
* `js/equipes.js` reúne o cadastro, as cores, as estratégias de distribuição, o resumo e a exportação. As estratégias atuais são:
  * **1 equipe por município**;
  * **Balancear por carga:** varredura angular a partir de Dourados, com pesos para visita, CDAs extras e horas de deslocamento.
* Para oficializar uma distribuição, gere-a na aba **Equipes**, clique em *Exportar distribuição* e salve o arquivo como `data/equipes.json`. Ele é carregado automaticamente.
* Próximos passos sugeridos:
  * roteiro por equipe, reaproveitando `tsp_caminho_aberto()` do script com os pontos de cada equipe;
  * VRP com limite de jornada diária.

## Créditos

* Rotas: [OSRM](https://project-osrm.org/) sobre dados © [OpenStreetMap](https://www.openstreetmap.org/copyright).
* Imagens de satélite: Esri.
