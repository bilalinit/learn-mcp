import {
  type CallToolResult,
  type InputRequiredResult,
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { UserState } from "../do/user-state";
import { getUserStateStub } from "../do/user-state-helpers";
import type { ToolErrorType } from "./tool-errors";

/**
 * Step 19 destructive-action confirmations (SECURITY.md R3/R4).
 *
 * A gated tool never acts on its first call. It returns `input_required` with
 * a form-mode elicitation (clients that declared `elicitation.form`), or —
 * for clients without elicitation — a normal result carrying a sealed
 * `confirmationToken` the second call must echo back (the two-call fallback).
 * Both paths share one verification: the SDK seam verifies the sealed
 * `requestState` before the handler runs, and this module re-checks the
 * decoded payload against the live tenant, the tool, and a hash of the
 * semantic arguments, plus the user's typed confirmation word.
 *
 * The expected word is never returned in `structuredContent`: it appears
 * only inside the human-facing text summary (and the elicitation form), so a
 * machine-readable result cannot hand the answer to whatever injected text
 * is steering the model. The two-call fallback is ultimately honor-system
 * against a compromised client/model — only the host-rendered elicitation
 * form is a true out-of-band gate (see SECURITY.md R1/R3).
 *
 * The codec `bind` callback cannot see the tool or its arguments (its
 * `ServerContext` only knows the method, `tools/call`), so the bind pins
 * company+user — via a per-request closure over the verified tenant, built in
 * `createServer` — and the sealed payload pins the tool and arguments. A
 * confirmation minted for one company, user, tool, or argument set is refused
 * for any other, and expiry (300s) is enforced by the codec.
 */

export const CONFIRMATION_TTL_SECONDS = 300;
export const CONFIRMATION_KEY_MIN_BYTES = 32;

export interface ConfirmationPayloadV1 {
  v: 1;
  tool: string;
  orgId: string;
  userId: string;
  /** SHA-256 hex of the canonical semantic arguments (confirmation fields excluded). */
  argsHash: string;
  /** Present only for `bulk_import_orders`: the parsed CSV row count. */
  rowCount?: number;
  /**
   * Single-use nonce: the confirming call consumes it in the caller's
   * `UserState` Durable Object, so a sealed confirmation cannot be replayed
   * to repeat the action (for example a second bulk import) within its TTL.
   */
  jti: string;
}

export interface ConfirmationTenant {
  orgId: string;
  userId: string;
}

export type ConfirmationCodec = ReturnType<
  typeof createRequestStateCodec<ConfirmationPayloadV1>
>;

/**
 * A per-request confirmation gate: the codec whose `bind` closure captured
 * this request's verified tenant, plus that same tenant for payload checks.
 * Created once per MCP request in `createServer` and shared between the
 * server's `requestState.verify` hook and the gated tools of that request —
 * which is exactly what makes a replay under a different tenant fail the bind
 * check on the retry request's fresh codec.
 */
export interface ConfirmationGate {
  codec: ConfirmationCodec;
  tenant: ConfirmationTenant;
}

/** Structural view of the parts of a tool-handler context the gate reads. */
export interface ConfirmationContextLike {
  mcpReq: {
    inputResponses?: Record<string, unknown>;
    requestState: <T>() => T | undefined;
    // Typed loosely on purpose: the SDK envelope alias is structurally `{}`,
    // so the gate reads capability keys through its own record guard below.
    envelope?: unknown;
    _meta?: unknown;
  };
}

export type ConfirmationEvaluation =
  | { status: "confirmed" }
  | { status: "refused"; message: string; errorType?: ToolErrorType }
  | {
      status: "required";
      result: InputRequiredResult | CallToolResult;
    };

const confirmTextSchema = z.object({
  confirmText: z.string().max(256),
});

/** Bounded input fields every gated tool adds to its input schema. */
export const confirmationTokenInputField = z
  .string()
  .max(8192)
  .optional()
  .describe(
    "Sealed confirmation token returned by this tool's first call. Send it back unchanged on the confirming call."
  );
export const confirmTextInputField = z
  .string()
  .max(256)
  .optional()
  .describe(
    "The exact confirmation word the first call asked the user to type, relayed verbatim."
  );

/** Generic refusal text: never echoes tokens, expected words, or payloads. */
export const CONFIRMATION_REFUSED_MESSAGE =
  "Refused: this confirmation is missing, invalid, expired, or does not match this user, company, tool, and arguments. Call the tool again and confirm the action it describes.";

/**
 * Resolve the HMAC key for confirmation sealing, failing closed: a missing or
 * short `REQUEST_STATE_SECRET` is a server configuration error, never a
 * fallback to unsigned state. The secret value is never included in errors.
 */
export function resolveConfirmationSecret(secret: string | undefined): string {
  const trimmed = secret?.trim() ?? "";
  const byteLength = new TextEncoder().encode(trimmed).byteLength;
  if (byteLength < CONFIRMATION_KEY_MIN_BYTES) {
    throw new Error(
      "REQUEST_STATE_SECRET must be configured with at least 32 bytes. Set it as a Worker secret (see SECURITY.md rotation)."
    );
  }
  return trimmed;
}

/**
 * Create the per-request gate. `bind` reads only the closure tenant — see the
 * module comment for why the tool/argument binding lives in the payload.
 */
export function createConfirmationGate(
  secret: string | undefined,
  tenant: ConfirmationTenant
): ConfirmationGate {
  const codec = createRequestStateCodec<ConfirmationPayloadV1>({
    key: resolveConfirmationSecret(secret),
    ttlSeconds: CONFIRMATION_TTL_SECONDS,
    bind: () => `${tenant.orgId}\0${tenant.userId}`,
  });
  return {
    codec,
    tenant: { orgId: tenant.orgId, userId: tenant.userId },
  };
}

/** Deterministic JSON with sorted object keys, so argument hashes are stable. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Hash the semantic arguments a confirmation binds (never the confirmation fields). */
export async function canonicalArgsHash(semantic: unknown): Promise<string> {
  return sha256Hex(stableStringify(semantic));
}

/**
 * Whether this client positively declared form elicitation
 * (`elicitation.form`, or a bare `elicitation: {}` which the SDK reads as form
 * support). Absent capability information means *unknown*, and unknown takes
 * the two-call fallback — it works on every client because the model relays
 * the user's typed word, whereas a push elicitation the client cannot answer
 * would strand the flow.
 */
export function clientSupportsFormElicitation(
  ctx: ConfirmationContextLike
): boolean {
  for (const meta of [ctx.mcpReq.envelope, ctx.mcpReq._meta]) {
    if (typeof meta !== "object" || meta === null) {
      continue;
    }
    const capabilities = (meta as Record<string, unknown>)[
      "io.modelcontextprotocol/clientCapabilities"
    ] as { elicitation?: { form?: unknown; url?: unknown } } | undefined;
    const elicitation = capabilities?.elicitation;
    if (!elicitation || typeof elicitation !== "object") {
      continue;
    }
    if (elicitation.form !== undefined) {
      return true;
    }
    if (elicitation.url === undefined) {
      // Bare `elicitation: {}` — the pre-mode declaration, read as form.
      return true;
    }
  }
  return false;
}

function payloadMatches(
  payload: ConfirmationPayloadV1 | undefined,
  gate: ConfirmationGate,
  tool: string,
  argsHash: string,
  rowCount: number | undefined
): boolean {
  if (!payload || payload.v !== 1) {
    return false;
  }
  if (payload.tool !== tool) {
    return false;
  }
  if (payload.orgId !== gate.tenant.orgId || payload.userId !== gate.tenant.userId) {
    return false;
  }
  if (payload.argsHash !== argsHash) {
    return false;
  }
  if (payload.rowCount !== undefined && payload.rowCount !== rowCount) {
    return false;
  }
  return true;
}

/**
 * Build the single-use nonce consumer backed by the caller's `UserState`
 * Durable Object (keyed by the verified tenant, like every other DO access).
 * A missing binding throws in `getUserStateStub`, which the gate treats as
 * "not consumed" — fail closed.
 */
export function confirmationNonceConsumer(
  userStateNamespace: DurableObjectNamespace<UserState> | undefined,
  tenant: ConfirmationTenant
): (jti: string) => Promise<boolean> {
  return async (jti) => {
    const stub = getUserStateStub(userStateNamespace, tenant);
    return stub.consumeConfirmationNonce(jti);
  };
}

async function consumePayloadNonce(
  params: EvaluateConfirmationParams,
  payload: ConfirmationPayloadV1
): Promise<ConfirmationEvaluation> {
  if (params.consumeNonce) {
    let consumed = false;
    try {
      consumed = await params.consumeNonce(payload.jti);
    } catch {
      consumed = false;
    }
    if (!consumed) {
      return { status: "refused", message: CONFIRMATION_REFUSED_MESSAGE };
    }
  }
  return { status: "confirmed" };
}

export interface EvaluateConfirmationParams {
  ctx: ConfirmationContextLike;
  gate: ConfirmationGate;
  tool: string;
  /** Semantic arguments to hash-bind (confirmation fields already excluded by the caller). */
  semantic: unknown;
  argsHash: string;
  /** The exact word the user must type (an identifier the user already knows, never a secret). */
  expectedText: string;
  /** Human-readable consequence statement shown to the user. */
  message: string;
  /** Two-call fallback arguments from the tool input, when present. */
  fallbackToken?: string;
  confirmTextArg?: string;
  /** Parsed row count for `bulk_import_orders`; bound into the payload when set. */
  rowCount?: number;
  /**
   * Optional single-use nonce sink (the caller's `UserState` DO). Called only
   * after payload and typed-word checks pass; returning `false` (nonce
   * already consumed, or store unavailable — fail closed) refuses the call.
   */
  consumeNonce?: (jti: string) => Promise<boolean>;
  /**
   * L6: optional pre-consume check (the write rate limit). Runs after payload
   * and typed-word checks pass but BEFORE the nonce is burned, so a
   * rate-limit refusal never destroys an otherwise-valid confirmation.
   * Return a typed refusal or undefined to proceed to consumption.
   */
  beforeNonceConsume?: () => Promise<{ message: string; errorType: ToolErrorType } | undefined>;
}

/** Run the L6 pre-consume check; a returned message refuses without burning the nonce. */
async function runBeforeNonceConsume(
  params: EvaluateConfirmationParams
): Promise<ConfirmationEvaluation | undefined> {
  if (!params.beforeNonceConsume) {
    return undefined;
  }
  try {
    const refusal = await params.beforeNonceConsume();
    return refusal ? { status: "refused", ...refusal } : undefined;
  } catch {
    return { status: "refused", message: CONFIRMATION_REFUSED_MESSAGE, errorType: "internal" };
  }
}

/**
 * Decide one gated call: already confirmed (proceed), confirmation needed
 * (return the `required` result and write nothing), or refused (wrong/missing/
 * expired/mismatched confirmation — write nothing). Callers must run their
 * live role re-checks *before* this, on every call including the retry.
 */
export async function evaluateConfirmation(
  params: EvaluateConfirmationParams
): Promise<ConfirmationEvaluation> {
  const { ctx, gate, tool, argsHash, expectedText, message, rowCount } = params;

  const accepted = acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmTextSchema);
  if (accepted === undefined) {
    // An explicit decline/cancel is a decision, not a missing answer: refuse
    // cleanly instead of re-asking in a loop until the client's round cap.
    const confirmResponse = ctx.mcpReq.inputResponses?.confirm as
      | { action?: unknown }
      | undefined;
    if (
      confirmResponse &&
      (confirmResponse.action === "decline" ||
        confirmResponse.action === "cancel")
    ) {
      // M1: a decline is a decision. When the seam verified a payload that
      // matches this call, burn its single-use nonce now — otherwise the
      // same sealed state could be replayed via the fallback path after
      // the user said no. Consumption failure still refuses (declined).
      let declinedPayload: ConfirmationPayloadV1 | undefined;
      try {
        declinedPayload = ctx.mcpReq.requestState<ConfirmationPayloadV1>();
      } catch {
        declinedPayload = undefined;
      }
      if (
        declinedPayload !== undefined &&
        payloadMatches(declinedPayload, gate, tool, argsHash, rowCount) &&
        params.consumeNonce
      ) {
        try {
          await params.consumeNonce(declinedPayload.jti);
        } catch {
          // Already-refusing below; a failed burn must not change the outcome.
        }
      }
      return {
        status: "refused",
        message:
          "Confirmation declined. Nothing was changed; call the tool again only if you want to start the confirmation over.",
      };
    }
  }
  if (accepted !== undefined) {
    // Elicitation path: the seam has already verified the echoed
    // `requestState` string against this request's bind before this handler
    // ran; the decoded payload is handed over by the accessor. A direct
    // `inputResponses` injection without state has no payload and is refused.
    let payload: ConfirmationPayloadV1 | undefined;
    try {
      payload = ctx.mcpReq.requestState<ConfirmationPayloadV1>();
    } catch {
      payload = undefined;
    }
    if (
      payload !== undefined &&
      payloadMatches(payload, gate, tool, argsHash, rowCount) &&
      accepted.confirmText.trim() === expectedText
    ) {
      const preConsumeRefusal = await runBeforeNonceConsume(params);
      if (preConsumeRefusal) {
        return preConsumeRefusal;
      }
      return await consumePayloadNonce(params, payload);
    }
    return { status: "refused", message: CONFIRMATION_REFUSED_MESSAGE };
  }

  if (params.fallbackToken !== undefined || params.confirmTextArg !== undefined) {
    // Two-call fallback: no SDK seam ran, so verify the token here with the
    // exact same codec (bind, MAC, expiry) and the same payload checks.
    if (!params.fallbackToken || !params.confirmTextArg) {
      return { status: "refused", message: CONFIRMATION_REFUSED_MESSAGE };
    }
    let payload: ConfirmationPayloadV1;
    try {
      payload = await gate.codec.verify(params.fallbackToken, ctx as never);
    } catch {
      return { status: "refused", message: CONFIRMATION_REFUSED_MESSAGE };
    }
    if (
      payloadMatches(payload, gate, tool, argsHash, rowCount) &&
      params.confirmTextArg.trim() === expectedText
    ) {
      const preConsumeRefusal = await runBeforeNonceConsume(params);
      if (preConsumeRefusal) {
        return preConsumeRefusal;
      }
      return await consumePayloadNonce(params, payload);
    }
    return { status: "refused", message: CONFIRMATION_REFUSED_MESSAGE };
  }

  // First call: mint the sealed payload binding this exact action, then ask.
  const requestState = await gate.codec.mint(
    {
      v: 1,
      tool,
      orgId: gate.tenant.orgId,
      userId: gate.tenant.userId,
      argsHash,
      ...(rowCount !== undefined ? { rowCount } : {}),
      jti: crypto.randomUUID(),
    },
    ctx as never
  );
  const typedInstruction = `Type "${expectedText}" to confirm.`;
  if (clientSupportsFormElicitation(ctx)) {
    return {
      status: "required",
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${message} ${typedInstruction}`,
            requestedSchema: z.object({
              confirmText: z.string().max(256).describe(typedInstruction),
            }),
          }),
        },
        requestState,
      }),
    };
  }
  const fallbackText = `${message} ${typedInstruction} This client cannot show a confirmation form, so ask the user for that word, then call ${tool} again with the same arguments plus confirmationToken="${requestState}" and confirmText. Nothing has been changed yet.`;
  return {
    status: "required",
    result: {
      content: [{ type: "text", text: fallbackText }],
      // H1: the expected word is deliberately NOT a structured field — it
      // lives only in the text summary above, for the human to read/type.
      structuredContent: {
        confirmationRequired: true,
        confirmationToken: requestState,
        summary: fallbackText,
      },
    },
  };
}
