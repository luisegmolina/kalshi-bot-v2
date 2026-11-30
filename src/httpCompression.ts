import zlib from "zlib";
import type { NextFunction, Request, RequestHandler, Response } from "express";

const COMPRESSIBLE_RE =
  /^(?:text\/|application\/(?:json|javascript|ecmascript|xml|xhtml\+xml|x-ipynb\+json)|image\/svg\+xml)/i;

export interface GzipCompressionOptions {
  /** Minimum payload size in bytes before gzip is applied (default: 2048). */
  thresholdBytes?: number;
  /** Zlib compression level 1-9 (default: 5 — fast CPU, ~75% size reduction on JSON/HTML/JS). */
  level?: number;
}

function acceptsGzip(req: Request): boolean {
  const raw = String(req.headers["accept-encoding"] || "").toLowerCase();
  if (!raw.includes("gzip")) return false;
  // Respect explicit gzip;q=0 opt-out
  if (/gzip\s*;\s*q\s*=\s*0(?:\.0+)?(?:\s*,|\s*$)/.test(raw)) return false;
  return true;
}

function isCompressibleContentType(ct: string): boolean {
  const clean = ct.split(";")[0].trim().toLowerCase();
  if (!clean || clean === "text/event-stream") return false;
  return COMPRESSIBLE_RE.test(clean);
}

/**
 * Lightweight zero-dependency Express gzip compression middleware for buffered
 * `res.send` / `res.json` responses. Leaves streaming routes (`res.write` / SSE)
 * untouched so real-time ticks and chunked CSV exports stream without delay.
 */
export function createGzipCompressionMiddleware(options: GzipCompressionOptions = {}): RequestHandler {
  const threshold = Math.max(256, Math.trunc(options.thresholdBytes ?? 2048));
  const level = Math.max(1, Math.min(9, Math.trunc(options.level ?? 5)));

  return function gzipCompressionMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (req.method === "HEAD" || !acceptsGzip(req)) {
      next();
      return;
    }

    const originalSend = res.send.bind(res);
    let handled = false;

    res.send = function compressedSend(body?: any): Response {
      if (handled || res.headersSent) {
        return originalSend(body);
      }
      handled = true;

      if (body === undefined || body === null) {
        return originalSend(body);
      }
      if (res.getHeader("Content-Encoding")) {
        return originalSend(body);
      }

      const contentType = String(res.getHeader("Content-Type") || "");
      let buf: Buffer;
      let effectiveContentType = contentType;

      if (Buffer.isBuffer(body)) {
        buf = body;
      } else if (typeof body === "string") {
        buf = Buffer.from(body, "utf8");
        if (!effectiveContentType) effectiveContentType = "text/html; charset=utf-8";
      } else if (typeof body === "object") {
        buf = Buffer.from(JSON.stringify(body), "utf8");
        if (!effectiveContentType) {
          effectiveContentType = "application/json; charset=utf-8";
          res.setHeader("Content-Type", effectiveContentType);
        }
      } else {
        return originalSend(body);
      }

      if (buf.length < threshold || !isCompressibleContentType(effectiveContentType)) {
        return originalSend(body);
      }

      try {
        const compressed = zlib.gzipSync(buf, { level });
        if (compressed.length >= buf.length) {
          return originalSend(body);
        }
        res.vary("Accept-Encoding");
        res.setHeader("Content-Encoding", "gzip");
        res.removeHeader("Content-Length");
        res.setHeader("Content-Length", String(compressed.length));
        return originalSend(compressed);
      } catch {
        return originalSend(body);
      }
    } as Response["send"];

    next();
  };
}
