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
from mando_datos import catalogo_2025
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


async def refrescar_catalogo(app: FastAPI):
    """El CSV de 2025 se baja fuera de la petición: si no, el chequeo de salud no responde."""
    app.state.catalogo_2025 = None
    app.state.catalogo_estado = "pendiente"
    await asyncio.sleep(2)
    while True:
        pool = getattr(app.state, "pool", None)
        if pool is None:
            await asyncio.sleep(10)
            continue
        try:
            async with pool.acquire() as conn:
                tabla = await conn.fetch("SELECT admin_name, name_es FROM pais")
            filas = await asyncio.to_thread(
                catalogo_2025,
                [(fila["admin_name"], fila["name_es"]) for fila in tabla],
            )
        except Exception as exc:
            print(f"Catálogo 2025 no disponible: {exc}", flush=True)
            if app.state.catalogo_2025 is None:
                app.state.catalogo_estado = "error"
            await asyncio.sleep(120)
            continue
        if filas is None and app.state.catalogo_2025 is None:
            app.state.catalogo_estado = "error"
        else:
            app.state.catalogo_2025 = filas
            app.state.catalogo_estado = "listo"
        await asyncio.sleep(6 * 3600)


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
    catalogo = asyncio.create_task(refrescar_catalogo(app))
    try:
        yield
    finally:
        tarea.cancel()
        catalogo.cancel()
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
    try:
        async with asyncio.timeout(2):
            async with pool.acquire() as conn:
                await conn.fetchval("SELECT 1")
                ingesta = await ultima_ingesta(conn)
    except TimeoutError:
        return {"estado": "sin_base", "last_ingestion": None}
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
    """Datos del mismo centro de mando que el notebook. La figura se dibuja en el navegador."""
    if (respuesta := sin_base()) is not None:
        return respuesta
    ahora = datetime.now(timezone.utc)
    async with app.state.pool.acquire() as conn:
        calidad = await conn.fetchrow(
            """
            WITH vivos AS (
                SELECT event_id, mag, depth_km, place, country_id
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
                  WHERE country_id IS NOT NULL) AS paises_con_sismo
            """
        )
        eventos = await conn.fetch(
            """
            SELECT e.source, e.occurred_at, e.mag, e.depth_km, e.lon, e.lat,
                   CASE
                     WHEN e.country_id IS NULL OR btrim(e.country_id) = '' OR e.country_id = 'SIN_PAIS'
                     THEN 'Sin país'
                     ELSE COALESCE(NULLIF(btrim(COALESCE(p.name_es, p.admin_name)), ''), 'Sin país')
                   END AS pais,
                   COALESCE(e.place, '') AS place
            FROM evento_actual e
            LEFT JOIN pais p ON p.country_id = e.country_id
            WHERE e.mode = 'live' AND e.source IN ('usgs', 'ign', 'emsc')
            ORDER BY e.occurred_at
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
        motivos = await conn.fetch(
            """
            SELECT motivo, COUNT(*) AS n
            FROM cuarentena
            GROUP BY motivo
            ORDER BY n DESC
            """
        )
    return {
        "ahora": milis(ahora),
        "calidad": {
            "vivos": int(calidad["vivos"] or 0),
            "campos_llenos": int(calidad["campos_llenos"] or 0),
            "en_cuarentena": int(calidad["en_cuarentena"] or 0),
            "pasaron": int(calidad["pasaron"] or 0),
            "con_version": int(calidad["con_version"] or 0),
            "revisados": int(calidad["revisados"] or 0),
            "paises_mundo": int(calidad["paises_mundo"] or 0),
            "paises_con_sismo": int(calidad["paises_con_sismo"] or 0),
        },
        "eventos": [
            [
                milis(fila["occurred_at"]),
                numero(fila["mag"]),
                numero(fila["depth_km"]),
                numero(fila["lon"]),
                numero(fila["lat"]),
                fila["source"],
                fila["pais"],
                fila["place"],
            ]
            for fila in eventos
        ],
        "catalogo": getattr(app.state, "catalogo_2025", None),
        "catalogo_estado": getattr(app.state, "catalogo_estado", "pendiente"),
        "fuentes": [
            {
                "fuente": fila["fuente"],
                "t": milis(fila["consulted_at"]),
                "n": int(fila["record_count"] or 0),
            }
            for fila in lecturas
        ],
        "cuarentena": [
            {"motivo": fila["motivo"], "n": int(fila["n"])}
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

