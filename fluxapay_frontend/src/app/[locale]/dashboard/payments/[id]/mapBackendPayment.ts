import { notFound } from "next/navigation";
import type { Payment } from "@/features/dashboard/payments/types";

export interface BackendPayment {
  id: string;
  amount: number;
  currency: string;
  status: Payment["status"];
  merchantId: string;
  customer_email: string;
  order_id?: string;
  createdAt: string;
  depositAddress?: string;
  transaction_hash?: string;
  sweep_status?: string;
  settlement_linkage?: unknown;
  stellar_expert_url?: string;
  error?: {
    code?: string;
    message?: string;
  } | null;
}

export function mapBackendPayment(p: BackendPayment | null | undefined): Payment {
  if (!p) {
    notFound();
  }

  return {
    id: p.id,
    amount: p.amount,
    currency: p.currency,
    status: p.status,
    merchantId: p.merchantId,
    customerName: "",
    customerEmail: p.customer_email ?? "",
    customerAddress: "",
    orderId: p.order_id ?? "",
    createdAt: p.createdAt,
    depositAddress: p.depositAddress ?? "",
    txHash: p.transaction_hash,
    sweepStatus: p.sweep_status,
    settlementLinkage: p.settlement_linkage,
    stellarExpertUrl: p.stellar_expert_url,
    error:
      p.error && typeof p.error.message === 'string' && p.error.message.trim() !== ''
        ? {
            ...(typeof p.error.code === 'string' && p.error.code.trim() !== ''
              ? { code: p.error.code }
              : {}),
            message: p.error.message,
          }
        : undefined,
  };
}
