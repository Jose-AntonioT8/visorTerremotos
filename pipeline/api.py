"""API de consulta. Lee PostgreSQL para /api/eventos y no usa Kafka.

`/api/eventos` y `/api/estadisticas` leen USGS, IGN y EMSC ya ingeridos en
PostgreSQL (`evento_actual.source`). `/api/fuentes/*` queda solo para depuración.
"""

import asyncio
import math
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone

import asyncpg
from fastapi import FastAPI, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from fuentes import URLS as FUENTES_URLS
from fuentes import leer_fuente
from db_ssl import es_fallo_de_clave, postgres_ssl_arg
from paises import asignar_pais, cargar_catalogo

POSTGRES_HOST = os.environ["POSTGRES_HOST"]
POSTGRES_PORT = int(os.environ.get("POSTGRES_PORT", "5432"))
POSTGRES_DB = os.environ["POSTGRES_DB"]
POSTGRES_USER = os.environ["POSTGRES_USER"]
POSTGRES_PASSWORD = os.environ["POSTGRES_PASSWORD"]
MAX_PUNTOS = int(os.environ.get("MAX_PUNTOS", "5000"))
PAISES_GEOJSON = os.environ.get("PAISES_GEOJSON", "/datos/paises.geojson")
ORIGENES = [
    origen.strip()
    for origen in os.environ.get("CORS_ORIGINS", "http://localhost:4200").split(",")
    if origen.strip()
]


async def asegurar_catalogo(app: FastAPI):
    """Carga diferida del GeoJSON de países para no competir con Kafka al arrancar."""
    if getattr(app.state, "paises", None) is not None:
        return
    paises = await asyncio.to_thread(cargar_catalogo, PAISES_GEOJSON)
    app.state.paises = paises
    app.state.nombres_pais = {
        pais["country_id"]: pais.get("admin_name") or pais.get("name_es") for pais in paises
    }
    app.state.subregion_pais = {pais["country_id"]: pais.get("subregion") for pais in paises}


async def abrir_pool():
    return await asyncpg.create_pool(
        host=POSTGRES_HOST,
        port=POSTGRES_PORT,
        database=POSTGRES_DB,
        user=POSTGRES_USER,
        password=POSTGRES_PASSWORD,
        ssl=postgres_ssl_arg(),
        min_size=1,
        max_size=2,
    )


async def mantener_pool(app: FastAPI):
    """Reintenta el login sin tumbar el proceso, para que Render vea el puerto."""
    espera = 15
    while True:
        print(
            f"Conectando a Postgres {POSTGRES_USER}@{POSTGRES_HOST}:{POSTGRES_PORT}/{POSTGRES_DB}",
            flush=True,
        )
        try:
            pool = await abrir_pool()
        except Exception as exc:
            app.state.pool = None
            if es_fallo_de_clave(exc):
                print(
                    f"Login rechazado como {POSTGRES_USER}@{POSTGRES_HOST}. "
                    "Supabase corta los intentos; se espera 3 min. "
                    "En el pooler el usuario es postgres.<ref>.",
                    flush=True,
                )
                espera = 180
            else:
                print(f"Postgres no disponible: {exc}. Reintento en {espera}s.", flush=True)
            await asyncio.sleep(espera)
            espera = min(max(espera * 2, 30), 180)
            continue
        app.state.pool = pool
        print("Postgres conectado", flush=True)
        return


@asynccontextmanager
async def vida(app: FastAPI):
    app.state.pool = None
    app.state.paises = None
    app.state.nombres_pais = {}
    app.state.subregion_pais = {}
    tarea = asyncio.create_task(mantener_pool(app))
    try:
        yield
    finally:
        tarea.cancel()
        pool = getattr(app.state, "pool", None)
        if pool is not None:
            await pool.close()


def enriquecer_pais(coleccion, paises, nombres):
    """Asigna country_id / country_name si la fuente no los trae y el punto cae en un país."""
    for feature in coleccion.get("features") or []:
        props = feature.setdefault("properties", {})
        if props.get("country_id"):
            if not props.get("country_name"):
                props["country_name"] = nombres.get(props["country_id"])
            continue
        coords = (feature.get("geometry") or {}).get("coordinates") or []
        if len(coords) < 2:
            props["country_id"] = None
            props["country_name"] = None
            continue
        lon, lat = coords[0], coords[1]
        if not isinstance(lon, (int, float)) or not isinstance(lat, (int, float)):
            props["country_id"] = None
            props["country_name"] = None
            continue
        country_id = asignar_pais(paises, lon, lat)
        props["country_id"] = country_id
        props["country_name"] = nombres.get(country_id) if country_id else None
    return coleccion


app = FastAPI(lifespan=vida, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ORIGENES,
    allow_methods=["GET", "OPTIONS"],
    allow_headers=["ngrok-skip-browser-warning"],
)


def milis(momento):
    if momento is None:
        return None
    return int(momento.timestamp() * 1000)


def numero(valor):
    if valor is None:
        return None
    valor = float(valor)
    if not math.isfinite(valor):
        return None
    return valor


def miles(n) -> str:
    return f"{int(round(float(n))):,}".replace(",", ".")


def es_num(n: float) -> str:
    return f"{float(n):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def porcentaje(parte, total) -> str:
    if not total:
        return "0%"
    return f"{100 * float(parte) / float(total):.1f}".replace(".", ",") + "%"


MESES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"]


async def ultima_ingesta(conn):
    momento = await conn.fetchval(
        "SELECT max(consulted_at) FROM consulta_fuente WHERE resultado = 'ok'"
    )
    return milis(momento)


@app.exception_handler(asyncpg.PostgresError)
async def error_base(request: Request, exc: asyncpg.PostgresError):
    return JSONResponse(status_code=503, content={"error": "La base de datos no está disponible"})


def sin_base():
    if getattr(app.state, "pool", None) is None:
        return JSONResponse(
            status_code=503, content={"error": "La base de datos no está disponible"}
        )
    return None


@app.get("/api/salud")
async def salud():
    # 200 aunque Postgres aún no acepte el login: si esto devuelve 503, Render
    # da el despliegue por fallido y vuelve a la imagen que reintenta cada 2 s.
    pool = getattr(app.state, "pool", None)
    if pool is None:
        return {"estado": "sin_base", "last_ingestion": None}
    async with pool.acquire() as conn:
        await conn.fetchval("SELECT 1")
        ingesta = await ultima_ingesta(conn)
    return {"estado": "ok", "last_ingestion": ingesta}


def normalizar(momento):
    if momento is not None and momento.tzinfo is None:
        return momento.replace(tzinfo=timezone.utc)
    return momento


def clausula(mode, start, end, min_mag, country_id, subregion, fuentes=None):
    condiciones = ["e.mode = $1"]
    argumentos: list = [mode]
    if start is not None:
        argumentos.append(start)
        condiciones.append(f"e.occurred_at >= ${len(argumentos)}")
    if end is not None:
        argumentos.append(end)
        condiciones.append(f"e.occurred_at < ${len(argumentos)}")
    if min_mag is not None:
        argumentos.append(min_mag)
        condiciones.append(f"e.mag IS NOT NULL AND e.mag >= ${len(argumentos)}")
    if country_id == "sin-pais":
        condiciones.append("e.country_id IS NULL")
    elif country_id is not None:
        argumentos.append(country_id)
        condiciones.append(f"e.country_id = ${len(argumentos)}")
    if subregion is not None:
        argumentos.append(subregion)
        condiciones.append(
            "EXISTS (SELECT 1 FROM pais region "
            f"WHERE region.country_id = e.country_id AND region.subregion = ${len(argumentos)})"
        )
    if fuentes:
        argumentos.append(fuentes)
        condiciones.append(f"e.source = ANY(${len(argumentos)}::text[])")
    return " AND ".join(condiciones), argumentos


def origen_eventos(mode):
    return "replay.evento_actual" if mode == "replay" else "evento_actual"


FUENTES_VALIDAS = ("usgs", "ign", "emsc")


def parsear_fuentes(valor: str | None):
    if valor is None or not str(valor).strip():
        return ["usgs"]
    pedidas = []
    for trozo in str(valor).split(","):
        clave = trozo.strip().lower()
        if clave in FUENTES_VALIDAS and clave not in pedidas:
            pedidas.append(clave)
    return pedidas


@app.get("/api/paises")
async def paises():
    if (respuesta := sin_base()) is not None:
        return respuesta
    async with app.state.pool.acquire() as conn:
        filas = await conn.fetch(
            """
            SELECT country_id,
                   COALESCE(admin_name, name_es) AS name_es,
                   continent, subregion
            FROM pais
            ORDER BY COALESCE(admin_name, name_es)
            """
        )
    return [
        {
            "country_id": fila["country_id"],
            "name_es": fila["name_es"],
            "continent": fila["continent"],
            "subregion": fila["subregion"],
        }
        for fila in filas
    ]


@app.get("/api/fuentes")
async def listar_fuentes():
    return {
        "fuentes": [
            {"id": "ign", "nombre": "IGN (España)", "url": FUENTES_URLS["ign"]},
            {"id": "usgs", "nombre": "USGS", "url": FUENTES_URLS["usgs"]},
            {"id": "emsc", "nombre": "EMSC", "url": FUENTES_URLS["emsc"]},
        ]
    }


@app.get("/api/fuentes/{fuente}")
async def eventos_fuente(fuente: str):
    clave = fuente.strip().lower()
    if clave not in FUENTES_URLS:
        return JSONResponse(status_code=404, content={"error": "Fuente no reconocida", "fuentes": list(FUENTES_URLS)})
    try:
        await asegurar_catalogo(app)
        coleccion = await asyncio.to_thread(leer_fuente, clave)
        return await asyncio.to_thread(
            enriquecer_pais, coleccion, app.state.paises, app.state.nombres_pais
        )
    except Exception as exc:
        return JSONResponse(
            status_code=502,
            content={"error": f"No se pudo leer la fuente {clave}", "detalle": str(exc), "url": FUENTES_URLS[clave]},
        )


@app.get("/api/eventos")
async def eventos(
    start: datetime | None = None,
    end: datetime | None = None,
    min_mag: float | None = None,
    country_id: str | None = None,
    subregion: str | None = None,
    mode: str = "live",
    fuentes: str | None = Query(default="usgs"),
    offset: int = Query(default=0, ge=0),
):
    ahora = datetime.now(timezone.utc)
    start = normalizar(start)
    end = normalizar(end)
    if start is None and end is None and mode != "replay":
        start = ahora - timedelta(hours=24)
        end = ahora

    pedidas = parsear_fuentes(fuentes)
    if mode == "replay":
        pedidas = ["usgs"]
    if not pedidas:
        return {
            "type": "FeatureCollection",
            "metadata": {
                "generated": milis(ahora),
                "last_ingestion": None,
                "mode": mode,
                "fuentes": [],
                "count": 0,
                "truncated": False,
                "limit": MAX_PUNTOS,
                "offset": offset,
            },
            "features": [],
        }

    where, argumentos = clausula(mode, start, end, min_mag, country_id, subregion, pedidas)
    origen = origen_eventos(mode)
    if (respuesta := sin_base()) is not None:
        return respuesta
    async with app.state.pool.acquire() as conn:
        total = await conn.fetchval(f"SELECT count(*) FROM {origen} e WHERE {where}", *argumentos)
        filas = await conn.fetch(
            f"""
            SELECT e.event_id, e.mag, e.mag_type, e.place, e.depth_km, e.lon, e.lat,
                   e.time_ms, e.updated_ms, e.country_id, e.source,
                   COALESCE(p.admin_name, p.name_es) AS name_es
            FROM {origen} e
            LEFT JOIN pais p ON p.country_id = e.country_id
            WHERE {where}
            ORDER BY e.occurred_at
            LIMIT ${len(argumentos) + 1} OFFSET ${len(argumentos) + 2}
            """,
            *argumentos,
            MAX_PUNTOS,
            offset,
        )
        ingesta = await ultima_ingesta(conn)
        presentes = [
            fila["source"]
            for fila in await conn.fetch(
                f"SELECT DISTINCT e.source FROM {origen} e WHERE {where}",
                *argumentos,
            )
        ]

    features = []
    for fila in filas:
        features.append(
            {
                "type": "Feature",
                "id": fila["event_id"],
                "geometry": {
                    "type": "Point",
                    "coordinates": [numero(fila["lon"]), numero(fila["lat"]), numero(fila["depth_km"])],
                },
                "properties": {
                    "mag": numero(fila["mag"]),
                    "magType": fila["mag_type"],
                    "place": fila["place"],
                    "time": fila["time_ms"],
                    "updated": fila["updated_ms"],
                    "country_id": fila["country_id"],
                    "country_name": fila["name_es"],
                    "source": fila["source"],
                },
            }
        )
    return {
        "type": "FeatureCollection",
        "metadata": {
            "generated": milis(ahora),
            "last_ingestion": ingesta,
            "mode": mode,
            "fuentes": [fuente for fuente in pedidas if fuente in presentes] or pedidas,
            "count": total,
            "truncated": offset + len(features) < (total or 0),
            "limit": MAX_PUNTOS,
            "offset": offset,
        },
        "features": features,
    }


def tramo_magnitud(valor):
    if valor < 0:
        return "menor de 0"
    limite = int(valor)
    if limite >= 8:
        return "8 o más"
    return f"{limite} a {limite + 1}"


def tramo_profundidad(valor):
    if valor < 0:
        return "menor de 0 km"
    if valor < 70:
        return "0 a 70 km"
    if valor < 300:
        return "70 a 300 km"
    return "300 km o más"


@app.get("/api/mando")
async def mando():
    """Cifras del centro de mando: calidad, últimas 24 h y reparto del catálogo vivo."""
    if (respuesta := sin_base()) is not None:
        return respuesta
    ahora = datetime.now(timezone.utc)
    async with app.state.pool.acquire() as conn:
        calidad = await conn.fetchrow(
            """
            WITH vivos AS (
                SELECT event_id, mag, depth_km, place, country_id, source, occurred_at
                FROM evento_actual
                WHERE mode = 'live' AND source IN ('usgs', 'ign', 'emsc')
            )
            SELECT
                (SELECT COUNT(*) FROM vivos) AS vivos,
                (SELECT COUNT(mag) + COUNT(depth_km)
                      + COUNT(*) FILTER (WHERE place IS NOT NULL AND btrim(place) <> '')
                      + COUNT(country_id)
                 FROM vivos) AS campos_llenos,
                (SELECT COUNT(*) FROM cuarentena) AS en_cuarentena,
                (SELECT COUNT(*) FROM cuarentena c
                  WHERE EXISTS (
                      SELECT 1 FROM evento_actual e
                      WHERE e.event_id = COALESCE(c.original->>'id', c.original->'event'->>'id')
                  )) AS pasaron,
                (SELECT COUNT(*) FROM vivos v
                  WHERE EXISTS (
                      SELECT 1 FROM evento_version x WHERE x.event_id = v.event_id
                  )) AS con_version,
                (SELECT COUNT(*) FROM vivos v
                  JOIN (
                      SELECT event_id FROM evento_version
                      GROUP BY event_id HAVING COUNT(*) > 1
                  ) rev ON rev.event_id = v.event_id) AS revisados,
                (SELECT COUNT(*) FROM pais) AS paises_mundo,
                (SELECT COUNT(DISTINCT country_id) FROM vivos
                  WHERE country_id IS NOT NULL) AS paises_con_sismo,
                (SELECT MAX(occurred_at) FROM vivos) AS ultimo,
                (SELECT MIN(occurred_at) FROM vivos) AS primero,
                (SELECT COUNT(*) FROM vivos WHERE mag >= 6) AS fuertes,
                (SELECT COUNT(*) FROM vivos WHERE country_id IS NOT NULL) AS con_pais
            """
        )
        ultimo = calidad["ultimo"]
        ingesta_parada = ultimo is not None and ultimo < ahora - timedelta(hours=24)
        limite = (ultimo if ingesta_parada else ahora) - timedelta(hours=24)
        n24 = await conn.fetchval(
            """
            SELECT COUNT(*) FROM evento_actual
            WHERE mode = 'live' AND source IN ('usgs', 'ign', 'emsc')
              AND occurred_at >= $1
            """,
            limite,
        )
        media = await conn.fetchval(
            """
            SELECT avg(media_dia) FROM (
                SELECT avg(mag) AS media_dia
                FROM evento_actual
                WHERE mode = 'live' AND source IN ('usgs', 'ign', 'emsc')
                  AND mag IS NOT NULL
                GROUP BY date_trunc('day', occurred_at AT TIME ZONE 'UTC')
            ) dias
            """
        )
        por_fuente = await conn.fetch(
            """
            SELECT source, COUNT(*) AS total
            FROM evento_actual
            WHERE mode = 'live' AND source IN ('usgs', 'ign', 'emsc')
            GROUP BY source
            """
        )
        lecturas = await conn.fetch(
            """
            SELECT DISTINCT ON (fuente)
                   fuente, consulted_at, record_count
            FROM (
                SELECT CASE
                         WHEN url ILIKE '%usgs.gov%' THEN 'usgs'
                         WHEN url ILIKE '%ign.es%' THEN 'ign'
                         WHEN url ILIKE '%seismicportal%' OR url ILIKE '%emsc%' THEN 'emsc'
                       END AS fuente,
                       consulted_at, record_count, resultado
                FROM consulta_fuente
            ) s
            WHERE fuente IS NOT NULL AND resultado = 'ok'
            ORDER BY fuente, consulted_at DESC
            """
        )
        bandas = await conn.fetchrow(
            """
            SELECT
                COUNT(*) FILTER (WHERE mag < 2) AS m0,
                COUNT(*) FILTER (WHERE mag >= 2 AND mag < 3) AS m2,
                COUNT(*) FILTER (WHERE mag >= 3 AND mag < 4) AS m3,
                COUNT(*) FILTER (WHERE mag >= 4 AND mag < 5) AS m4,
                COUNT(*) FILTER (WHERE mag >= 5 AND mag < 6) AS m5,
                COUNT(*) FILTER (WHERE mag >= 6) AS m6
            FROM evento_actual
            WHERE mode = 'live' AND source IN ('usgs', 'ign', 'emsc') AND mag IS NOT NULL
            """
        )
        paises = await conn.fetch(
            """
            SELECT COALESCE(p.name_es, p.admin_name, e.country_id) AS nombre, COUNT(*) AS total
            FROM evento_actual e
            LEFT JOIN pais p ON p.country_id = e.country_id
            WHERE e.mode = 'live' AND e.source IN ('usgs', 'ign', 'emsc')
              AND e.country_id IS NOT NULL
            GROUP BY 1
            ORDER BY total DESC
            LIMIT 8
            """
        )
        mayores = await conn.fetch(
            """
            SELECT occurred_at, source, mag, place
            FROM evento_actual
            WHERE mode = 'live' AND source IN ('usgs', 'ign', 'emsc') AND mag IS NOT NULL
            ORDER BY mag DESC, occurred_at DESC
            LIMIT 6
            """
        )
        motivos = await conn.fetch(
            """
            SELECT motivo, COUNT(*) AS total
            FROM cuarentena
            GROUP BY motivo
            ORDER BY total DESC
            """
        )

    vivos = int(calidad["vivos"] or 0)
    conteo = {fila["source"]: int(fila["total"]) for fila in por_fuente}
    if ingesta_parada and ultimo is not None:
        nota_24 = (
            f"ingesta parada · hasta {ultimo.day} {MESES[ultimo.month - 1]} "
            f"{ultimo.strftime('%H:%M')} UTC"
        )
    else:
        nota_24 = "ocurridos respecto a ahora"
    rango = ""
    if calidad["primero"] is not None and ultimo is not None:
        rango = f"{calidad['primero'].date().isoformat()} → {ultimo.date().isoformat()}"
    cobertura = round(100 * int(calidad["con_pais"] or 0) / vivos, 1) if vivos else 0.0
    return {
        "generado": milis(ahora),
        "rango": rango,
        "cobertura": cobertura,
        "fuentes_txt": " · ".join(
            f"{nombre.upper()} {miles(conteo.get(nombre, 0))}" for nombre in ("usgs", "ign", "emsc")
        ),
        "chips": [
            {
                "etiqueta": "COMPLETITUD",
                "valor": porcentaje(calidad["campos_llenos"], vivos * 4),
                "nota": "mag · prof. · lugar · país",
            },
            {
                "etiqueta": "CUARENTENA",
                "valor": miles(calidad["en_cuarentena"] or 0),
                "nota": f"{miles(calidad['pasaron'] or 0)} reingresaron al catálogo",
            },
            {
                "etiqueta": "TRAZABILIDAD",
                "valor": porcentaje(calidad["con_version"], vivos),
                "nota": f"{miles(calidad['revisados'] or 0)} con revisión",
            },
            {
                "etiqueta": "PAÍSES",
                "valor": porcentaje(calidad["paises_con_sismo"], calidad["paises_mundo"]),
                "nota": f"{miles(calidad['paises_con_sismo'] or 0)} de {miles(calidad['paises_mundo'] or 0)} países",
            },
        ],
        "kpis": [
            {"etiqueta": "EVENTOS", "valor": miles(vivos), "nota": "USGS · IGN · EMSC en vivo"},
            {"etiqueta": "ÚLTIMAS 24 H", "valor": miles(n24 or 0), "nota": nota_24},
            {
                "etiqueta": "MEDIA DIARIA",
                "valor": es_num(media or 0),
                "nota": "media diaria de la magnitud",
            },
            {"etiqueta": "FUERTES M≥6", "valor": miles(calidad["fuertes"] or 0), "nota": "magnitud ≥ 6"},
        ],
        "lecturas": [
            {
                "fuente": fila["fuente"],
                "cuando": fila["consulted_at"].strftime("%d %b %H:%M") + " UTC",
                "leidos": int(fila["record_count"] or 0),
            }
            for fila in lecturas
        ],
        "bandas": [
            {"etiqueta": etiqueta, "total": int(bandas[clave] or 0)}
            for etiqueta, clave in (
                ("<2", "m0"),
                ("2–3", "m2"),
                ("3–4", "m3"),
                ("4–5", "m4"),
                ("5–6", "m5"),
                ("≥6", "m6"),
            )
        ],
        "paises": [{"nombre": fila["nombre"], "total": int(fila["total"])} for fila in paises],
        "mayores": [
            {
                "fecha": fila["occurred_at"].strftime("%m-%d"),
                "fuente": fila["source"],
                "mag": numero(fila["mag"]),
                "lugar": (fila["place"] or "")[:48],
            }
            for fila in mayores
        ],
        "cuarentena": [
            {
                "motivo": str(fila["motivo"]).replace("tipo distinto de earthquake: ", ""),
                "total": int(fila["total"]),
            }
            for fila in motivos
        ],
    }


@app.get("/api/estadisticas")
async def estadisticas(
    start: datetime | None = None,
    end: datetime | None = None,
    min_mag: float | None = None,
    country_id: str | None = None,
    subregion: str | None = None,
    mode: str = "live",
    fuentes: str | None = Query(default="usgs"),
):
    ahora = datetime.now(timezone.utc)
    start = normalizar(start)
    end = normalizar(end)
    if start is None and end is None and mode != "replay":
        start = ahora - timedelta(hours=24)
        end = ahora
    pedidas = parsear_fuentes(fuentes)
    if mode == "replay":
        pedidas = ["usgs"]
    where, argumentos = clausula(mode, start, end, min_mag, country_id, subregion, pedidas)
    origen = origen_eventos(mode)
    corte = 4.0 if min_mag is None or min_mag < 4 else min_mag
    where_corte, args_corte = clausula(mode, None, None, corte, country_id, subregion, pedidas)
    reciente_inicio = ahora - timedelta(hours=24)
    if (respuesta := sin_base()) is not None:
        return respuesta
    async with app.state.pool.acquire() as conn:
        resumen = await conn.fetchrow(
            f"""
            SELECT count(*) AS total,
                   count(*) FILTER (WHERE e.mag IS NULL) AS sin_magnitud,
                   count(*) FILTER (WHERE e.depth_km IS NULL) AS sin_profundidad,
                   count(*) FILTER (WHERE e.country_id IS NULL) AS sin_pais,
                   avg(e.mag) FILTER (WHERE e.mag IS NOT NULL) AS media_mag,
                   count(e.mag) AS con_magnitud,
                   avg(e.depth_km) FILTER (WHERE e.depth_km IS NOT NULL) AS media_prof,
                   count(e.depth_km) AS con_profundidad
            FROM {origen} e
            WHERE {where}
            """,
            *argumentos,
        )
        magnitudes = await conn.fetch(
            f"SELECT e.mag FROM {origen} e WHERE {where} AND e.mag IS NOT NULL",
            *argumentos,
        )
        profundidades = await conn.fetch(
            f"SELECT e.depth_km FROM {origen} e WHERE {where} AND e.depth_km IS NOT NULL",
            *argumentos,
        )
        ventanas = await conn.fetch(
            f"""
            SELECT date_trunc('hour', e.occurred_at AT TIME ZONE 'UTC') AS hora,
                   e.country_id, COALESCE(p.admin_name, p.name_es) AS name_es, count(*) AS total
            FROM {origen} e
            LEFT JOIN pais p ON p.country_id = e.country_id
            WHERE {where}
            GROUP BY 1, 2, 3
            ORDER BY 1, 3
            """,
            *argumentos,
        )
        paises_filas = await conn.fetch(
            f"""
            SELECT e.country_id, COALESCE(p.admin_name, p.name_es) AS name_es, count(*) AS total
            FROM {origen} e
            LEFT JOIN pais p ON p.country_id = e.country_id
            WHERE {where}
            GROUP BY 1, 2
            ORDER BY total DESC, 2
            """,
            *argumentos,
        )
        reciente = await conn.fetchval(
            f"""
            SELECT count(*) FROM {origen} e
            WHERE {where_corte} AND e.occurred_at >= ${len(args_corte) + 1} AND e.occurred_at < ${len(args_corte) + 2}
            """,
            *args_corte,
            reciente_inicio,
            ahora,
        )
        historico = await conn.fetchval(
            f"""
            SELECT count(*) FROM {origen} e
            WHERE {where_corte}
              AND e.occurred_at >= ${len(args_corte) + 1}
              AND e.occurred_at < ${len(args_corte) + 2}
            """,
            *args_corte,
            datetime(2025, 1, 1, tzinfo=timezone.utc),
            datetime(2026, 1, 1, tzinfo=timezone.utc),
        )
    tramos_mag: dict[str, int] = {}
    for fila in magnitudes:
        etiqueta = tramo_magnitud(fila["mag"])
        tramos_mag[etiqueta] = tramos_mag.get(etiqueta, 0) + 1
    tramos_prof: dict[str, int] = {}
    for fila in profundidades:
        etiqueta = tramo_profundidad(fila["depth_km"])
        tramos_prof[etiqueta] = tramos_prof.get(etiqueta, 0) + 1
    orden_prof = ["menor de 0 km", "0 a 70 km", "70 a 300 km", "300 km o más"]
    tramos_prof_lista = [
        {"etiqueta": clave, "total": tramos_prof[clave]} for clave in orden_prof if clave in tramos_prof
    ]
    def orden_mag(etiqueta):
        if etiqueta.startswith("menor"):
            return -1
        if etiqueta.startswith("8"):
            return 8
        return int(etiqueta.split(" ")[0])
    horas: dict[str, dict] = {}
    for fila in ventanas:
        inicio = fila["hora"].replace(tzinfo=timezone.utc)
        clave = inicio.isoformat()
        bloque = horas.setdefault(
            clave,
            {"inicio": inicio.isoformat(), "fin": (inicio + timedelta(hours=1)).isoformat(), "total": 0, "paises": []},
        )
        nombre = fila["name_es"] or "Sin país asignado"
        bloque["total"] += fila["total"]
        bloque["paises"].append(
            {"country_id": fila["country_id"], "nombre": nombre, "total": fila["total"]}
        )
    media = (historico or 0) / 365
    variacion = None if media == 0 else (reciente - media) / media * 100
    return {
        "periodo": {
            "start": None if start is None else start.isoformat(),
            "end": None if end is None else end.isoformat(),
            "unidad": "eventos aislados de la reproducción" if mode == "replay" else "eventos de evento_actual",
        },
        "filtros": {
            "min_mag": min_mag,
            "country_id": country_id,
            "subregion": subregion,
            "mode": mode,
        },
        "total": resumen["total"],
        "sin_valor": {
            "magnitud": resumen["sin_magnitud"],
            "profundidad": resumen["sin_profundidad"],
            "pais": resumen["sin_pais"],
        },
        "ventanas": list(horas.values()),
        "por_pais": [
            {
                "country_id": fila["country_id"],
                "nombre": fila["name_es"] or "Sin país asignado",
                "total": fila["total"],
            }
            for fila in paises_filas
        ],
        "magnitud": {
            "nulos": resumen["sin_magnitud"],
            "denominador": resumen["con_magnitud"],
            "media": numero(resumen["media_mag"]),
            "tramos": [
                {"etiqueta": clave, "total": tramos_mag[clave]}
                for clave in sorted(tramos_mag, key=orden_mag)
            ],
        },
        "profundidad": {
            "nulos": resumen["sin_profundidad"],
            "denominador": resumen["con_profundidad"],
            "media": numero(resumen["media_prof"]),
            "unidad": "km",
            "tramos": tramos_prof_lista,
        },
        "comparacion": None if mode == "replay" else {
            "reciente": {
                "inicio": reciente_inicio.isoformat(),
                "fin": ahora.isoformat(),
                "total": reciente,
                "etiqueta": "últimas 24 horas",
            },
            "historico": {
                "anio": 2025,
                "dias": 365,
                "total": historico,
                "media_diaria": media,
            },
            "corte_magnitud": corte,
            "corte_forzado_a_4": min_mag is None or min_mag < 4,
            "country_id": country_id,
            "subregion": subregion,
            "variacion_porcentual": variacion,
            "aviso": "El periodo reciente puede estar incompleto por retrasos de USGS.",
        },
    }

