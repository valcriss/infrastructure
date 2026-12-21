import { expect, it } from "vitest";
import { HttpError } from "../http-error.js";
import { classify, TOOL_MAX_RESULT, TOOL_TIMEOUT_MS } from "./server.js";

const body = (r: ReturnType<typeof classify>) => JSON.parse(r.content[0].text).error;

it("classe les erreurs sans exposer le message interne", () => {
  expect(r(new HttpError(429, "x", "secret"))).toMatchObject({ code: "rate_limited", retryable: true });
  expect(r(new HttpError(404, "x", "secret"))).toMatchObject({ code: "not_found", retryable: false });
  expect(r(new HttpError(409, "x", "secret")).code).toBe("conflict");
  expect(r(new HttpError(400, "x", "secret")).code).toBe("invalid_request");
  expect(r(new HttpError(403, "x", "secret")).code).toBe("forbidden");
  expect(JSON.stringify(classify(new Error("secret-interne")))).not.toContain("secret");
  expect(classify(Error()).isError).toBe(true);
  expect(TOOL_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
  expect(TOOL_MAX_RESULT).toBeLessThanOrEqual(256 * 1024);
  function r(e: unknown) { return body(classify(e)); }
});
