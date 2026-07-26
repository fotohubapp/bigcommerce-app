/**
 * Webhook verification. These tests are the security boundary for the two
 * inbound paths, so they cover the failure modes explicitly — a wrong secret, a
 * truncated signature (which would crash a naive timingSafeEqual), a replay and
 * a stale timestamp.
 */

import { createHmac } from "crypto";
import { describe, expect, it } from "vitest";
import { CommerceBridgeClient } from "../src/bridge-client";
import { ReplayGuard, safeCompare, WebhookHandler } from "../src/webhook";
import { checkCsrf, safeEqual } from "../src/http";

const SECRET = "callback-secret-value";

function sign(body: string, secret = SECRET, encoding: "hex" | "base64" = "hex"): string {
  return createHmac("sha256", secret).update(body).digest(encoding);
}

describe("CommerceBridgeClient.verifyWebhookSignature", () => {
  const body = JSON.stringify({ event: "commerce.job.completed", job_id: "job_1" });

  it("accepts a correct hex signature", () => {
    expect(CommerceBridgeClient.verifyWebhookSignature(body, sign(body), SECRET)).toBe(true);
  });

  it("accepts a correct base64 signature", () => {
    expect(
      CommerceBridgeClient.verifyWebhookSignature(body, sign(body, SECRET, "base64"), SECRET)
    ).toBe(true);
  });

  it("accepts the sha256= prefix and mixed hex case", () => {
    const hex = sign(body);
    expect(
      CommerceBridgeClient.verifyWebhookSignature(body, `sha256=${hex.toUpperCase()}`, SECRET)
    ).toBe(true);
  });

  it("rejects a signature made with a different secret", () => {
    expect(
      CommerceBridgeClient.verifyWebhookSignature(body, sign(body, "other-secret"), SECRET)
    ).toBe(false);
  });

  it("rejects when the body was tampered with", () => {
    const signature = sign(body);
    const tampered = body.replace("job_1", "job_2");
    expect(CommerceBridgeClient.verifyWebhookSignature(tampered, signature, SECRET)).toBe(false);
  });

  it("returns false (never throws) on a length mismatch", () => {
    // timingSafeEqual throws on unequal buffers; a truncated signature must be
    // a clean rejection, not a 500.
    const truncated = sign(body).slice(0, 30);
    expect(() =>
      CommerceBridgeClient.verifyWebhookSignature(body, truncated, SECRET)
    ).not.toThrow();
    expect(CommerceBridgeClient.verifyWebhookSignature(body, truncated, SECRET)).toBe(false);
  });

  it("returns false for an over-long signature", () => {
    expect(
      CommerceBridgeClient.verifyWebhookSignature(body, `${sign(body)}extra`, SECRET)
    ).toBe(false);
  });

  it("rejects a missing or empty signature and an empty secret", () => {
    expect(CommerceBridgeClient.verifyWebhookSignature(body, undefined, SECRET)).toBe(false);
    expect(CommerceBridgeClient.verifyWebhookSignature(body, "", SECRET)).toBe(false);
    expect(CommerceBridgeClient.verifyWebhookSignature(body, "sha256=", SECRET)).toBe(false);
    expect(CommerceBridgeClient.verifyWebhookSignature(body, sign(body), "")).toBe(false);
  });

  it("verifies a Buffer body identically to a string body", () => {
    const buffer = Buffer.from(body, "utf8");
    expect(CommerceBridgeClient.verifyWebhookSignature(buffer, sign(body), SECRET)).toBe(true);
  });

  it("parseWebhook returns null on a bad signature and the payload on a good one", () => {
    expect(CommerceBridgeClient.parseWebhook(body, "deadbeef", SECRET)).toBeNull();
    const parsed = CommerceBridgeClient.parseWebhook(body, sign(body), SECRET);
    expect(parsed?.event).toBe("commerce.job.completed");
  });

  it("parseWebhook returns null when a verified body is not JSON", () => {
    const raw = "not-json";
    expect(CommerceBridgeClient.parseWebhook(raw, sign(raw), SECRET)).toBeNull();
  });
});

describe("safeCompare / safeEqual", () => {
  it("is true only for identical strings", () => {
    expect(safeCompare("abc", "abc")).toBe(true);
    expect(safeCompare("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abc")).toBe(true);
  });

  it("does not throw on a length mismatch", () => {
    expect(() => safeCompare("short", "much-longer-value")).not.toThrow();
    expect(safeCompare("short", "much-longer-value")).toBe(false);
    expect(safeEqual("", "x")).toBe(false);
  });

  it("handles multi-byte characters without throwing", () => {
    expect(safeCompare("żółć", "żółć")).toBe(true);
    expect(safeCompare("żółć", "zolc")).toBe(false);
  });
});

describe("ReplayGuard", () => {
  it("detects a repeat inside the TTL and forgets it after", () => {
    let now = 0;
    const guard = new ReplayGuard(100, 1_000, () => now);
    expect(guard.isReplay("a")).toBe(false);
    guard.remember("a");
    expect(guard.isReplay("a")).toBe(true);
    now = 1_500;
    expect(guard.isReplay("a")).toBe(false);
  });

  it("stays bounded when flooded", () => {
    const guard = new ReplayGuard(50, 60_000, () => 0);
    for (let i = 0; i < 500; i += 1) guard.remember(`id-${i}`);
    expect(guard.size).toBeLessThanOrEqual(50);
  });
});

describe("WebhookHandler.handleBridgeCallback", () => {
  const payload = { event: "commerce.job.completed", job_id: "job_42" };
  const body = Buffer.from(JSON.stringify(payload), "utf8");

  const handler = (overrides = {}): WebhookHandler =>
    new WebhookHandler({ callbackSecret: SECRET, now: () => 1_700_000_000_000, ...overrides });

  it("verifies and asks for draft collection on job.completed", () => {
    const decision = handler().handleBridgeCallback(body, {
      "x-fotohub-signature": sign(body.toString("utf8")),
    });
    expect(decision.verified).toBe(true);
    expect(decision.collectDraftsForJob).toBe("job_42");
  });

  it("reports a truncated signature as length_mismatch, not bad_signature", () => {
    const decision = handler().handleBridgeCallback(body, {
      "x-fotohub-signature": "abc123",
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("length_mismatch");
  });

  it("reports a full-length wrong signature as bad_signature", () => {
    const decision = handler().handleBridgeCallback(body, {
      "x-fotohub-signature": "0".repeat(64),
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("bad_signature");
  });

  it("rejects when no secret is configured", () => {
    const bare = new WebhookHandler({});
    const decision = bare.handleBridgeCallback(body, {
      "x-fotohub-signature": sign(body.toString("utf8")),
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("missing_signature");
  });

  it("rejects a missing signature header", () => {
    expect(handler().handleBridgeCallback(body, {}).reason).toBe("missing_signature");
  });

  it("rejects an empty body", () => {
    const decision = handler().handleBridgeCallback(Buffer.alloc(0), {
      "x-fotohub-signature": sign(""),
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("bad_json");
  });

  it("rejects a body over the size limit before verifying", () => {
    const huge = Buffer.alloc(600 * 1024, 0x41);
    const decision = handler().handleBridgeCallback(huge, {
      "x-fotohub-signature": sign(huge.toString("utf8")),
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("bad_json");
  });

  it("flags a redelivery as a replay without re-processing it", () => {
    const h = handler();
    const headers = { "x-fotohub-signature": sign(body.toString("utf8")) };
    const first = h.handleBridgeCallback(body, headers);
    expect(first.collectDraftsForJob).toBe("job_42");
    const second = h.handleBridgeCallback(body, headers);
    expect(second.verified).toBe(true);
    expect(second.reason).toBe("replay");
    expect(second.collectDraftsForJob).toBeUndefined();
  });

  it("rejects a stale timestamp header", () => {
    const now = 1_700_000_000_000;
    const h = handler({ now: () => now });
    const decision = h.handleBridgeCallback(body, {
      "x-fotohub-signature": sign(body.toString("utf8")),
      // 10 minutes old, tolerance is 5.
      "x-fotohub-timestamp": String(Math.floor((now - 10 * 60_000) / 1000)),
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("stale_timestamp");
  });

  it("accepts a fresh timestamp in seconds or milliseconds", () => {
    const now = 1_700_000_000_000;
    for (const stamp of [String(Math.floor(now / 1000)), String(now)]) {
      const decision = handler({ now: () => now }).handleBridgeCallback(body, {
        "x-fotohub-signature": sign(body.toString("utf8")),
        "x-fotohub-timestamp": stamp,
      });
      expect(decision.verified).toBe(true);
    }
  });

  it("rejects a verified body that is not valid JSON", () => {
    const raw = Buffer.from("{oops", "utf8");
    const decision = handler().handleBridgeCallback(raw, {
      "x-fotohub-signature": sign(raw.toString("utf8")),
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("bad_json");
  });

  it("flags awaiting_credits", () => {
    const raw = Buffer.from(
      JSON.stringify({ event: "commerce.job.awaiting_credits", job_id: "j" }),
      "utf8"
    );
    const decision = handler().handleBridgeCallback(raw, {
      "x-fotohub-signature": sign(raw.toString("utf8")),
    });
    expect(decision.needsCredits).toBe(true);
  });

  it("picks up a rotated secret via setSecrets", () => {
    const h = handler();
    h.setSecrets({ callbackSecret: "rotated" });
    const good = h.handleBridgeCallback(body, {
      "x-fotohub-signature": sign(body.toString("utf8"), "rotated"),
    });
    expect(good.verified).toBe(true);
  });
});

describe("WebhookHandler.handleProductEvent", () => {
  const hookSecret = WebhookHandler.deriveHookSecret("seed-value");
  const payload = { scope: "store/product/created", data: { type: "product", id: 77 }, hash: "h1" };
  const body = Buffer.from(JSON.stringify(payload), "utf8");

  const handler = (now = () => 1_000): WebhookHandler =>
    new WebhookHandler({ bcHookSecret: hookSecret, now, debounceMs: 60_000 });

  it("triggers when the secret matches, the scope is allowed and auto-gen is on", () => {
    const decision = handler().handleProductEvent(
      body,
      { "x-fotohub-hook-secret": hookSecret },
      { autoGenerateEnabled: true, scopes: ["store/product/created"] }
    );
    expect(decision.verified).toBe(true);
    expect(decision.productId).toBe(77);
    expect(decision.shouldTrigger).toBe(true);
  });

  it("rejects a wrong secret of the same length as bad_signature", () => {
    const wrong = "f".repeat(hookSecret.length);
    const decision = handler().handleProductEvent(
      body,
      { "x-fotohub-hook-secret": wrong },
      { autoGenerateEnabled: true }
    );
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("bad_signature");
  });

  it("rejects a short secret as length_mismatch without throwing", () => {
    const decision = handler().handleProductEvent(
      body,
      { "x-fotohub-hook-secret": "short" },
      { autoGenerateEnabled: true }
    );
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("length_mismatch");
  });

  it("rejects everything when no hook secret is configured", () => {
    const bare = new WebhookHandler({});
    const decision = bare.handleProductEvent(body, {}, { autoGenerateEnabled: true });
    expect(decision.verified).toBe(false);
    expect(decision.shouldTrigger).toBe(false);
  });

  it("verifies but does not trigger when auto-generation is off", () => {
    const decision = handler().handleProductEvent(
      body,
      { "x-fotohub-hook-secret": hookSecret },
      { autoGenerateEnabled: false }
    );
    expect(decision.verified).toBe(true);
    expect(decision.shouldTrigger).toBe(false);
    expect(decision.skipReason).toContain("disabled");
  });

  it("does not trigger for a scope outside the configured list", () => {
    const updated = Buffer.from(
      JSON.stringify({ scope: "store/product/updated", data: { id: 9 }, hash: "h2" }),
      "utf8"
    );
    const decision = handler().handleProductEvent(
      updated,
      { "x-fotohub-hook-secret": hookSecret },
      { autoGenerateEnabled: true, scopes: ["store/product/created"] }
    );
    expect(decision.verified).toBe(true);
    expect(decision.shouldTrigger).toBe(false);
    expect(decision.skipReason).toContain("not configured");
  });

  it("dedupes a redelivered hash", () => {
    const h = handler();
    const headers = { "x-fotohub-hook-secret": hookSecret };
    const options = { autoGenerateEnabled: true, scopes: ["store/product/created"] };
    expect(h.handleProductEvent(body, headers, options).shouldTrigger).toBe(true);
    const second = h.handleProductEvent(body, headers, options);
    expect(second.shouldTrigger).toBe(false);
    expect(second.skipReason).toBe("replay");
  });

  it("debounces a second distinct delivery for the same product", () => {
    let now = 1_000;
    const h = handler(() => now);
    const headers = { "x-fotohub-hook-secret": hookSecret };
    const options = { autoGenerateEnabled: true, scopes: ["store/product/created"] };
    const first = Buffer.from(
      JSON.stringify({ scope: "store/product/created", data: { id: 77 }, hash: "a" }),
      "utf8"
    );
    const second = Buffer.from(
      JSON.stringify({ scope: "store/product/created", data: { id: 77 }, hash: "b" }),
      "utf8"
    );
    expect(h.handleProductEvent(first, headers, options).shouldTrigger).toBe(true);
    now += 1_000;
    const decision = h.handleProductEvent(second, headers, options);
    expect(decision.shouldTrigger).toBe(false);
    expect(decision.skipReason).toBe("debounced");

    // Past the debounce window it triggers again.
    now += 120_000;
    const third = Buffer.from(
      JSON.stringify({ scope: "store/product/created", data: { id: 77 }, hash: "c" }),
      "utf8"
    );
    expect(h.handleProductEvent(third, headers, options).shouldTrigger).toBe(true);
  });

  it("rejects a payload with no usable product id", () => {
    const bad = Buffer.from(JSON.stringify({ scope: "store/product/created" }), "utf8");
    const decision = handler().handleProductEvent(
      bad,
      { "x-fotohub-hook-secret": hookSecret },
      { autoGenerateEnabled: true }
    );
    expect(decision.verified).toBe(false);
    expect(decision.reason).toBe("bad_json");
  });

  it("derives a stable 64-char hook secret per seed", () => {
    expect(WebhookHandler.deriveHookSecret("a")).toHaveLength(64);
    expect(WebhookHandler.deriveHookSecret("a")).toBe(WebhookHandler.deriveHookSecret("a"));
    expect(WebhookHandler.deriveHookSecret("a")).not.toBe(WebhookHandler.deriveHookSecret("b"));
  });

  it("maps auto-generate settings onto a safe job kind", () => {
    expect(WebhookHandler.autoGenerateKind("complete_listing")).toBe("complete_listing");
    expect(WebhookHandler.autoGenerateKind("nonsense")).toBe("description");
    expect(WebhookHandler.autoGenerateKind(undefined)).toBe("description");
  });
});

describe("checkCsrf", () => {
  const token = "a".repeat(64);

  it("accepts a matching token with an allowed origin", () => {
    const result = checkCsrf({
      method: "POST",
      headers: { "x-csrf-token": token, origin: "http://localhost:8807" },
      expectedToken: token,
      allowedHosts: ["localhost"],
    });
    expect(result.ok).toBe(true);
  });

  it("rejects a missing token", () => {
    expect(
      checkCsrf({
        method: "POST",
        headers: {},
        expectedToken: token,
        allowedHosts: ["localhost"],
      }).reason
    ).toBe("missing_token");
  });

  it("rejects a wrong token", () => {
    expect(
      checkCsrf({
        method: "POST",
        headers: { "x-csrf-token": "b".repeat(64) },
        expectedToken: token,
        allowedHosts: ["localhost"],
      }).reason
    ).toBe("bad_token");
  });

  it("rejects a cross-site origin even with a valid token", () => {
    expect(
      checkCsrf({
        method: "POST",
        headers: { "x-csrf-token": token, origin: "https://evil.example" },
        expectedToken: token,
        allowedHosts: ["localhost"],
      }).reason
    ).toBe("bad_origin");
  });

  it("rejects an unparseable origin", () => {
    expect(
      checkCsrf({
        method: "POST",
        headers: { "x-csrf-token": token, origin: "not a url" },
        expectedToken: token,
        allowedHosts: ["localhost"],
      }).reason
    ).toBe("bad_origin");
  });

  it("accepts a request with no origin header (non-browser client)", () => {
    expect(
      checkCsrf({
        method: "POST",
        headers: { "x-csrf-token": token },
        expectedToken: token,
        allowedHosts: ["localhost"],
      }).ok
    ).toBe(true);
  });
});
