import type { RequestHandler } from "express";
import { MESSAGES } from "@truckbeez/shared";
import { sendError } from "./routing/router.js";

export interface RateLimitOptions {
  /** Requests a client may make in one window. */
  max: number;
  windowMs: number;
  /**
   * Most clients tracked at once. When every slot holds a live window, a new client is
   * refused rather than let through, so a flood from many addresses can't run up the
   * HERE bill or the API's memory (fail closed).
   */
  maxClients?: number;
  /** Driver-facing 429 text. Defaults to the route-planning one. */
  message?: string;
  now?: () => number;
}

export const DEFAULT_MAX_CLIENTS = 100_000;

/**
 * BR-75: fixed-window rate limit per client address, answered with 429 RATE_LIMITED and a
 * Retry-After header (docs/sdlc/06-api-specification.md).
 *
 * State lives in this process, so with N replicas a client can make up to N × max requests
 * per window. A shared Redis limiter (threat model T14) and a per-user limit (once accounts
 * land, BR-3/BR-45) are follow-ups.
 */
export function createRateLimiter({
  max,
  windowMs,
  maxClients = DEFAULT_MAX_CLIENTS,
  message = MESSAGES.rateLimited,
  now = Date.now,
}: RateLimitOptions): RequestHandler {
  const windows = new Map<string, { start: number; count: number }>();
  let lastSweep = now();

  const sweep = (t: number) => {
    for (const [key, w] of windows) {
      if (t - w.start >= windowMs) windows.delete(key);
    }
    lastSweep = t;
  };

  return (req, res, next) => {
    const t = now();
    if (t - lastSweep >= windowMs) sweep(t);

    const key = clientKey(req.ip);
    let w = windows.get(key);
    if (!w || t - w.start >= windowMs) {
      if (!w && windows.size >= maxClients) sweep(t);
      if (!w && windows.size >= maxClients) {
        res.set("Retry-After", String(Math.max(1, Math.ceil(windowMs / 1000))));
        sendError(res, 429, "RATE_LIMITED", message);
        return;
      }
      w = { start: t, count: 0 };
      windows.set(key, w);
    }

    w.count += 1;
    if (w.count > max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((w.start + windowMs - t) / 1000))));
      sendError(res, 429, "RATE_LIMITED", message);
      return;
    }
    next();
  };
}

/**
 * The bucket a request counts against. IPv4-mapped IPv6 addresses count as their IPv4
 * address, and IPv6 addresses count by their /64 prefix, because one subscriber is
 * usually handed a whole /64 and could otherwise rotate addresses to dodge the limit.
 */
export function clientKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;

  const address = ip.split("%")[0].toLowerCase();
  const [head, tail] = address.includes("::") ? address.split("::", 2) : [address, undefined];
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const groups =
    tail === undefined
      ? headParts
      : [...headParts, ...Array<string>(Math.max(0, 8 - headParts.length - tailParts.length)).fill("0"), ...tailParts];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}
