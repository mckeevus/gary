export async function onRequestGet() {
  return Response.json(
    { ok: true, service: "gary", oauth: "not_configured" },
    { headers: { "cache-control": "no-store" } },
  );
}
