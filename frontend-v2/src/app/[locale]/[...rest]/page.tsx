import { notFound } from 'next/navigation';
import { connection } from 'next/server';

/**
 * ★★ A URL NO ROUTE MATCHES (dev 06.12: 14 CSP errors on the 404).
 *
 * Without this, an unmatched URL got Next's built-in 404: HTML built once at build time, so its
 * scripts carry no nonce and the CSP refuses every one. Caught here instead, the 404 is rendered
 * per request inside the locale layout - with the request's nonce, the app's styles and language
 * - by `[locale]/not-found.tsx`. `connection()` keeps it from ever being prerendered.
 */
export default async function Unmatched(): Promise<never> {
  await connection();
  notFound();
}
