import type { x402ResourceServer } from "@x402/core/server";
import { paymentMiddleware } from "@x402/express";
import express from "express";
import type { ErrorRequestHandler, Express, RequestHandler } from "express";
import type { Tier } from "../foundry/builder.ts";
import { paidRoute, resourceServer } from "../payments/x402-server.ts";

const BODY_LIMIT = "64kb";
// Well inside the lifetime of the signed transaction, which settles only after the model has answered.
export const LLM_TIMEOUT_MS = 60_000;

const requirePrompt: RequestHandler = (req, res, next) => {
  if (typeof req.body?.prompt === "string") return next();
  res.status(400).json({ error: "prompt must be a string" });
};

// The default handler would answer with a stack trace, and parse errors quote the body.
const refuse: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status: number =
    error?.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500)
    console.error(
      `meter: request failed: ${error instanceof Error ? error.message : error}`,
    );
  res
    .status(status)
    .json({ error: status === 500 ? "internal error" : "bad request" });
};

/**
 * Two paid routes, each at a fixed price: POST /complete {prompt} -> {text} on the 'fast' model for
 * price, and POST /complete-strong on the 'strong' one for strongPrice (twice price unless given).
 * Without an injected paywall the x402 one is mounted. It settles only after a response below 400,
 * so a failed completion is not charged.
 */
export function meterApp(opts: {
  payTo: string;
  price: bigint;
  strongPrice?: bigint;
  complete: (prompt: string, tier: Tier) => Promise<string>;
  paywall?: RequestHandler;
  server?: x402ResourceServer; // for the x402 paywall; the default asks the live facilitator
}): Express {
  const strongPrice = opts.strongPrice ?? 2n * opts.price;
  const paywall =
    opts.paywall ??
    paymentMiddleware(
      {
        "POST /complete": paidRoute(opts.payTo, opts.price, "Brood inference"),
        "POST /complete-strong": paidRoute(
          opts.payTo,
          strongPrice,
          "Brood strong inference",
        ),
      },
      opts.server ?? resourceServer(),
    );
  const app = express();
  const serve =
    (tier: Tier): RequestHandler =>
    async (req, res) => {
      let text: string;
      try {
        text = await opts.complete(req.body.prompt, tier);
      } catch (error) {
        console.error(
          `meter: completion failed: ${error instanceof Error ? error.message : error}`,
        );
        res.status(503).json({ error: "completion unavailable" });
        return;
      }
      res.json({ text });
    };
  // The body is checked first, so a request that cannot be served is never sent for payment.
  app.post(
    "/complete",
    express.json({ limit: BODY_LIMIT }),
    requirePrompt,
    paywall,
    serve("fast"),
  );
  app.post(
    "/complete-strong",
    express.json({ limit: BODY_LIMIT }),
    requirePrompt,
    paywall,
    serve("strong"),
  );
  app.use(refuse);
  return app;
}

/**
 * A completion function for an OpenAI-compatible endpoint, configured by LLM_BASE_URL, optionally
 * LLM_API_KEY, and a model per tier: LLM_MODEL_FAST and LLM_MODEL_STRONG, each falling back to LLM_MODEL.
 */
export function llmComplete(
  env: Record<string, string | undefined>,
  timeoutMs = LLM_TIMEOUT_MS,
): (prompt: string, tier?: Tier) => Promise<string> {
  const key = env.LLM_API_KEY || env.NVIDIA_API_KEY;
  const base =
    env.LLM_BASE_URL ||
    (env.NVIDIA_API_KEY ? "https://integrate.api.nvidia.com/v1" : undefined);
  if (!base) throw new Error("LLM_BASE_URL is not set");
  const fallbackModel =
    env.LLM_MODEL ||
    (env.NVIDIA_API_KEY ? "moonshotai/kimi-k3.1-pro" : "");
  const models: Record<Tier, string> = {
    fast: env.LLM_MODEL_FAST || fallbackModel,
    strong: env.LLM_MODEL_STRONG || fallbackModel,
  };
  if (!models.fast)
    throw new Error("LLM_MODEL_FAST is not set (and neither is LLM_MODEL)");
  if (!models.strong)
    throw new Error("LLM_MODEL_STRONG is not set (and neither is LLM_MODEL)");
  const url = `${base.replace(/\/+$/, "")}/chat/completions`;

  return async (prompt, tier = "fast") => {
    const model = models[tier];
    // Header, parse and upstream errors can all quote the key, so only their kind is reported.
    const failed = (why: string) => new Error(`LLM request failed: ${why}`);
    const kind = (error: unknown) =>
      failed(error instanceof Error ? error.name : "unknown error");
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch((error: unknown) => {
      throw kind(error);
    });
    if (!res.ok) throw failed(`HTTP ${res.status}`);
    const body = (await res.json().catch((error: unknown) => {
      throw kind(error);
    })) as { choices?: { message?: { content?: unknown } }[] } | null;
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string")
      throw new Error("LLM response has no text content");
    return content;
  };
}
