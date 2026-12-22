import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PaymentStatusIndicator } from "@/components/checkout/PaymentStatusIndicator";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

describe("PaymentStatusIndicator", () => {
  it("shows the specific failure message when provided", () => {
    render(
      <PaymentStatusIndicator
        stage="failed"
        failureMessage="The sender account does not have enough funds to complete this transaction."
      />,
    );

    expect(
      screen.getByText(
        "The sender account does not have enough funds to complete this transaction.",
      ),
    ).toBeInTheDocument();
  });

  it("falls back to the translated failure description", () => {
    render(<PaymentStatusIndicator stage="failed" />);

    expect(screen.getByText("checkout.failedDescription")).toBeInTheDocument();
  });
});
