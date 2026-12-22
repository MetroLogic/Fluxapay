import {
  DEFAULT_STELLAR_ERROR_MESSAGE,
  extractStellarErrorCode,
  mapStellarError,
  resolvePaymentError,
  STELLAR_ERROR_MESSAGES,
} from "../stellar-error.util";

describe("stellar error resolution", () => {
  it("maps known Stellar codes case-insensitively", () => {
    expect(mapStellarError(" TX_INSUFFICIENT_FUNDS ")).toEqual({
      code: "tx_insufficient_funds",
      friendlyMessage: STELLAR_ERROR_MESSAGES.tx_insufficient_funds,
    });
  });

  it("extracts the most specific operation code from a raw Horizon failure", () => {
    const raw =
      'Transaction failed on-chain: {"status":"FAILED","result_codes":{"transaction":"tx_failed","operations":["op_underfunded"]}}';
    expect(extractStellarErrorCode(raw)).toBe("op_underfunded");
  });

  it("returns a descriptive message for a failed payment with an operation code", () => {
    expect(
      resolvePaymentError({
        status: "failed",
        verification_error:
          'Transaction failed on-chain: {"result_codes":{"operations":["op_no_trust"]}}',
      }),
    ).toEqual({
      code: "op_no_trust",
      friendlyMessage: STELLAR_ERROR_MESSAGES.op_no_trust,
    });
  });

  it("falls back to the default message without leaking raw internal errors", () => {
    const raw = "Transaction failed unexpectedly: secret=do-not-expose";
    const result = resolvePaymentError({
      status: "failed",
      verification_error: raw,
    });

    expect(result).toEqual({
      code: "unknown",
      friendlyMessage: DEFAULT_STELLAR_ERROR_MESSAGE,
    });
    expect(result?.friendlyMessage).not.toContain("secret");
  });

  it("returns null for payments that have not failed", () => {
    expect(
      resolvePaymentError({ status: "confirmed", verification_error: "op_underfunded" }),
    ).toBeNull();
  });
});
