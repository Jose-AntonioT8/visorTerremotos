"""Catálogo USGS 2025 del centro de mando, con el mismo país por lugar que el notebook."""

from __future__ import annotations

import csv
import io
import re
import time
import urllib.request
from datetime import datetime, timezone

ESTADOS_USA = {
    "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut",
    "delaware", "florida", "hawaii", "idaho", "illinois", "indiana", "iowa", "kansas",
    "kentucky", "louisiana", "maine", "maryland", "massachusetts", "michigan", "minnesota",
    "mississippi", "missouri", "montana", "nebraska", "nevada", "new hampshire", "new jersey",
    "new mexico", "new york", "north carolina", "north dakota", "ohio", "oklahoma", "oregon",
    "pennsylvania", "rhode island", "south carolina", "south dakota", "tennessee", "texas",
    "utah", "vermont", "virginia", "washington", "west virginia", "wisconsin", "wyoming",
    "district of columbia", "ca",
}
ALIAS_LUGAR = {
    "timor leste": "Timor Oriental", "burma (myanmar)": "Birmania", "burma": "Birmania",
    "western xizang": "China", "xizang": "China", "guam": "Estados Unidos",
    "northern mariana islands": "Estados Unidos", "u.s. virgin islands": "Estados Unidos",
    "american samoa": "Estados Unidos", "mx": "México", "tonga": "Tonga",
    "micronesia": "Micronesia", "federated states of micronesia": "Micronesia",
    "wallis and futuna": "Francia", "guadeloupe": "Francia", "martinique": "Francia",
    "svalbard and jan mayen": "Noruega", "cayman islands": "Islas Caimán", "malta": "Malta",
    "samoa": "Samoa", "palau": "Palaos", "bermuda": "Bermudas",
    "mauritius - reunion": "Mauricio", "anguilla": "Anguila",
    "antigua and barbuda": "Antigua y Barbuda", "barbados": "Barbados", "dominica": "Dominica",
    "grenada": "Granada", "saint kitts and nevis": "San Cristóbal y Nieves",
    "saint vincent and the grenadines": "San Vicente y las Granadinas",
    "saint eustatius and saba": "Caribe Neerlandés",
}
PISTAS_FIJAS = [
    ("kermadec", "Nueva Zelanda"), ("kuril", "Rusia"), ("macquarie", "Australia"),
    ("loyalty islands", "Nueva Caledonia"), ("banda sea", "Indonesia"), ("celebes sea", "Indonesia"),
    ("easter island", "Chile"), ("galapagos", "Ecuador"), ("revilla gigedo", "México"),
    ("tibetan", "China"), ("xizang", "China"), ("okhotsk", "Rusia"), ("azores", "Portugal"),
    ("severnaya zemlya", "Rusia"), ("franz josef", "Rusia"), ("socotra", "Yemen"),
    ("entrecasteaux", "Papúa Nueva Guinea"), ("hubbard glacier", "Estados Unidos"),
    ("chagos", "Reino Unido"), ("ascension", "Reino Unido"), ("saint helena", "Reino Unido"),
    ("tristan da cunha", "Reino Unido"), ("south georgia", "Reino Unido"), ("falkland", "Islas Malvinas"),
    ("prince edward", "Sudáfrica"), ("bouvet", "Noruega"), ("south sandwich", "Islas Sandwich del Sur"),
    ("sumatra", "Indonesia"), ("timor", "Timor Oriental"), ("mariana", "Estados Unidos"),
    ("philippine", "Filipinas"), ("vancouver", "Canadá"), ("reunion", "Francia"),
    ("reykjanes", "Islandia"), ("tonga", "Tonga"),
]
_CACHE = {"clave": None, "filas": None, "hasta": 0.0}


def _pistas(por_nombre: dict[str, str]):
    pistas = list(PISTAS_FIJAS)
    pistas.extend(por_nombre.items())
    pistas.extend((estado, "Estados Unidos") for estado in ESTADOS_USA)
    unicas = sorted(set(pistas), key=lambda par: len(par[0]), reverse=True)
    return unicas


def pais_de_lugar(place: str, por_nombre: dict[str, str], pistas) -> str:
    texto = str(place or "").strip()
    texto = re.sub(r"\s+earthquake$", "", texto, flags=re.I).strip()
    texto = re.sub(r"^\d{4}\s+", "", texto).strip()
    sufijo = re.sub(r"\s+region$", "", texto.split(",")[-1], flags=re.I).strip()
    clave = sufijo.casefold()
    if clave in ALIAS_LUGAR:
        return ALIAS_LUGAR[clave]
    if clave in ESTADOS_USA:
        return "Estados Unidos"
    if clave in por_nombre:
        return por_nombre[clave]
    busqueda = texto.casefold()
    for aguja, nombre in pistas:
        if re.search(rf"\b{re.escape(aguja)}\b", busqueda):
            return nombre
    return "Sin país"


def _numero(texto: str):
    if texto is None or str(texto).strip() == "":
        return None
    try:
        return float(texto)
    except ValueError:
        return None


def _milis(texto: str) -> int:
    valor = texto.strip()
    if valor.endswith("Z"):
        valor = valor[:-1] + "+00:00"
    momento = datetime.fromisoformat(valor)
    if momento.tzinfo is None:
        momento = momento.replace(tzinfo=timezone.utc)
    return int(momento.timestamp() * 1000)


def catalogo_2025(paises: list[tuple[str | None, str | None]]):
    """Filas [t, mag, depth, lon, lat, país, lugar]. None si USGS no responde y no hay copia."""
    por_nombre = {
        str(admin or "").strip().casefold(): (str(nombre or "").strip() or str(admin or "").strip())
        for admin, nombre in paises
        if str(admin or "").strip()
    }
    clave = tuple(sorted(por_nombre.items()))
    ahora = time.time()
    if _CACHE["filas"] is not None and _CACHE["clave"] == clave and ahora < _CACHE["hasta"]:
        return _CACHE["filas"]
    try:
        filas = _descargar(por_nombre)
    except Exception:
        return _CACHE["filas"]
    _CACHE["clave"] = clave
    _CACHE["filas"] = filas
    _CACHE["hasta"] = ahora + 6 * 3600
    return filas


def _descargar(por_nombre: dict[str, str]):
    url = (
        "https://earthquake.usgs.gov/fdsnws/event/1/query?format=csv"
        "&starttime=2025-01-01&endtime=2026-01-01&minmagnitude=4&eventtype=earthquake"
    )
    peticion = urllib.request.Request(url, headers={"User-Agent": "observatorio-sismico"})
    with urllib.request.urlopen(peticion, timeout=120) as respuesta:
        texto = respuesta.read().decode("utf-8")
    pistas = _pistas(por_nombre)
    filas = []
    for fila in csv.DictReader(io.StringIO(texto)):
        lugar = fila.get("place") or ""
        filas.append([
            _milis(fila["time"]),
            _numero(fila.get("mag")),
            _numero(fila.get("depth")),
            _numero(fila.get("longitude")),
            _numero(fila.get("latitude")),
            pais_de_lugar(lugar, por_nombre, pistas),
            lugar,
        ])
    return filas
