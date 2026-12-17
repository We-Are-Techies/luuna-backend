interface GoogleOAuthConfig {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

export async function getGoogleProfile(
  config: GoogleOAuthConfig,
  code: string,
  verifier: string,
) {
  const exchange = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      code,
      code_verifier: verifier,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.callbackUrl,
      grant_type: 'authorization_code',
    }),
  });
  if (!exchange.ok) throw new Error('Google code exchange failed');
  const token = (await exchange.json()) as { access_token?: unknown };
  if (typeof token.access_token !== 'string' || !token.access_token) {
    throw new Error('Google did not return an access token');
  }

  const response = await fetch(
    'https://openidconnect.googleapis.com/v1/userinfo',
    {
      headers: { Authorization: `Bearer ${token.access_token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw new Error('Google profile lookup failed');
  const info = (await response.json()) as {
    email?: unknown;
    email_verified?: unknown;
    name?: unknown;
    hd?: unknown;
  };
  const email =
    typeof info.email === 'string' ? info.email.trim().toLowerCase() : '';
  // Email-based sign-in requires Google to be authoritative for the address.
  const domain = email.split('@')[1];
  if (
    !domain ||
    info.email_verified !== true ||
    (domain !== 'gmail.com' && info.hd !== domain)
  ) {
    throw new Error('Google did not verify ownership of this address');
  }
  return {
    email,
    displayName: typeof info.name === 'string' ? info.name : undefined,
  };
}
