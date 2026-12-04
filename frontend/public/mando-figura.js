/* Misma figura que el centro de mando del notebook (Plotly, 1180×1120). */
(function () {
  const INK = "#0f172a";
  const MUTED = "#64748b";
  const GRID = "rgba(100,116,139,.16)";
  const BG = "#f8fafc";
  const CARD = "#ffffff";
  const LINE = "rgba(148,163,184,.45)";
  const AMBER = "#b45309";
  const FUENTE_COLOR = { usgs: "#0284c7", ign: "#0f766e", emsc: "#d97706" };
  const MES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
  const FUENTE = "Segoe UI, system-ui, sans-serif";
  const BANDAS = [["<2", -1, 2], ["2–3", 2, 3], ["3–4", 3, 4], ["4–5", 4, 5], ["5–6", 5, 6], ["≥6", 6, 99]];
  const COLORES_BANDA = ["#94a3b8", "#38bdf8", "#2dd4bf", "#0284c7", "#fbbf24", "#fb7185"];
  const GAP = 0.012;
  const PAD = 0.010;
  const innerW = 1 - 2 * PAD;
  const kpiW = (innerW - 3 * GAP) / 4;
  const col = [0, 1, 2, 3].map((i) => PAD + i * (kpiW + GAP));
  const colEnd = col.map((c) => c + kpiW);
  const chipY1 = 0.942;
  const chipY0 = 0.888;
  const kpiY1 = 0.876;
  const kpiY0 = 0.800;
  const r1y1 = kpiY0 - GAP;
  const r1y0 = 0.575;
  const r2y1 = r1y0 - GAP;
  const r2y0 = 0.300;
  const r3y1 = r2y0 - GAP;
  const r3y0 = PAD;
  const lx0 = col[0];
  const lx1 = colEnd[2];
  const rx0 = col[3];
  const rx1 = colEnd[3];
  const pt = 0.046;
  const pb = 0.030;
  const pr = 0.020;
  const kpiBoxes = col.map((c, i) => [c, colEnd[i], kpiY0, kpiY1]);
  const chipBoxes = col.map((c, i) => [c, colEnd[i], chipY0, chipY1]);

  function miles(n) {
    return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  }
  function esNum(n) {
    const [entero, decimal] = (Number(n) || 0).toFixed(2).split(".");
    return `${miles(entero)},${decimal}`;
  }
  function pct(parte, total) {
    if (!total) return "0%";
    return `${(100 * Number(parte) / Number(total)).toFixed(1).replace(".", ",")}%`;
  }
  function fuente(tam, color) {
    return { size: tam, color, family: FUENTE };
  }
  function etiquetaPais(nombre) {
    const palabras = String(nombre).split(/\s+/);
    const lineas = [];
    let actual = "";
    palabras.forEach((palabra) => {
      const candidato = actual ? `${actual} ${palabra}` : palabra;
      if (candidato.length <= 16) actual = candidato;
      else {
        if (actual) lineas.push(actual);
        actual = palabra;
      }
    });
    if (actual) lineas.push(actual);
    return lineas.slice(0, 2).join("<br>");
  }
  function roundCard(x0, y0, x1, y1, r, fill) {
    return {
      type: "path",
      path: `M ${x0 + r},${y0} L ${x1 - r},${y0} Q ${x1},${y0} ${x1},${y0 + r} L ${x1},${y1 - r} Q ${x1},${y1} ${x1 - r},${y1} L ${x0 + r},${y1} Q ${x0},${y1} ${x0},${y1 - r} L ${x0},${y0 + r} Q ${x0},${y0} ${x0 + r},${y0} Z`,
      xref: "paper", yref: "paper",
      fillcolor: fill || CARD,
      line: { color: LINE, width: 1 },
      layer: "below",
    };
  }
  function titleAnn(text, x0, y1) {
    return {
      text: `<b>${text}</b>`, xref: "paper", yref: "paper",
      x: x0 + 0.01, y: y1 - 0.006, xanchor: "left", yanchor: "top",
      showarrow: false, font: fuente(14, INK),
    };
  }
  function nota(text, x, y, color) {
    return {
      text, xref: "paper", yref: "paper", x, y,
      xanchor: "left", yanchor: "top", showarrow: false, font: fuente(11, color || MUTED),
    };
  }
  function enBanda(mag, banda) {
    if (!banda) return true;
    if (mag == null || Number.isNaN(mag)) return false;
    const encontrada = BANDAS.find((item) => item[0] === banda);
    if (!encontrada) return true;
    return mag >= encontrada[1] && mag < encontrada[2];
  }
  function diaUtc(ms) {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  function isoDia(ms) {
    return new Date(ms).toISOString().slice(0, 10);
  }
  function mediana(valores) {
    const orden = valores.slice().sort((a, b) => a - b);
    const medio = Math.floor(orden.length / 2);
    if (orden.length % 2) return orden[medio];
    return (orden[medio - 1] + orden[medio]) / 2;
  }
  function muestra(filas, n) {
    const copia = filas.slice();
    let s = 7;
    for (let i = copia.length - 1; i > 0; i -= 1) {
      s = (Math.imul(1664525, s) + 1013904223) >>> 0;
      const j = s % (i + 1);
      const tmp = copia[i];
      copia[i] = copia[j];
      copia[j] = tmp;
    }
    return copia.slice(0, n);
  }
  function filasDe(datos) {
    const vivos = (datos.eventos || []).map((f) => ({
      t: f[0], mag: f[1], depth: f[2], lon: f[3], lat: f[4], source: String(f[5] || "").toLowerCase(), pais: f[6] || "Sin país", place: f[7] || "",
    }));
    const catalogo = datos.catalogo
      ? datos.catalogo.map((f) => ({
        t: f[0], mag: f[1], depth: f[2], lon: f[3], lat: f[4], source: "usgs", pais: f[5] || "Sin país", place: f[6] || "",
      }))
      : null;
    return { vivos, catalogo };
  }
  function vistaBase(pack, mes) {
    if (mes) return pack.catalogo ? pack.catalogo.filter((f) => new Date(f.t).getUTCMonth() + 1 === mes) : [];
    return pack.vivos;
  }
  function vivo(pack, banda, pais, mes) {
    return vistaBase(pack, mes).filter((f) => enBanda(f.mag, banda) && (!pais || f.pais === pais));
  }
  function diario2025(pack, banda, mes, pais) {
    if (!pack.catalogo) return null;
    const indice = [];
    for (let m = 0; m < 12; m += 1) {
      if (mes && m + 1 !== mes) continue;
      const dias = new Date(Date.UTC(2025, m + 1, 0)).getUTCDate();
      for (let d = 1; d <= dias; d += 1) indice.push(Date.UTC(2025, m, d));
    }
    const conteo = new Map(indice.map((t) => [t, 0]));
    pack.catalogo.forEach((f) => {
      if (!enBanda(f.mag, banda) || (pais && f.pais !== pais)) return;
      if (mes && new Date(f.t).getUTCMonth() + 1 !== mes) return;
      const dia = diaUtc(f.t);
      if (conteo.has(dia)) conteo.set(dia, conteo.get(dia) + 1);
    });
    return indice.map((t) => ({ t, n: conteo.get(t) }));
  }
  function meses2025(pack, banda, pais) {
    const diario = diario2025(pack, banda, null, pais);
    if (!diario) return null;
    return MES.map((_, i) => diario.filter((d) => new Date(d.t).getUTCMonth() === i).reduce((s, d) => s + d.n, 0));
  }
  function textoFiltro(banda, pais, mes) {
    const partes = [banda ? `M ${banda}` : "", pais || "", mes ? `${MES[mes - 1]} 2025` : ""].filter(Boolean);
    if (!partes.length) return "Pulsa una magnitud, un país, el mapa o un mes. Solo uno a la vez; pulsa de nuevo para quitarlo.";
    return `Filtro · ${partes.join(" · ")} · pulsa de nuevo para quitar`;
  }
  function construir(datos, filtros) {
    const banda = filtros.banda || null;
    const pais = filtros.pais || null;
    const mes = filtros.mes || null;
    const pack = filasDe(datos);
    const vista = vivo(pack, banda, pais, mes);
    const paraBandas = vivo(pack, null, pais, mes);
    const paraPaises = vivo(pack, banda, null, mes);
    const total = vista.length;
    const historico = Boolean(mes) && pack.catalogo;
    const ahora = datos.ahora || Date.now();
    let n24 = 0;
    let etiqueta24 = "ÚLTIMAS 24 H";
    let nota24 = "ocurridos respecto a ahora";
    if (historico && total) {
      const porDia = new Map();
      vista.forEach((f) => porDia.set(diaUtc(f.t), (porDia.get(diaUtc(f.t)) || 0) + 1));
      let picoT = null;
      porDia.forEach((n, t) => {
        if (picoT == null || n > porDia.get(picoT)) picoT = t;
      });
      n24 = picoT == null ? 0 : porDia.get(picoT);
      etiqueta24 = "DÍA PICO";
      if (picoT != null) {
        const d = new Date(picoT);
        nota24 = `${d.getUTCDate()} ${MES[d.getUTCMonth()]} 2025`;
      } else nota24 = "catálogo 2025";
    } else if (pack.vivos.length) {
      const ultimo = pack.vivos.reduce((m, f) => Math.max(m, f.t), 0);
      const parada = ultimo < ahora - 24 * 3600 * 1000;
      const limite = (parada ? ultimo : ahora) - 24 * 3600 * 1000;
      n24 = total ? vista.filter((f) => f.t >= limite).length : 0;
      if (parada) {
        const d = new Date(ultimo);
        const hh = String(d.getUTCHours()).padStart(2, "0");
        const mm = String(d.getUTCMinutes()).padStart(2, "0");
        nota24 = `ingesta parada · hasta ${d.getUTCDate()} ${MES[d.getUTCMonth()]} ${hh}:${mm} UTC`;
      }
    }
    const conMag = vista.filter((f) => f.mag != null && !Number.isNaN(f.mag));
    let mediaMag = 0;
    let maxMag = 0;
    if (conMag.length) {
      const medias = new Map();
      const cuentas = new Map();
      conMag.forEach((f) => {
        const dia = diaUtc(f.t);
        medias.set(dia, (medias.get(dia) || 0) + f.mag);
        cuentas.set(dia, (cuentas.get(dia) || 0) + 1);
      });
      let suma = 0;
      medias.forEach((valor, dia) => { suma += valor / cuentas.get(dia); });
      mediaMag = suma / medias.size;
      maxMag = Math.round(Math.max(...conMag.map((f) => f.mag)) * 10) / 10;
    }
    const fuertes = total ? vista.filter((f) => f.mag != null && f.mag >= 6).length : 0;
    const conPais = total ? vista.filter((f) => f.pais !== "Sin país").length : 0;
    const cobertura = total ? Math.round(1000 * conPais / total) / 10 : 0;
    const conteo = { usgs: 0, ign: 0, emsc: 0 };
    vista.forEach((f) => { if (conteo[f.source] != null) conteo[f.source] += 1; });
    const fuentesTxt = historico
      ? `Catálogo USGS 2025 · ${MES[mes - 1]}`
      : ["usgs", "ign", "emsc"].map((nombre) => `${nombre.toUpperCase()} ${miles(conteo[nombre])}`).join(" · ");
    let mapa = vista;
    if (banda || (!pais && !mes)) mapa = banda ? vista : vista.filter((f) => f.mag != null && f.mag >= 4);
    const tope = historico ? 4000 : 1500;
    if (mapa.length > tope) mapa = muestra(mapa, tope);
    const someros = mapa.filter((f) => f.depth != null && f.depth < 70).length;
    const somerosPct = mapa.length ? Math.round(100 * someros / mapa.length) : 0;
    const bandas = BANDAS.map((item) => paraBandas.filter((f) => f.mag != null && f.mag >= item[1] && f.mag < item[2]).length);
    const paisConteo = new Map();
    paraPaises.forEach((f) => {
      if (f.pais === "Sin país") return;
      paisConteo.set(f.pais, (paisConteo.get(f.pais) || 0) + 1);
    });
    let paises = [...paisConteo.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    if (pais && pais !== "Sin país" && !paises.some((item) => item[0] === pais)) {
      const extra = paraPaises.filter((f) => f.pais === pais).length;
      paises = [...paises, [pais, extra]].sort((a, b) => b[1] - a[1]).slice(0, 8);
    }
    paises.reverse();
    const paisMax = paises.reduce((m, item) => Math.max(m, item[1]), 1);
    const top = vista.filter((f) => f.mag != null).sort((a, b) => b.mag - a.mag).slice(0, Math.min(6, total));
    const diario = diario2025(pack, banda, mes, pais);
    const maximoDiario = diario ? Math.max(...diario.map((d) => d.n)) : null;
    const mediaDiaria = diario && diario.length ? diario.reduce((s, d) => s + d.n, 0) / diario.length : null;
    const medianaDiaria = diario && diario.length ? mediana(diario.map((d) => d.n)) : null;
    const hist = meses2025(pack, banda, pais);
    const bajo = banda === "<2" || banda === "2–3" || banda === "3–4";
    const data = [];
    if (diario && maximoDiario) {
      const etiquetas = diario.map((d) => {
        const fecha = new Date(d.t);
        return `${fecha.getUTCDate()} ${MES[fecha.getUTCMonth()]}`;
      });
      data.push({
        name: "diario2025", type: "scatter",
        x: diario.map((d) => isoDia(d.t)), y: diario.map((d) => d.n), customdata: etiquetas,
        mode: "lines", line: { color: "#0284c7", width: 1.6 }, fill: "tozeroy", fillcolor: "rgba(2,132,199,.16)",
        hovertemplate: "%{customdata}: %{y} sismos<extra></extra>", showlegend: false,
      });
      const pico = diario.reduce((mejor, d, i) => (d.n > diario[mejor].n ? i : mejor), 0);
      data.push({
        name: "pico2025", type: "scatter",
        x: [isoDia(diario[pico].t)], y: [diario[pico].n], mode: "markers+text",
        marker: { size: 8, color: "#be123c" }, text: [miles(diario[pico].n)], textposition: "top center",
        textfont: { size: 12, color: "#be123c" }, cliponaxis: false, customdata: [etiquetas[pico]],
        hovertemplate: "%{customdata}: %{y} sismos<extra></extra>", showlegend: false,
      });
    }
    data.push({
      name: "magnitud", type: "bar",
      x: BANDAS.map((item) => item[0]), y: bandas,
      marker: {
        color: COLORES_BANDA.map((color, i) => (!banda || BANDAS[i][0] === banda ? color : "rgba(148,163,184,.28)")),
        line: { color: BANDAS.map((item) => (item[0] === banda ? "#0f172a" : "rgba(0,0,0,0)")), width: 2 },
      },
      text: bandas.map(String), textposition: "outside", textfont: { color: INK, size: 10 }, cliponaxis: false,
      customdata: BANDAS.map((item) => item[0]),
      hovertemplate: "M %{x}: %{y}<br>Pulsa para filtrar<extra></extra>",
      showlegend: false, xaxis: "x2", yaxis: "y2",
    });
    ["emsc", "ign", "usgs"].forEach((nombre) => {
      const grupo = mapa.filter((f) => f.source === nombre && f.lon != null && f.lat != null);
      if (!grupo.length) return;
      data.push({
        name: `mapa-${nombre}`, type: "scattergeo",
        lon: grupo.map((f) => f.lon), lat: grupo.map((f) => f.lat),
        text: grupo.map((f) => String(f.place || "").slice(0, 48)),
        customdata: grupo.map((f) => [f.mag == null ? null : Math.round(f.mag * 10) / 10, nombre.toUpperCase(), f.pais]),
        mode: "markers",
        marker: {
          size: grupo.map((f) => (f.mag == null ? 4 : Math.max(0, f.mag - 3.6) * 2.1 + 4)),
          color: FUENTE_COLOR[nombre] || MUTED, opacity: 0.82, line: { width: 0 },
        },
        hovertemplate: "%{text}<br>%{customdata[1]} · M %{customdata[0]}<br>%{customdata[2]} · pulsa para filtrar el país<extra></extra>",
        showlegend: false,
      });
    });
    if (paises.length) {
      data.push({
        name: "paises", type: "bar", orientation: "h",
        y: paises.map((item) => etiquetaPais(item[0])), x: paises.map((item) => item[1]),
        marker: { color: paises.map((item) => (item[0] === pais ? "#0284c7" : "rgba(2,132,199,.35)")) },
        text: paises.map((item) => miles(item[1])), textposition: "outside",
        textfont: { color: INK, size: 11 }, cliponaxis: false, customdata: paises.map((item) => item[0]),
        hovertemplate: "%{customdata}: %{x}<br>Pulsa para filtrar<extra></extra>",
        showlegend: false, xaxis: "x3", yaxis: "y3",
      });
    }
    if (hist) {
      data.push({
        name: "meses", type: "bar", x: MES, y: hist, customdata: MES.map((_, i) => i + 1),
        marker: { color: MES.map((_, i) => (mes && i + 1 === mes ? "#0284c7" : mes ? "rgba(2,132,199,.35)" : "#0284c7")) },
        hovertemplate: "%{x} 2025: %{y}<br>Pulsa para ver este mes del histórico<extra></extra>",
        showlegend: false, xaxis: "x4", yaxis: "y4",
      });
    }
    const notaEventos = [banda ? `M ${banda}` : "", pais || "", mes ? `${MES[mes - 1]} 2025` : ""].filter(Boolean).join(" · ") || "USGS · IGN · EMSC en vivo";
    const kpiSpecs = [
      ["EVENTOS", miles(total), INK, notaEventos, banda || pais || mes ? AMBER : MUTED],
      [etiqueta24, miles(n24), INK, nota24, MUTED],
      ["MEDIA DIARIA", esNum(mediaMag), INK, "media diaria de la magnitud", MUTED],
      ["FUERTES M≥6", miles(fuertes), INK, "magnitud ≥ 6", MUTED],
    ];
    const shapes = [
      roundCard(0, 0, 1, 1, 0.014, BG),
      roundCard(lx0, r1y0, lx1, r1y1, 0.012),
      roundCard(rx0, r1y0, rx1, r1y1, 0.012),
      roundCard(lx0, r2y0, lx1, r2y1, 0.012),
      roundCard(rx0, r2y0, rx1, r2y1, 0.012),
      roundCard(lx0, r3y0, lx1, r3y1, 0.012),
      roundCard(rx0, r3y0, rx1, r3y1, 0.012),
    ];
    const avisoCatalogo = datos.catalogo_estado === "pendiente"
      ? "Leyendo el catálogo USGS 2025…"
      : "No se pudo leer el catálogo USGS 2025";
    let notaMedia = avisoCatalogo;
    if (bajo) notaMedia = "El catálogo 2025 solo incluye M≥4";
    else if (maximoDiario != null) {
      notaMedia = `USGS M≥4 · ${mes ? MES[mes - 1] : "365 días"} · media ${esNum(mediaDiaria)} · mediana ${esNum(medianaDiaria)}`;
    }
    const notaHist = hist
      ? `USGS M≥4 · ${miles(hist.reduce((s, n) => s + n, 0))} sismos${banda ? ` · filtro M ${banda}` : ""}${pais ? ` · ${pais}` : ""}`
      : avisoCatalogo;
    const tituloMapa = historico ? `Epicentros · ${MES[mes - 1]} 2025` : (banda || pais ? "Epicentros" : "Epicentros M≥4");
    const detalleMapa = `${miles(mapa.length)} sismos · ${somerosPct}% a menos de 70 km · máxima ${String(maxMag).replace(".", ",")}`;
    let rango = "";
    if (total) {
      const tiempos = vista.map((f) => f.t);
      rango = `${isoDia(Math.min(...tiempos))} → ${isoDia(Math.max(...tiempos))} · `;
    }
    const nCuarentena = (datos.cuarentena || []).reduce((s, f) => s + Number(f.n || 0), 0);
    const annotations = [
      { text: "<b>visorTerremotos · centro de mando</b>", xref: "paper", yref: "paper", x: PAD, y: 0.996, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(16, INK) },
      nota(`${fuentesTxt} · país en el ${String(cobertura).replace(".", ",")}% · ${rango}cuarentena ${miles(nCuarentena)}`, PAD, 0.976),
      { ...nota(textoFiltro(banda, pais, mes), PAD, 0.960, banda || pais || mes ? AMBER : MUTED) },
      titleAnn("Sismos por día · 2025", lx0, r1y1),
      nota(notaMedia, lx0 + 0.01, r1y1 - 0.028),
      titleAnn("Por magnitud", rx0, r1y1),
      titleAnn(tituloMapa, lx0, r2y1),
      titleAnn("Top países", rx0, r2y1),
      titleAnn("Catálogo USGS 2025", lx0, r3y1),
      titleAnn("Mayores magnitudes", rx0, r3y1),
      nota(notaHist, lx0 + 0.01, r3y1 - 0.028),
      nota(detalleMapa, lx0 + 0.01, r2y1 - 0.028),
    ];
    const calidad = datos.calidad;
    const chips = calidad ? [
      ["COMPLETITUD", pct(calidad.campos_llenos, calidad.vivos * 4), "mag · prof. · lugar · país"],
      ["CUARENTENA", miles(calidad.en_cuarentena), `${miles(calidad.pasaron)} reingresaron al catálogo`],
      ["TRAZABILIDAD", pct(calidad.con_version, calidad.vivos), `${miles(calidad.revisados)} con revisión`],
      ["PAÍSES", pct(calidad.paises_con_sismo, calidad.paises_mundo), `${miles(calidad.paises_con_sismo)} de ${miles(calidad.paises_mundo)} países`],
    ] : [
      ["COMPLETITUD", "—", "sin lectura"],
      ["CUARENTENA", "—", "sin lectura"],
      ["TRAZABILIDAD", "—", "sin lectura"],
      ["PAÍSES", "—", "sin lectura"],
    ];
    chipBoxes.forEach((caja, i) => {
      const [x0, x1, y0, y1] = caja;
      const [label, value, pie] = chips[i];
      shapes.push(roundCard(x0, y0, x1, y1, 0.008));
      annotations.push(
        { text: label, xref: "paper", yref: "paper", x: x0 + 0.008, y: y1 - 0.004, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(9, MUTED) },
        { text: `<b>${value}</b>`, xref: "paper", yref: "paper", x: x0 + 0.008, y: y1 - 0.017, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(14, INK) },
        { text: pie, xref: "paper", yref: "paper", x: x0 + 0.008, y: y0 + 0.004, xanchor: "left", yanchor: "bottom", showarrow: false, font: fuente(8, MUTED) },
      );
    });
    kpiBoxes.forEach((caja, i) => {
      const [x0, x1, y0, y1] = caja;
      const [label, value, vcolor, pie, ncolor] = kpiSpecs[i];
      shapes.push(roundCard(x0, y0, x1, y1, 0.01));
      annotations.push(
        { text: label, xref: "paper", yref: "paper", x: x0 + 0.01, y: y1 - 0.008, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(10, MUTED) },
        { text: `<b>${value}</b>`, xref: "paper", yref: "paper", x: x0 + 0.01, y: y1 - 0.022, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(22, vcolor) },
        { text: pie, xref: "paper", yref: "paper", x: x0 + 0.01, y: y0 + 0.008, xanchor: "left", yanchor: "bottom", showarrow: false, font: fuente(10, ncolor) },
      );
    });
    const colsT = [0.012, 0.058, 0.108, 0.148];
    const ty = r3y1 - 0.040;
    ["Fecha", "Fuente", "Mag", "Lugar"].forEach((h, j) => {
      annotations.push({ text: h, xref: "paper", yref: "paper", x: rx0 + colsT[j], y: ty, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(11, MUTED) });
    });
    shapes.push({ type: "line", xref: "paper", yref: "paper", x0: rx0 + 0.012, x1: rx1 - 0.012, y0: ty - 0.018, y1: ty - 0.018, line: { color: LINE, width: 1 } });
    const trozos = (datos.cuarentena || []).map((f) => `${String(f.motivo).replace("tipo distinto de earthquake: ", "")} ${Number(f.n)}`);
    if (trozos.length) {
      const mitad = Math.ceil(trozos.length / 2);
      ["Cuarentena · " + trozos.slice(0, mitad).join(" · "), trozos.slice(mitad).join(" · ")].forEach((texto, extra) => {
        if (!texto) return;
        annotations.push({
          text: texto, xref: "paper", yref: "paper", x: rx0 + 0.012, y: r3y0 + 0.030 - extra * 0.016,
          xanchor: "left", yanchor: "bottom", showarrow: false, font: fuente(10, MUTED),
        });
      });
    }
    top.forEach((fila, i) => {
      const yy = ty - 0.024 - i * 0.026;
      const d = new Date(fila.t);
      const vals = [
        `${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`,
        String(fila.source).toUpperCase(),
        Number(fila.mag).toFixed(1),
        String(fila.place || "").slice(0, 16),
      ];
      const colors = [INK, FUENTE_COLOR[fila.source] || INK, AMBER, INK];
      vals.forEach((val, j) => {
        annotations.push({ text: val, xref: "paper", yref: "paper", x: rx0 + colsT[j], y: yy, xanchor: "left", yanchor: "top", showarrow: false, font: fuente(11, colors[j]) });
      });
    });
    const axis = { gridcolor: GRID, zeroline: false, fixedrange: true, tickfont: fuente(10, MUTED), automargin: false };
    const techo = Math.max(maximoDiario || 0, 1) * 1.22;
    let marcas = [];
    let textos = [];
    if (diario && diario.length) {
      if (mes) {
        const paso = Math.max(1, Math.floor(diario.length / 6));
        marcas = diario.filter((_, i) => i % paso === 0).map((d) => isoDia(d.t));
        textos = marcas.map((fecha) => String(Number(fecha.slice(8, 10))));
      } else {
        marcas = MES.map((_, i) => `2025-${String(i + 1).padStart(2, "0")}-01`);
        textos = MES;
      }
    }
    return {
      data,
      layout: {
        width: 1180, height: 1120, autosize: false,
        margin: { l: 8, r: 8, t: 8, b: 8 },
        paper_bgcolor: "#f8fafc", plot_bgcolor: "rgba(0,0,0,0)",
        font: { family: FUENTE, color: MUTED, size: 11 },
        barmode: "group", bargap: 0.28, showlegend: false, clickmode: "event",
        shapes, annotations,
        xaxis: { domain: [lx0 + 0.04, lx1 - 0.012], anchor: "y", type: "date", tickmode: "array", tickvals: marcas, ticktext: textos, ...axis },
        yaxis: { domain: [r1y0 + 0.042, r1y1 - 0.055], anchor: "x", rangemode: "tozero", range: [0, techo], ...axis },
        xaxis2: { domain: [rx0 + 0.02, rx1 - 0.02], anchor: "y2", type: "category", ...axis },
        yaxis2: { domain: [r1y0 + pb, r1y1 - pt], anchor: "x2", rangemode: "tozero", showticklabels: false, showgrid: false, zeroline: false, fixedrange: true, automargin: false },
        xaxis3: { domain: [rx0 + 0.086, rx1 - 0.02], anchor: "y3", range: [0, paisMax * 1.28], showticklabels: false, showgrid: false, zeroline: false, fixedrange: true, automargin: false },
        yaxis3: { domain: [r2y0 + pb, r2y1 - pt], anchor: "x3", type: "category", tickfont: fuente(11, INK), ticks: "", ticklen: 0, ticklabelstandoff: 1, gridcolor: GRID, zeroline: false, fixedrange: true, automargin: false },
        xaxis4: { domain: [lx0 + 0.04, lx1 - pr], anchor: "y4", type: "category", ...axis },
        yaxis4: { domain: [r3y0 + 0.055, r3y1 - 0.058], anchor: "x4", rangemode: "tozero", showgrid: false, zeroline: false, fixedrange: true, automargin: false, tickfont: fuente(10, MUTED) },
        geo: {
          domain: { x: [lx0 + 0.02, lx1 - pr], y: [r2y0 + pb, r2y1 - 0.05] },
          projection: { type: "equirectangular" },
          lataxis: { range: [-58, 78] }, lonaxis: { range: [-180, 180] },
          showland: true, landcolor: "#f1f5f9",
          showocean: true, oceancolor: "#ffffff",
          showcountries: true, countrycolor: "#94a3b8",
          showcoastlines: true, coastlinecolor: "#64748b", coastlinewidth: 0.6,
          showframe: true, framecolor: "#cbd5e1", framewidth: 1,
          bgcolor: "rgba(0,0,0,0)",
        },
      },
    };
  }

  function solo(filtros, clave, valor) {
    if (filtros[clave] === valor) {
      filtros.banda = filtros.pais = filtros.mes = null;
    } else {
      filtros.banda = filtros.pais = filtros.mes = null;
      filtros[clave] = valor;
    }
    return true;
  }
  function mesDesde(valor) {
    if (valor == null || typeof valor === "boolean") return null;
    if (typeof valor === "number" && valor === Math.trunc(valor) && valor >= 1 && valor <= 12) return valor;
    if (typeof valor === "number" && valor > 10000) {
      const fecha = new Date(valor);
      return fecha.getUTCFullYear() === 2025 ? fecha.getUTCMonth() + 1 : null;
    }
    const texto = String(valor).trim();
    const directo = MES.indexOf(texto);
    if (directo >= 0) return directo + 1;
    const porFin = MES.findIndex((nombre) => texto.endsWith(nombre));
    if (porFin >= 0) return porFin + 1;
    const fecha = new Date(texto);
    if (!Number.isNaN(fecha.getTime()) && fecha.getUTCFullYear() === 2025) return fecha.getUTCMonth() + 1;
    return null;
  }
  function aplicarFiltro(filtros, nombre, indice, custom, etiqueta) {
    if (nombre === "magnitud") {
      const nombres = BANDAS.map((item) => item[0]);
      let elegido = nombres.includes(etiqueta) ? etiqueta : null;
      if (elegido == null && typeof custom === "string" && nombres.includes(custom)) elegido = custom;
      if (elegido == null && indice >= 0 && indice < BANDAS.length) elegido = BANDAS[indice][0];
      return elegido ? solo(filtros, "banda", elegido) : false;
    }
    if (nombre === "meses") {
      let elegido = mesDesde(etiqueta);
      if (elegido == null) elegido = mesDesde(custom);
      if (elegido == null && indice >= 0 && indice < 12) elegido = indice + 1;
      return elegido ? solo(filtros, "mes", elegido) : false;
    }
    if (nombre === "diario2025" || nombre === "pico2025") {
      const origen = Array.isArray(custom) && custom.length ? custom[0] : custom;
      let elegido = mesDesde(origen);
      if (elegido == null) elegido = mesDesde(etiqueta);
      return elegido ? solo(filtros, "mes", elegido) : false;
    }
    if (nombre === "paises") {
      let elegido = null;
      if (typeof custom === "string" && custom) elegido = custom;
      else if (Array.isArray(custom) && custom.length === 1) elegido = String(custom[0]);
      else if (typeof etiqueta === "string" && etiqueta) elegido = etiqueta.replace(/<br>/g, " ");
      return elegido ? solo(filtros, "pais", elegido) : false;
    }
    if (String(nombre).startsWith("mapa")) {
      const elegido = Array.isArray(custom) && custom.length >= 3 ? String(custom[2]) : "";
      if (!elegido || elegido === "Sin país") return false;
      return solo(filtros, "pais", elegido);
    }
    return false;
  }
  function elegidoDe(gd, figura, ev) {
    const raton = ev.event || {};
    const barras = (figura.data || []).filter((trazo) => trazo.type === "bar");
    const nodos = [...gd.querySelectorAll(".trace.bars")];
    if (barras.length && nodos.length === barras.length && raton.clientX != null) {
      for (let t = 0; t < nodos.length; t += 1) {
        const puntos = [...nodos[t].querySelectorAll("g.point, rect.point, path.point")];
        for (let i = 0; i < puntos.length; i += 1) {
          const caja = puntos[i].getBoundingClientRect();
          if (raton.clientX < caja.left || raton.clientX > caja.right || raton.clientY < caja.top || raton.clientY > caja.bottom) continue;
          const trazo = barras[t];
          const horizontal = trazo.orientation === "h";
          const serie = horizontal ? trazo.y : trazo.x;
          return {
            name: trazo.name || "",
            point: i,
            custom: Array.isArray(trazo.customdata) ? trazo.customdata[i] : null,
            etiqueta: Array.isArray(serie) ? serie[i] : null,
          };
        }
      }
    }
    const pt = ev.points && ev.points[0];
    if (!pt) return null;
    const custom = Array.isArray(pt.customdata) ? Array.from(pt.customdata) : (pt.customdata ?? null);
    const etiqueta = (typeof pt.x === "string" || typeof pt.x === "number") ? pt.x : pt.y;
    return {
      name: (pt.data && pt.data.name) || "",
      point: pt.pointNumber != null ? pt.pointNumber : pt.pointIndex,
      custom,
      etiqueta,
    };
  }

  window.montarMando = function montarMando(gd, datos) {
    const filtros = { banda: null, pais: null, mes: null };
    let figura = null;
    let listo = false;
    const config = { displayModeBar: false, responsive: false };
    async function pintar() {
      figura = construir(datos, filtros);
      if (!listo) gd.textContent = "";
      await window.Plotly.react(gd, figura.data, figura.layout, config);
      listo = true;
    }
    gd._mandoClick = (ev) => {
      const elegido = elegidoDe(gd, figura, ev);
      if (!elegido) return;
      setTimeout(() => {
        if (!aplicarFiltro(filtros, String(elegido.name || ""), Number(elegido.point), elegido.custom, elegido.etiqueta)) return;
        pintar();
      }, 0);
    };
    return pintar().then(() => {
      if (gd._mandoEscucha && gd._mandoClickPrevio) gd.removeListener("plotly_click", gd._mandoClickPrevio);
      gd._mandoClickPrevio = gd._mandoClick;
      gd._mandoEscucha = true;
      gd.on("plotly_click", gd._mandoClick);
    });
  };
})();
