// A tiny Worker used only by `npm run translate:ui`: it passes texts to Cloudflare's translation model.
// Run it with `npx wrangler dev --config scripts/translator/wrangler.jsonc --port 8799` (never deployed).
export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('POST { model, input }', { status: 405 });
    const { model, input } = await request.json();
    if (!/^@cf\/ai4bharat\//.test(String(model || ''))) return Response.json({ error: 'translation models only' }, { status: 400 });
    try { return Response.json(await env.AI.run(model, input)); } catch (err) { return Response.json({ error: err.message }, { status: 502 }); }
  },
};
