// Gary OAuth callback skeleton.
// Deliberately inert until the Hevy app exists and its client credentials
// are configured as Cloudflare secrets. It never logs, stores or echoes
// authorization codes or tokens.
export async function onRequestGet() {
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Gary is warming up</title></head>
<body style="font-family:system-ui,sans-serif;background:#22252b;color:#f4ead8;padding:48px 24px">
<h1>Gary is warming up.</h1>
<p>Hevy connections are not switched on yet. Nothing was connected and nothing was stored.</p>
<p><a href="/" style="color:#ff7a1a">Back to gary.fit</a></p>
</body></html>`,
    {
      status: 501,
      headers: {
        "content-type": "text/html; charset=UTF-8",
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
      },
    },
  );
}
