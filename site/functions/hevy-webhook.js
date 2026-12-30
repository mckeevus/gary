// Gary Hevy webhook skeleton.
// Deliberately inert until the Hevy app exists and signed webhook
// verification is configured with the client secret. It does not read,
// store or process request bodies in this state.
export async function onRequestPost() {
  return Response.json(
    { ok: false, status: "not_configured" },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

export async function onRequestGet() {
  return Response.json(
    { ok: false, status: "method_not_allowed" },
    { status: 405, headers: { allow: "POST", "cache-control": "no-store" } },
  );
}
