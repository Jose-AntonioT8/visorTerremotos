/**
 * Ping periódico a la API en Render Free para evitar el spin-down (~15 min).
 * Programado en netlify.toml cada 10 minutos.
 */
const API_SALUD = "https://visor-terremotos-api.onrender.com/api/salud";

export default async () => {
  try {
    const upstream = await fetch(API_SALUD, {
      method: "GET",
      headers: { "user-agent": "observatorio-keepalive" },
    });
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") || "application/json" },
    });
  } catch (error) {
    return new Response(JSON.stringify({ error: String(error) }), {
      status: 502,
      headers: { "content-type": "application/json" },
    });
  }
};
