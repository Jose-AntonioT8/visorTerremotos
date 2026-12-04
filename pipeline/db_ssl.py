"""SSL arg for asyncpg when connecting to Supabase Session Pooler."""

import os
import ssl


def es_fallo_de_clave(exc: BaseException) -> bool:
    """Login rechazado o cortacircuitos de Supabase por demasiados fallos."""
    texto = str(exc).lower()
    return any(
        marca in texto
        for marca in (
            "circuitbreaker",
            "too many authentication",
            "password authentication failed",
            "authentication failed",
            "tenant/user",
        )
    )


def postgres_ssl_arg():
    if os.environ.get("POSTGRES_SSL", "").lower() not in ("1", "true", "require"):
        return None
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx
