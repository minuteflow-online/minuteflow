import { describe, expect, it } from "vitest";
import { normalizePaymentAccounts } from "./paymentAccounts";

describe("normalizePaymentAccounts", () => {
  it("maps the old bank field names onto bank/account/name", () => {
    const out = normalizePaymentAccounts({
      bank_deposit: { bank_name: "BDO", account_number: "123", account_name: "Ana" } as never,
    });
    expect(out.bank_deposit).toEqual({ bank: "BDO", account: "123", name: "Ana" });
  });

  it("keeps the current names, which win over old ones", () => {
    const out = normalizePaymentAccounts({
      bank_transfer: { bank: "BPI", account: "9", name: "Ben", bank_name: "OLD" } as never,
    });
    expect(out.bank_transfer).toEqual({ bank: "BPI", account: "9", name: "Ben" });
  });

  it("leaves GCash and other methods untouched, and handles empty input", () => {
    expect(normalizePaymentAccounts({ gcash: { number: "0917", name: "Cy" } })).toEqual({ gcash: { number: "0917", name: "Cy" } });
    expect(normalizePaymentAccounts(null)).toEqual({});
  });
});
