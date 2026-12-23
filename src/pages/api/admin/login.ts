import type { APIRoute } from 'astro';
import { getCloudflareEnv } from '../../../lib/cloudflare-env';
import { verifyPassword } from '../../../lib/admin/security';
import { createSession, sessionCookie } from '../../../lib/admin/session';
import { reserveAttempt, safeNext } from '../../../lib/admin/login-guard';

export const POST: APIRoute = async ({ request, redirect }) => {
  const env = getCloudflareEnv();
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return redirect('/admin/login?error=1');
  }
  const password = String(form.get('password') || '').slice(0, 1024);
  const next = safeNext(form.get('next'));
  const back = (query: string) => redirect(`/admin/login?${query}&next=${encodeURIComponent(next)}`);

  if (!env.ADMIN_PASSWORD_HASH || !env.ADMIN_SESSION_SECRET) return back('setup=missing');

  // Count the attempt before the password is checked. If the counter store is down
  // or unreadable the answer is refusal, never a free guess.
  const guard = await reserveAttempt(env.SESSION, request.headers.get('cf-connecting-ip'));
  if (!guard.ok) return back(`error=${guard.reason}`);

  const valid = await verifyPassword(password, env.ADMIN_PASSWORD_HASH);
  await guard.release(valid);
  if (!valid) return back('error=1');

  const token = await createSession(env.ADMIN_SESSION_SECRET);
  return new Response(null, {
    status: 303,
    headers: { location: next, 'set-cookie': sessionCookie(token) },
  });
};
