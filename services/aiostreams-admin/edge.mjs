export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname !== env.ADMIN_HOST || url.pathname !== '/api/v1/dashboard/authorize' ||
        url.search || request.method !== 'GET') {
      return new Response(null, { status: 404 });
    }

    // Access authenticates the service token and sets CF_Authorization itself.
    // The Worker never returns or forwards the assertion from the request.
    if (!request.headers.get('Cf-Access-Jwt-Assertion')) {
      return new Response(null, { status: 401 });
    }

    return Response.json({ origin: env.FLUX_ORIGIN }, { headers: { 'Cache-Control': 'no-store' } });
  },
};
