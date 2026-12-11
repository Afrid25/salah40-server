// A stand-in for Google's servers. BetterAuth runs its real redirect flow; only the code exchange is answered here.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const part = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');

/** A code stands for a Google account. */
export const codeFor = (email, extra = {}) => part({ sub: `google-${email}`, email, email_verified: true, name: 'Google Name', ...extra });

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input?.url ?? input) !== TOKEN_URL) return realFetch(input, init);
  const code = new URLSearchParams(String(init.body)).get('code');
  const claims = JSON.parse(Buffer.from(code, 'base64url'));
  return Response.json({ access_token: 'x', token_type: 'Bearer', expires_in: 3600, id_token: `${part({ alg: 'none' })}.${part(claims)}.x` });
};

const jar = (res) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

/** Presses the Google button and comes back. Returns where the browser ends up, and any session cookie. */
export async function googleSignIn(url, origin, email, { portal, meanwhile, ...claims } = {}) {
  const started = await realFetch(`${url}/auth/sign-in/social`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ provider: 'google', callbackURL: '/', errorCallbackURL: '/', disableRedirect: true, ...(portal && { additionalData: { portal } }) }),
  });
  const state = new URL((await started.json()).url).searchParams.get('state');
  await meanwhile?.();
  const back = await realFetch(`${url}/auth/callback/google?${new URLSearchParams({ state, ...(claims.error ? { error: claims.error } : { code: codeFor(email, claims) }) })}`, { redirect: 'manual', headers: { cookie: jar(started) } });
  const location = new URL(back.headers.get('location'), origin);
  const session = back.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => /session_token=./.test(c));
  return { status: back.status, path: location.pathname, error: location.searchParams.get('error'), cookie: session };
}
