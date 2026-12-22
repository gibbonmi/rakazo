import { describe, expect, it } from "vitest";
import { planGoAheadNonce, readPlanGoAheadNonce } from "./plan-go-ahead-nonce.js";

describe("plan go-ahead nonce", () => {
  it.each(["approve:v1:g1:write", "approve:v12:g3:write:2"])(
    "reads back the approval and what the sender had seen for %s",
    (grantKey) => {
      expect(planGoAheadNonce(grantKey)).toBe(`continue:${grantKey}`);
      expect(readPlanGoAheadNonce(`continue:${grantKey}`)).toEqual({ grantKey, seenSeq: -1 });

      expect(planGoAheadNonce(grantKey, 0)).toBe(`continue:${grantKey}:after:0`);
      expect(readPlanGoAheadNonce(`continue:${grantKey}:after:41`)).toEqual({
        grantKey,
        seenSeq: 41,
      });
    },
  );

  it("leaves typed messages and an older page's random keys alone", () => {
    for (const nonce of [
      undefined,
      "0b0f6a52-9f0e-4a53-8f0e-1f7f0a4f3c11",
      "continue:0b0f6a52-9f0e-4a53-8f0e-1f7f0a4f3c11",
      "feedback:approve:v1:g1:write",
    ]) {
      expect(readPlanGoAheadNonce(nonce)).toBeNull();
    }
  });
});
