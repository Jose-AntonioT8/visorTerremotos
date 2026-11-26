/**
 * Reenvía /api/* a la API en Render (Kafka + productor + consumidor + uvicorn).
 * No consulta IGN/USGS/EMSC aquí: esas lecturas las hace el servicio `api`.
 */
const API_UPSTREAM = "https://visor-terremotos-api.onrender.com";

export default async (request) => {
  const incoming = new URL(request.url);
  if (request.method !== "GET" || !incoming.pathname.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "No encontrado" }), {
      status: 404,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  try {
    const upstream = await fetch(API_UPSTREAM + incoming.pathname + incoming.search, {
      method: "GET",
      headers: {
        "user-agent": "observatorio-proxy",
      },
    });
    const headers = new Headers();
    const contentType = upstream.headers.get("content-type");
    if (contentType) headers.set("content-type", contentType);
    headers.set("cache-control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return new Response(JSON.stringify({ error: "La API en Render no está accesible" }), {
      status: 502,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
};
