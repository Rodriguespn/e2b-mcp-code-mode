/**
 * Structured logging via pino (https://getpino.io).
 *
 * Config:
 *   LOG_LEVEL  = trace | debug | info | warn | error | fatal | silent  (default: info)
 *   LOG_FORMAT = json | pretty                                          (default: json)
 *
 * Logs go to stderr (fd 2) so stdout stays clean. Use pino idiomatically —
 * `log.info({ field: value }, "message")`. Never log raw credentials; use
 * redactToken / redactPrincipal for anything derived from a key or token.
 */

import pino from "pino";

const level = process.env.LOG_LEVEL ?? "info";

export const log =
  process.env.LOG_FORMAT === "pretty"
    ? pino({
        level,
        transport: {
          target: "pino-pretty",
          options: { destination: 2, colorize: true, translateTime: "SYS:HH:MM:ss.l" },
        },
      })
    : pino({ level }, pino.destination(2));

/** Redact a secret to a short, non-reversible hint (never the full value). */
export function redactToken(token?: string): string | undefined {
  if (!token) return undefined;
  return token.length <= 8 ? "***" : `${token.slice(0, 4)}…${token.slice(-2)}`;
}

/** Redact a pool principal: `apikey:<key>` hides the key; `oauth:<sub>` is safe. */
export function redactPrincipal(principal?: string): string | undefined {
  if (!principal) return undefined;
  if (principal.startsWith("apikey:")) return `apikey:${redactToken(principal.slice("apikey:".length))}`;
  return principal;
}
