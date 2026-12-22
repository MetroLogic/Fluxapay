import { useMemo, useState } from "react";
import type { Payment } from "./types";
import { Badge } from "@/components/Badge";
import {
  Copy,
  ExternalLink,
  User,
  CreditCard,
  Clock,
  AlertCircle,
  RefreshCcw,
  ArrowRightLeft,
  Info,
  Loader2,
} from "lucide-react";
import { Button } from "@/components/Button";
import { Input } from "@/components/Input";
import { Select } from "@/components/Select";
import { TxHashLink } from "@/components/TxHashLink";
import { getStellarExpertTxUrl } from "@/lib/stellar";
import type { RefundRecord, RefundReason } from "../refunds/types";
import { QRCodeCanvas } from "qrcode.react";
import toast from "react-hot-toast";

interface PaymentDetailsProps {
  payment: Payment;
  refunds: RefundRecord[];
  onCreateRefund: (payload: {
    paymentId: string;
    merchantId: string;
    amount: number;
    currency: "USDC" | "XLM";
    customerAddress: string;
    reason: RefundReason;
    reasonNote?: string;
  }) => Promise<void>;
  onOpenRefundsSection: () => void;
  activeTab?: string;
  onTabChange?: (tab: string) => void;
}

// Stellar network base fee in XLM (0.00001 XLM per operation, typically 1 op for a refund)
const STELLAR_BASE_FEE_XLM = 0.00001;
// Approximate fee for USDC refunds routed through Stellar: 1 op + path payment = 2 ops
const STELLAR_FEE_OPS = 2;

function estimateNetworkFee(currency: "USDC" | "XLM" | string): {
  feeXlm: number;
  feeDisplay: string;
  note: string;
} {
  const feeXlm = STELLAR_BASE_FEE_XLM * STELLAR_FEE_OPS;
  if (currency === "USDC") {
    return {
      feeXlm,
      feeDisplay: `~${feeXlm} XLM (≈ $0.00)`,
      note: "Stellar network fee deducted from FluxaPay operations wallet — not from refund amount.",
    };
  }
  return {
    feeXlm,
    feeDisplay: `~${feeXlm} XLM`,
    note: "Stellar network fee deducted from FluxaPay operations wallet — not from refund amount.",
  };
}

type RefundTimelineStatus = "initiated" | "processing" | "completed" | "failed";

const REFUND_TIMELINE_STEPS: { key: RefundTimelineStatus; label: string }[] = [
  { key: "initiated", label: "Initiated" },
  { key: "processing", label: "Processing" },
  { key: "completed", label: "Completed" },
];

function RefundStatusTimeline({ status }: { status: RefundTimelineStatus }) {
  const isFailed = status === "failed";
  const activeIndex = REFUND_TIMELINE_STEPS.findIndex((s) => s.key === status);

  return (
    <div className="flex items-center gap-1 flex-wrap">
      {REFUND_TIMELINE_STEPS.map((step, i) => {
        const isDone = !isFailed && activeIndex > i;
        const isActive = !isFailed && activeIndex === i;
        const dotColor = isFailed && i === 0
          ? "bg-red-500 ring-red-500/20"
          : isDone
          ? "bg-green-500 ring-green-500/20"
          : isActive
          ? "bg-yellow-500 ring-yellow-500/20 animate-pulse"
          : "bg-muted-foreground/30 ring-muted-foreground/10";

        return (
          <div key={step.key} className="flex items-center gap-1">
            <div className={`h-2.5 w-2.5 rounded-full ring-4 ${dotColor}`} />
            <span
              className={`text-xs ${
                isActive
                  ? "font-semibold text-foreground"
                  : isDone
                  ? "text-green-600"
                  : "text-muted-foreground"
              }`}
            >
              {isFailed && i === 0 ? "Failed" : step.label}
            </span>
            {i < REFUND_TIMELINE_STEPS.length - 1 && !isFailed && (
              <span className="text-muted-foreground/40 mx-1">→</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

const REASONS: { label: string; value: RefundReason }[] = [
  { label: "Customer Request", value: "customer_request" },
  { label: "Duplicate Payment", value: "duplicate_payment" },
  { label: "Failed Delivery", value: "failed_delivery" },
  { label: "Merchant Request", value: "merchant_request" },
  { label: "Dispute Resolution", value: "dispute_resolution" },
];

export const PaymentDetails = ({
  payment,
  refunds,
  onCreateRefund,
  onOpenRefundsSection,
  activeTab: externalActiveTab,
  onTabChange: externalOnTabChange,
}: PaymentDetailsProps) => {
  const [internalActiveTab, setInternalActiveTab] = useState<string>("details");
  const [refundType, setRefundType] = useState<"full" | "partial">("full");
  const [partialAmount, setPartialAmount] = useState(payment.amount.toString());
  const [reason, setReason] = useState<RefundReason>("customer_request");
  const [reasonNote, setReasonNote] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [showFeeEstimate, setShowFeeEstimate] = useState(false);

  // Use external tab state if provided, otherwise use internal state
  const activeTab = externalActiveTab ?? internalActiveTab;
  const setActiveTab = externalOnTabChange ?? setInternalActiveTab;

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied to clipboard.");
    } catch {
      toast.error("Unable to copy to clipboard.");
    }
  };

  const paymentRefunds = useMemo(
    () =>
      refunds
        .filter((refund) => refund.paymentId === payment.id)
        .sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        ),
    [refunds, payment.id],
  );

  const hasActiveRefund = paymentRefunds.some((refund) =>
    ["pending", "processing", "completed"].includes(refund.status),
  );
  const canRefundCurrency = payment.currency === "USDC" || payment.currency === "XLM";
  const canInitiateRefund =
    payment.status === "confirmed" && canRefundCurrency && !hasActiveRefund;

  // Fee estimate is only relevant when a refund can be initiated
  const feeEstimate = useMemo(() => {
    if (canRefundCurrency) {
      return estimateNetworkFee(payment.currency);
    }
    return null;
  }, [payment.currency, canRefundCurrency]);

  const getRefundStatusBadge = (status: RefundRecord["status"]) => {
    if (status === "completed") return <Badge variant="success">Completed</Badge>;
    if (status === "processing") return <Badge variant="warning">Processing</Badge>;
    if (status === "pending") return <Badge variant="info">Pending</Badge>;
    return <Badge variant="error">Failed</Badge>;
  };

  const handleInitiateRefund = async () => {
    setFormError(null);
    const amount =
      refundType === "full" ? payment.amount : Number.parseFloat(partialAmount);

    if (!Number.isFinite(amount) || amount <= 0) {
      setFormError("Refund amount must be greater than 0.");
      return;
    }

    if (amount > payment.amount) {
      setFormError("Refund amount cannot exceed the payment amount.");
      return;
    }

    try {
      setIsSubmitting(true);
      await onCreateRefund({
        paymentId: payment.id,
        merchantId: payment.merchantId,
        amount,
        currency: payment.currency as "USDC" | "XLM",
        customerAddress: payment.customerAddress,
        reason,
        reasonNote: reasonNote.trim() ? reasonNote.trim() : undefined,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-300">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="mb-1 text-sm uppercase tracking-wider text-muted-foreground">
            Amount to Pay
          </p>
          <h2 className="text-2xl font-bold uppercase md:text-3xl">
            {payment.amount}{" "}
            <span className="text-lg text-muted-foreground md:text-xl">
              {payment.currency}
            </span>
          </h2>
        </div>
        <div className="text-left sm:text-right">
          <p className="mb-1 text-sm uppercase tracking-wider text-muted-foreground">
            Status
          </p>
          <div className="origin-right scale-110">
            {payment.status === "confirmed" && (
              <Badge variant="success">Confirmed</Badge>
            )}
            {payment.status === "paid" && (
              <Badge variant="success">Paid</Badge>
            )}
            {payment.status === "completed" && (
              <Badge variant="success">Completed</Badge>
            )}
            {payment.status === "pending" && <Badge variant="warning">Pending</Badge>}
            {payment.status === "partially_paid" && (
              <Badge className="border-transparent bg-orange-500/10 text-orange-500 hover:bg-orange-500/20">
                Partially Paid
              </Badge>
            )}
            {payment.status === "overpaid" && <Badge variant="info">Overpaid</Badge>}
            {payment.status === "failed" && <Badge variant="error">Failed</Badge>}
            {payment.status === "expired" && (
              <Badge variant="secondary">Expired</Badge>
            )}
          </div>
        </div>
      </div>

      {/* Tab Navigation */}
      <div className="flex gap-1 border-b">
        <button
          onClick={() => setActiveTab("details")}
          className={`px-4 py-2 text-sm font-medium transition-colors border-b-2 ${
            activeTab === "details"
              ? "border-primary text-primary"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          Details
        </button>
        <button
          onClick={() => setActiveTab("refunds")}
          className={`px-4 py-2 text-sm font-medium transition-colors border-b-2 ${
            activeTab === "refunds"
              ? "border-primary text-primary"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          Refunds
          {paymentRefunds.length > 0 && (
            <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-xs">
              {paymentRefunds.length}
            </span>
          )}
        </button>
      </div>

      {/* Details Tab */}
      {activeTab === "details" && (
        <>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-4 rounded-2xl border bg-muted/20 p-5">
          <div className="flex items-center gap-2 font-semibold text-primary">
            <User className="h-4 w-4" />
            <h3>Customer Details</h3>
          </div>
          <div className="space-y-3">
            <div>
              <p className="text-xs text-muted-foreground">Name</p>
              <p className="font-medium">{payment.customerName}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Email</p>
              <p className="font-medium break-all">{payment.customerEmail}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Order ID</p>
              <code className="rounded bg-muted px-2 py-0.5 text-xs">
                {payment.orderId}
              </code>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Refund Address</p>
              <code className="break-all text-xs">{payment.customerAddress}</code>
            </div>
          </div>
        </div>

        <div className="space-y-4 rounded-2xl border bg-muted/20 p-5">
          <div className="flex items-center gap-2 font-semibold text-primary">
            <CreditCard className="h-4 w-4" />
            <h3>Transaction Info</h3>
          </div>
          <div className="space-y-3">
            <div>
              <p className="text-xs text-muted-foreground">Payment ID</p>
              <div className="group flex items-center gap-2">
                <code className="text-xs font-mono">{payment.id}</code>
                <button
                  onClick={() => void copyToClipboard(payment.id)}
                  className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <Copy className="h-3 w-3" />
                </button>
              </div>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Deposit Address</p>
              <div className="group flex items-center gap-2">
                <code className="max-w-[220px] truncate text-xs font-mono">
                  {payment.depositAddress}
                </code>
                <button
                  onClick={() => void copyToClipboard(payment.depositAddress)}
                  className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <Copy className="h-3 w-3" />
                </button>
              </div>
            </div>
            {payment.checkoutUrl && (
              <div>
                <p className="text-xs text-muted-foreground">Checkout URL</p>
                <div className="mt-1 flex items-start gap-2">
                  <a
                    href={payment.checkoutUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 break-all text-xs font-mono text-primary hover:underline"
                  >
                    {payment.checkoutUrl}
                  </a>
                  <button
                    onClick={() => void copyToClipboard(payment.checkoutUrl!)}
                    className="shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    title="Copy checkout URL"
                  >
                    <Copy className="h-3 w-3" />
                  </button>
                </div>
                <div className="mt-3 flex justify-center rounded-lg border bg-card p-3">
                  <QRCodeCanvas
                    value={payment.checkoutUrl}
                    size={132}
                    includeMargin
                    level="M"
                  />
                </div>
              </div>
            )}
            {payment.txHash && (
              <TxHashLink
                txHash={payment.txHash}
                stellarExpertUrl={payment.stellarExpertUrl}
                label="Transaction Hash"
                showCopy
                truncateStart={16}
                truncateEnd={6}
              />
            )}
            {payment.sweepStatus && (
              <div>
                <p className="text-xs text-muted-foreground">Sweep Status</p>
                <div className="mt-1 inline-block">
                  <Badge variant={['completed', 'swept', 'success'].includes(payment.sweepStatus.toLowerCase()) ? 'success' : ['failed', 'error'].includes(payment.sweepStatus.toLowerCase()) ? 'error' : 'secondary'}>
                    {payment.sweepStatus}
                  </Badge>
                </div>
              </div>
            )}
            {payment.settlementLinkage != null ? (
              <div>
                <p className="text-xs text-muted-foreground">Settlement Linkage</p>
                <code className="mt-1 block rounded bg-muted p-1.5 text-[11px] leading-relaxed break-all max-h-24 overflow-auto scrollbar-thin">
                  {typeof payment.settlementLinkage === 'string'
                    ? (payment.settlementLinkage as string)
                    : JSON.stringify(payment.settlementLinkage)}
                </code>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="space-y-4 border-t pt-6">
        <div className="flex items-center gap-2 font-semibold text-primary">
          <Clock className="h-4 w-4" />
          <h3>Timeline</h3>
        </div>
        <div className="space-y-4">
          <div className="flex gap-4">
            <div className="flex flex-col items-center">
              <div className="h-3 w-3 rounded-full bg-green-500 ring-4 ring-green-500/20" />
              <div className="h-full w-0.5 bg-border" />
            </div>
            <div className="pb-4">
              <p className="text-sm font-medium">Payment Created</p>
              <p className="text-xs text-muted-foreground">
                {new Date(payment.createdAt).toLocaleString()}
              </p>
            </div>
          </div>
          {payment.status === "confirmed" && (
            <div className="flex gap-4">
              <div className="flex flex-col items-center">
                <div className="h-3 w-3 rounded-full bg-green-500 ring-4 ring-green-500/20" />
              </div>
              <div>
                <p className="text-sm font-medium">Payment Confirmed</p>
                <p className="text-xs text-muted-foreground">
                  Successfully received on chain
                </p>
              </div>
            </div>
          )}
          {payment.status === "failed" && (
            <div className="flex gap-4">
              <div className="flex flex-col items-center">
                <div className="h-3 w-3 rounded-full bg-red-500 ring-4 ring-red-500/20" />
              </div>
              <div>
                <p className="text-sm font-medium">Payment Failed</p>
                <p className="text-xs text-muted-foreground">
                  {payment.error?.message || "Transaction was rejected or faulted"}
                </p>
              </div>
            </div>
          )}
          {payment.status === "expired" && (
            <div className="flex gap-4">
              <div className="flex flex-col items-center">
                <div className="h-3 w-3 rounded-full bg-muted-foreground/50 ring-4 ring-muted-foreground/10" />
              </div>
              <div>
                <p className="text-sm font-medium">Payment Expired</p>
                <p className="text-xs text-muted-foreground">
                  Customer did not pay within time limit
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

          <div className="flex flex-col gap-3 pt-2 sm:flex-row">
            <Button 
              className="flex-1 gap-2"
              onClick={() => {
                const url = payment.stellarExpertUrl || (payment.txHash ? getStellarExpertTxUrl(payment.txHash) : null);
                if (url) window.open(url, "_blank");
              }}
              disabled={!payment.txHash && !payment.stellarExpertUrl}
            >
              <ExternalLink className="h-4 w-4" />
              Open in Explorer
            </Button>
          </div>
        </>
      )}

      {/* Refunds Tab */}
      {activeTab === "refunds" && (
        <>
          <div className="space-y-4 rounded-2xl border bg-card p-4 md:p-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 font-semibold text-primary">
                <RefreshCcw className="h-4 w-4" />
                <h3>Refund Actions</h3>
              </div>
              <Button
                variant="secondary"
                size="sm"
                className="w-full sm:w-auto"
                onClick={onOpenRefundsSection}
              >
                View All Refunds
              </Button>
            </div>

        {!canRefundCurrency && (
          <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
            Refunds currently support only USDC and XLM payments.
          </p>
        )}
        {!canInitiateRefund && canRefundCurrency && (
          <p className="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
            Refund not available for this payment due to status or an existing refund.
          </p>
        )}

        {canInitiateRefund && (
          <div className="space-y-3">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-sm font-medium">Refund Type</label>
                <Select
                  value={refundType}
                  onChange={(e) =>
                    setRefundType(e.target.value as "full" | "partial")
                  }
                >
                  <option value="full">Full Refund ({payment.amount})</option>
                  <option value="partial">Partial Refund</option>
                </Select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium">Reason</label>
                <Select
                  value={reason}
                  onChange={(e) => setReason(e.target.value as RefundReason)}
                >
                  {REASONS.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            {refundType === "partial" && (
              <div>
                <label className="mb-1 block text-sm font-medium">
                  Partial Amount
                </label>
                <Input
                  type="number"
                  min="0.01"
                  max={payment.amount}
                  step="0.01"
                  value={partialAmount}
                  onChange={(e) => setPartialAmount(e.target.value)}
                />
                {/* Absolute amount verification */}
                {(() => {
                  const parsed = Number.parseFloat(partialAmount);
                  if (!Number.isFinite(parsed) || parsed <= 0) {
                    return (
                      <p className="mt-1 text-xs text-red-500">
                        Amount must be greater than 0.
                      </p>
                    );
                  }
                  if (parsed > payment.amount) {
                    return (
                      <p className="mt-1 text-xs text-red-500">
                        Amount cannot exceed the original payment ({payment.amount}{" "}
                        {payment.currency}).
                      </p>
                    );
                  }
                  return (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Refunding {parsed} {payment.currency} of {payment.amount}{" "}
                      {payment.currency} total.
                    </p>
                  );
                })()}
              </div>
            )}

            <div>
              <label className="mb-1 block text-sm font-medium">
                Note (optional)
              </label>
              <Input
                value={reasonNote}
                onChange={(e) => setReasonNote(e.target.value)}
                placeholder="Add context for audit trail"
              />
            </div>

            {/* Transaction fee estimation panel */}
            {feeEstimate && (
              <div className="rounded-lg border bg-muted/30 p-3 space-y-1.5">
                <button
                  type="button"
                  className="flex w-full items-center justify-between text-sm font-medium text-muted-foreground hover:text-foreground transition-colors"
                  onClick={() => setShowFeeEstimate((v) => !v)}
                  aria-expanded={showFeeEstimate}
                >
                  <span className="flex items-center gap-1.5">
                    <Info className="h-3.5 w-3.5" />
                    Network fee estimate
                  </span>
                  <span className="text-xs font-mono">{feeEstimate.feeDisplay}</span>
                </button>
                {showFeeEstimate && (
                  <p className="text-xs text-muted-foreground pl-5">
                    {feeEstimate.note}
                  </p>
                )}
              </div>
            )}

            {formError && (
              <p className="text-sm text-red-500">{formError}</p>
            )}

            <div className="flex flex-col gap-3 sm:flex-row">
              <Button
                className="w-full sm:w-auto"
                onClick={handleInitiateRefund}
                disabled={isSubmitting}
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Submitting...
                  </>
                ) : (
                  <>
                    <AlertCircle className="h-4 w-4" />
                    Initiate Refund
                  </>
                )}
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-3 rounded-2xl border bg-card p-4 md:p-5">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-primary">Refund History (This Payment)</h3>
          <span className="text-xs text-muted-foreground">
            {paymentRefunds.length} record(s)
          </span>
        </div>
        {paymentRefunds.length === 0 ? (
          <p className="text-sm text-muted-foreground">No refunds created yet.</p>
        ) : (
          <div className="space-y-3">
            {paymentRefunds.map((refund) => (
              <div
                key={refund.id}
                className="flex flex-col gap-3 rounded-xl border p-3"
              >
                {/* Refund header row */}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-0.5">
                    <p className="truncate text-sm font-medium">{refund.id}</p>
                    <p className="text-xs text-muted-foreground">
                      {refund.amount} {refund.currency} •{" "}
                      {new Date(refund.createdAt).toLocaleString()}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {getRefundStatusBadge(refund.status)}
                    <Button
                      size="sm"
                      variant="secondary"
                      className="h-8 px-2"
                      onClick={onOpenRefundsSection}
                      title="View in refunds section"
                    >
                      <ArrowRightLeft className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                {/* Refund status timeline */}
                <div className="pl-1">
                  <RefundStatusTimeline
                    status={refund.status as RefundTimelineStatus}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
        </>
      )}

      <div className="flex flex-col gap-3 pt-2 sm:flex-row">
        <Button 
          className="flex-1 gap-2"
          onClick={() => {
            const url = payment.stellarExpertUrl || (payment.txHash ? getStellarExpertTxUrl(payment.txHash) : null);
            if (url) window.open(url, "_blank");
          }}
          disabled={!payment.txHash && !payment.stellarExpertUrl}
        >
          <ExternalLink className="h-4 w-4" />
          Open in Explorer
        </Button>
      </div>
    </div>
  );
};
