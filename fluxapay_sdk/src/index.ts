import crypto from 'crypto';
import { fetchWithTelemetry, getTransport, registerTransport, type TransportOptions } from './telemetry';
import type { CreatePaymentLinkParams, PaymentLink } from './batchPaymentLinks';
import {
  verifySignature,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  type WebhookSignatureHeader,
} from './webhooks';

export * from './webhooks';

// ── Types ────────────────────────────────────────────────────────────────────

export interface FluxaPayConfig {
  /** Your secret API key (keep server-side). */
  apiKey: string;
  /**
   * Base URL of the FluxaPay backend.
   * Defaults to the hosted production URL.
   */
  baseUrl?: string;
  /**
   * Number of retries for transient 5xx errors and network failures.
   * Defaults to 3. Set to 0 to disable retries.
   */
  retries?: number;
  /** Request timeout in ms (default 15000, 0 disables). Throws FluxaPayTimeoutError. */
  timeoutMs?: number;
  /** Hook invoked before each request. */
  onRequest?: TransportOptions['onRequest'];
  /** Hook invoked after each response with duration in ms. */
  onResponse?: TransportOptions['onResponse'];
  /** Fetch-compatible transport override, primarily for tests. */
  fetch?: TransportOptions['fetch'];
}

export interface CreatePaymentParams {
  /** Amount in the specified currency (e.g. 99.99). */
  amount: number;
  /** ISO 4217 currency code the customer sees (e.g. "USD", "NGN"). */
  currency: string;
  /** Customer email for receipt / tracking. */
  customer_email: string;
  /** Your internal order / reference ID. */
  order_id?: string;
  /** URL to redirect to after successful payment. */
  success_url?: string;
  /** URL to redirect to after payment expiry / failure. */
  cancel_url?: string;
  /** Arbitrary metadata attached to the payment. */
  metadata?: Record<string, unknown>;
  /** Seconds until payment link expires. Defaults to the merchant plan setting. */
  expires_in_seconds?: number;
}

export interface Payment {
  id: string;
  amount: number;
  currency: string;
  status: 'pending' | 'confirmed' | 'failed' | 'expired';
  checkout_url: string;
  stellar_address: string;
  customer_email: string;
  order_id?: string;
  metadata?: Record<string, unknown>;
  created_at: string;
  expires_at: string;
}

export interface PagingParams {
  page?: number;
  limit: number;
  cursor?: string;
}

export interface PagingMetadata {
  page?: number;
  total?: number;
  totalPages?: number;
  hasNextPage?: boolean;
  has_more?: boolean;
  nextCursor?: string | null;
  next_cursor?: string | null;
}

export interface PaymentListResponse {
  payments: Payment[];
  total: number;
  data?: Payment[];
  meta?: PagingMetadata;
  has_more?: boolean;
  next_cursor?: string | null;
}

type PagingPage<T> = {
  [key: string]: unknown;
  data?: T[];
  meta?: PagingMetadata;
  has_more?: boolean;
  hasMore?: boolean;
  next_cursor?: string | null;
  nextCursor?: string | null;
};

export class PagingIterable<T, TPage = PagingPage<T>> implements AsyncIterable<T>, PromiseLike<TPage> {
  private firstPage?: Promise<TPage>;

  constructor(
    private readonly fetchPage: (params: PagingParams) => Promise<TPage>,
    private readonly options: PagingParams & { maxItems?: number },
  ) {}

  private loadPage(params: PagingParams): Promise<TPage> {
    if (params.page === this.options.page && params.cursor === this.options.cursor) {
      this.firstPage ??= this.fetchPage(params);
      return this.firstPage;
    }
    return this.fetchPage(params);
  }

  then<TResult1 = TPage, TResult2 = never>(
    onfulfilled?: ((value: TPage) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const firstParams = { page: this.options.page, limit: this.options.limit, cursor: this.options.cursor };
    return this.loadPage(firstParams).then(onfulfilled, onrejected);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, unknown> {
    let page = this.options.page ?? 1;
    let cursor = this.options.cursor;
    let yielded = 0;

    while (this.options.maxItems === undefined || yielded < this.options.maxItems) {
      const params: PagingParams = { page, limit: this.options.limit, ...(cursor ? { cursor } : {}) };
      const response = await this.loadPage(params) as PagingPage<T>;
      const items = Array.isArray(response.data)
        ? response.data
        : Object.values(response).find(Array.isArray) as T[] | undefined;
      if (!items?.length) return;

      for (const item of items) {
        if (this.options.maxItems !== undefined && yielded >= this.options.maxItems) return;
        yield item;
        yielded++;
      }

      const meta = response.meta;
      const nextCursor = response.next_cursor ?? response.nextCursor ?? meta?.next_cursor ?? meta?.nextCursor;
      const hasMore = response.has_more ?? response.hasMore ?? meta?.has_more ?? meta?.hasNextPage;
      if (nextCursor) {
        cursor = nextCursor;
        continue;
      }
      if (hasMore === false || (meta?.totalPages !== undefined && page >= meta.totalPages)) return;
      if (items.length < this.options.limit && hasMore !== true) return;
      page++;
    }
  }

  async autoPagingEach(callback: (item: T) => unknown | PromiseLike<unknown>): Promise<void> {
    for await (const item of this) await callback(item);
  }
}

export interface PaymentStatus {
  id: string;
  status: Payment['status'];
  transaction_hash?: string;
  confirmed_at?: string;
}

export interface WebhookEventBase {
  payment_id: string;
  merchant_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface PaymentCreatedEvent extends WebhookEventBase {
  event: 'payment_created';
}

export interface PaymentPendingEvent extends WebhookEventBase {
  event: 'payment_pending';
}

export interface PaymentConfirmedEvent extends WebhookEventBase {
  event: 'payment_confirmed';
}

export interface PaymentFailedEvent extends WebhookEventBase {
  event: 'payment_failed';
}

export interface PaymentSettledEvent extends WebhookEventBase {
  event: 'payment_settled';
}

export interface RefundCompletedEvent extends WebhookEventBase {
  event: 'refund_completed';
}

export type WebhookEvent =
  | PaymentCreatedEvent
  | PaymentPendingEvent
  | PaymentConfirmedEvent
  | PaymentFailedEvent
  | PaymentSettledEvent
  | RefundCompletedEvent;

export interface CreateInvoiceParams {
  /** Customer name for the invoice. */
  customer_name: string;
  /** Customer email for the invoice. */
  customer_email: string;
  /** Line items for the invoice. */
  line_items: Array<{
    description: string;
    quantity: number;
    unit_price: number;
  }>;
  /** ISO 4217 currency code. */
  currency: string;
  /** Due date in ISO 8601 format. */
  due_date: string;
  /** Optional notes. */
  notes?: string;
}

export interface Invoice {
  id: string;
  customer_name: string;
  customer_email: string;
  line_items: Array<{
    description: string;
    quantity: number;
    unit_price: number;
  }>;
  currency: string;
  amount: number;
  status: 'draft' | 'sent' | 'paid' | 'overdue' | 'cancelled';
  due_date: string;
  notes?: string;
  created_at: string;
  updated_at: string;
}

export interface CreateCustomerParams {
  email: string;
  name?: string;
  phone?: string;
  stellar_address?: string;
  metadata?: Record<string, unknown>;
}

export type UpdateCustomerParams = Partial<CreateCustomerParams>;

export interface Customer {
  id: string;
  merchantId: string;
  email: string;
  name: string | null;
  phone: string | null;
  stellar_address: string | null;
  metadata: Record<string, unknown>;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CustomerDetails extends Customer {
  payment_count: number;
  total_volume: number;
}

export interface CustomerListParams {
  page?: number;
  limit?: number;
  search?: string;
  created_after?: string;
  created_before?: string;
}

export interface CustomerListResponse {
  data: Customer[];
  meta: { total: number; page: number; limit: number };
}

export type RefundStatus = 'pending' | 'processing' | 'completed' | 'failed';

export interface CreateRefundParams {
  payment_id: string;
  amount: number;
  reason?: string;
  idempotency_key?: string;
}

export interface Refund {
  id: string;
  merchantId: string;
  paymentId: string;
  amount: number | string;
  currency: string;
  reason: string | null;
  status: RefundStatus;
  failed_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface RefundResponse {
  message: string;
  data: Refund;
}

export interface RefundListParams {
  page?: number;
  limit?: number;
  status?: RefundStatus;
  payment_id?: string;
}

export interface RefundListResponse {
  message: string;
  data: {
    refunds: Refund[];
    pagination: { page: number; limit: number; total: number; total_pages: number };
  };
}

// ── Webhook Verification Helper ──────────────────────────────────────────────

export interface VerifyWebhookSignatureOptions {
  /** Max age of the webhook in seconds before it is rejected. Default: 300 (5 min). */
  toleranceSeconds?: number;
}

export type WebhookVerificationResult = 
  | { valid: true; event: WebhookEvent }
  | { valid: false; error: string };

/**
 * Verify a FluxaPay webhook signature without instantiating the SDK client.
 *
 * The backend signs webhooks using HMAC-SHA256 over `"${timestamp}.${rawBody}"`.
 * Both `X-FluxaPay-Signature` and `X-FluxaPay-Timestamp` headers must be forwarded.
 *
 * @param rawBody   - Raw JSON string received in the request body (do NOT parse first).
 * @param signature - Value of the `X-FluxaPay-Signature` header.
 * @param timestamp - Value of the `X-FluxaPay-Timestamp` header (ISO 8601).
 * @param secret    - Your webhook secret (`whsec_...`).
 * @param options   - Optional replay-protection window.
 *
 * @example
 * ```ts
 * import { verifyWebhookSignature } from '@fluxapay/sdk';
 *
 * const result = verifyWebhookSignature(rawBody, sig, ts, process.env.WEBHOOK_SECRET!);
 * if (!result.valid) throw new Error(result.error);
 * console.log(result.event.event); // typed as 'payment_created' | 'payment_pending' | ...
 * ```
 */
export function verifyWebhookSignature(
  rawBody: string,
  signature: string,
  timestamp: string,
  secret: string,
  options: VerifyWebhookSignatureOptions = {},
): WebhookVerificationResult {
  const { toleranceSeconds = 300 } = options;

  if (!rawBody || !signature || !timestamp || !secret) {
    return { valid: false, error: 'Missing required parameter' };
  }

  // Replay-protection: reject webhooks outside the tolerance window
  const webhookMs = new Date(timestamp).getTime();
  if (isNaN(webhookMs)) {
    return { valid: false, error: 'Invalid timestamp format' };
  }
  const diffSeconds = (Date.now() - webhookMs) / 1000;
  if (diffSeconds < 0) {
    return { valid: false, error: 'Webhook timestamp is in the future' };
  }
  if (diffSeconds > toleranceSeconds) {
    return {
      valid: false,
      error: `Webhook timestamp is older than ${toleranceSeconds} seconds`,
    };
  }

  // Compute expected HMAC-SHA256 over "${timestamp}.${rawBody}"
  const signingString = `${timestamp}.${rawBody}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(signingString)
    .digest('hex');

  // Constant-time comparison to prevent timing attacks
  try {
    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { valid: false, error: 'Signature mismatch' };
    }
  } catch {
    return { valid: false, error: 'Signature verification failed' };
  }

  try {
    const event = JSON.parse(rawBody) as WebhookEvent;
    return { valid: true, event };
  } catch {
    return { valid: false, error: 'Invalid JSON payload' };
  }
}

// ── Errors ───────────────────────────────────────────────────────────────────

export class FluxaPayError extends Error {
  public readonly retryable: boolean;

  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: string,
    public readonly raw?: unknown,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'FluxaPayError';
    this.retryable = [429, 502, 503, 504].includes(statusCode);
  }

  /** Branch on machine-readable error code from the API. */
  is(code: string): boolean {
    return this.code === code;
  }
}

// ── Client ───────────────────────────────────────────────────────────────────

const DEFAULT_BASE_URL = 'https://api.fluxapay.com';
const API_VERSION = 'v1';
const RETRYABLE_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PUT']);
const INITIAL_RETRY_DELAY_MS = 100;
const MAX_RETRY_DELAY_MS = 30_000;

function retryDelay(retryIndex: number): number {
  const maxDelay = Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * 2 ** retryIndex);
  return Math.floor(Math.random() * maxDelay);
}

function retryAfterDelay(header: string | null): number | undefined {
  if (header === null || header.trim() === '') return undefined;

  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const retryAt = Date.parse(header);
  return Number.isNaN(retryAt) ? undefined : Math.max(0, retryAt - Date.now());
}

async function request<T>(
  baseUrl: string,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
  retries = 3,
): Promise<T> {
  const url = `${baseUrl}${path}`;
  const options: RequestInit = {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-API-Version': API_VERSION,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
  const retryLimit = Number.isFinite(retries) ? Math.max(0, Math.floor(retries)) : 0;
  const canRetry = RETRYABLE_METHODS.has(method.toUpperCase());
  let retriesMade = 0;

  while (true) {
    let res: Response;
    try {
      res = await fetchWithTelemetry(url, options, getTransport(baseUrl, apiKey));
    } catch (error) {
      if (!canRetry || retriesMade >= retryLimit) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay(retriesMade)));
      retriesMade++;
      continue;
    }

    const json = await res.json().catch(() => null);

    if (!res.ok) {
      const responseBody = json as { message?: string; code?: string } | null;
      const requestId =
        res.headers.get('x-request-id') ??
        res.headers.get('X-Request-ID') ??
        undefined;
      const error = new FluxaPayError(
        res.status,
        responseBody?.message ?? `HTTP ${res.status}`,
        responseBody?.code,
        json,
        requestId,
      );

      if (!canRetry || !error.retryable || retriesMade >= retryLimit) throw error;

      const backoff = retryDelay(retriesMade);
      const serverDelay = res.status === 429 ? retryAfterDelay(res.headers.get('retry-after')) : undefined;
      await new Promise((resolve) => setTimeout(resolve, Math.max(backoff, serverDelay ?? 0)));
      retriesMade++;
      continue;
    }

    return json as T;
  }
}

/**
 * FluxaPay SDK client.
 *
 * @example
 * ```ts
 * import { FluxaPay } from '@fluxapay/sdk';
 *
 * const client = new FluxaPay({ apiKey: 'sk_live_...' });
 *
 * const payment = await client.payments.create({
 *   amount: 49.99,
 *   currency: 'USD',
 *   customer_email: 'buyer@example.com',
 *   order_id: 'order_123',
 * });
 *
 * console.log(payment.checkout_url);
 * ```
 */
export class FluxaPay {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly retries: number;

  constructor(config: FluxaPayConfig) {
    if (!config.apiKey) throw new Error('FluxaPay: apiKey is required');
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.retries = config.retries ?? 3;
    registerTransport(this.baseUrl, this.apiKey, {
      timeoutMs: config.timeoutMs,
      onRequest: config.onRequest,
      onResponse: config.onResponse,
      fetch: config.fetch,
    });
  }

  // ── payments ───────────────────────────────────────────────────────────────

  readonly payments = {
    /**
     * Create a new payment link.
     * Returns a `checkout_url` your customer should be redirected to.
     * 
     * Canonical route: POST /api/payments
     */
    create: (params: CreatePaymentParams): Promise<Payment> =>
      request<Payment>(this.baseUrl, this.apiKey, 'POST', '/api/payments', params, this.retries),

    /**
     * Retrieve a payment by its ID.
     * 
     * Canonical route: GET /api/payments/:payment_id
     */
    get: (paymentId: string): Promise<Payment> =>
      request<Payment>(this.baseUrl, this.apiKey, 'GET', `/api/payments/${paymentId}`, undefined, this.retries),

    /**
     * Poll the current status of a payment.
     * 
     * Canonical route: GET /api/payments/:payment_id
     * (Status is included in the payment object)
     */
    getStatus: (paymentId: string): Promise<PaymentStatus> =>
      request<PaymentStatus>(this.baseUrl, this.apiKey, 'GET', `/api/payments/${paymentId}`, undefined, this.retries),

    /**
     * List recent payments.
     * 
     * Canonical route: GET /api/payments
     */
    list: (params?: { page?: number; limit?: number; status?: string; cursor?: string; maxItems?: number }): PagingIterable<Payment, PaymentListResponse> => {
      const paging = {
        page: params?.page ?? 1,
        limit: params?.limit ?? 50,
        ...(params?.cursor ? { cursor: params.cursor } : {}),
      };
      const fetchPage = (pageParams: PagingParams): Promise<PaymentListResponse> => {
        const qs = new URLSearchParams();
        if (pageParams.page !== undefined) qs.set('page', String(pageParams.page));
        qs.set('limit', String(pageParams.limit));
        if (pageParams.cursor) qs.set('cursor', pageParams.cursor);
        if (params?.status) qs.set('status', params.status);
        return request(this.baseUrl, this.apiKey, 'GET', `/api/payments?${qs.toString()}`, undefined, this.retries);
      };
      return new PagingIterable(fetchPage, { ...paging, maxItems: params?.maxItems });
    },
  };

  readonly paymentLinks = {
    /** Create a reusable payment link. */
    create: (params: CreatePaymentLinkParams): Promise<PaymentLink> =>
      request<PaymentLink>(this.baseUrl, this.apiKey, 'POST', '/api/v1/payment-links', params, this.retries),
  };

  // ── customers ──────────────────────────────────────────────────────────────

  readonly customers = {
    /** Create a customer for the authenticated merchant. */
    create: (params: CreateCustomerParams): Promise<Customer> =>
      request<Customer>(this.baseUrl, this.apiKey, 'POST', '/api/v1/customers', params, this.retries),

    /** Retrieve a customer and its payment summary. */
    get: (customerId: string): Promise<CustomerDetails> =>
      request<CustomerDetails>(this.baseUrl, this.apiKey, 'GET', `/api/v1/customers/${encodeURIComponent(customerId)}`, undefined, this.retries),

    /** List customers with optional search and creation-date filters. */
    list: (params?: CustomerListParams): Promise<CustomerListResponse> => {
      const qs = new URLSearchParams();
      if (params?.page !== undefined) qs.set('page', String(params.page));
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      if (params?.search !== undefined) qs.set('search', params.search);
      if (params?.created_after !== undefined) qs.set('created_after', params.created_after);
      if (params?.created_before !== undefined) qs.set('created_before', params.created_before);
      const query = qs.toString();
      return request(this.baseUrl, this.apiKey, 'GET', `/api/v1/customers${query ? `?${query}` : ''}`, undefined, this.retries);
    },

    /** Update a customer's profile. */
    update: (customerId: string, params: UpdateCustomerParams): Promise<Customer> =>
      request<Customer>(this.baseUrl, this.apiKey, 'PATCH', `/api/v1/customers/${encodeURIComponent(customerId)}`, params, this.retries),

    /** Soft-delete and anonymize a customer. */
    delete: (customerId: string): Promise<void> =>
      request<void>(this.baseUrl, this.apiKey, 'DELETE', `/api/v1/customers/${encodeURIComponent(customerId)}`, undefined, this.retries),
  };

  // ── refunds ────────────────────────────────────────────────────────────────

  readonly refunds = {
    /** Create a refund for a payment. */
    create: (params: CreateRefundParams): Promise<RefundResponse> =>
      request<RefundResponse>(this.baseUrl, this.apiKey, 'POST', '/api/v1/refunds', params, this.retries),

    /** Retrieve a refund by ID. */
    get: (refundId: string): Promise<RefundResponse> =>
      request<RefundResponse>(this.baseUrl, this.apiKey, 'GET', `/api/v1/refunds/${encodeURIComponent(refundId)}`, undefined, this.retries),

    /** List refunds with optional status or payment filters. */
    list: (params?: RefundListParams): Promise<RefundListResponse> => {
      const qs = new URLSearchParams();
      if (params?.page !== undefined) qs.set('page', String(params.page));
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      if (params?.status !== undefined) qs.set('status', params.status);
      if (params?.payment_id !== undefined) qs.set('payment_id', params.payment_id);
      const query = qs.toString();
      return request(this.baseUrl, this.apiKey, 'GET', `/api/v1/refunds${query ? `?${query}` : ''}`, undefined, this.retries);
    },
  };

  // ── settlements ─────────────────────────────────────────────────────────────

  readonly settlements = {
    /**
     * List settlements for the authenticated merchant.
     * 
     * Canonical route: GET /api/settlements
     */
    list: (params?: {
      page?: number;
      limit?: number;
      status?: string;
      currency?: string;
      date_from?: string;
      date_to?: string;
    }): Promise<{ settlements: unknown[]; total: number }> => {
      const qs = new URLSearchParams();
      if (params?.page) qs.set('page', String(params.page));
      if (params?.limit) qs.set('limit', String(params.limit));
      if (params?.status) qs.set('status', params.status);
      if (params?.currency) qs.set('currency', params.currency);
      if (params?.date_from) qs.set('date_from', params.date_from);
      if (params?.date_to) qs.set('date_to', params.date_to);
      const query = qs.toString();
      return request(this.baseUrl, this.apiKey, 'GET', `/api/settlements${query ? `?${query}` : ''}`, undefined, this.retries);
    },

    /**
     * Get settlement summary statistics.
     * 
     * Canonical route: GET /api/settlements/summary
     */
    summary: (): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'GET', '/api/settlements/summary', undefined, this.retries),

    /**
     * Get a specific settlement by ID.
     * 
     * Canonical route: GET /api/settlements/:settlement_id
     */
    get: (settlementId: string): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'GET', `/api/settlements/${settlementId}`, undefined, this.retries),

    /**
     * Export settlement report.
     * 
     * Canonical route: GET /api/settlements/:settlement_id/export
     */
    export: (settlementId: string, format: 'pdf' | 'csv' = 'pdf'): Promise<Blob> =>
      request(this.baseUrl, this.apiKey, 'GET', `/api/settlements/${settlementId}/export?format=${format}`, undefined, this.retries),
  };

  // ── merchant ────────────────────────────────────────────────────────────────

  readonly merchant = {
    /**
     * Get the authenticated merchant's profile.
     * 
     * Canonical route: GET /api/merchants/me
     */
    getProfile: (): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'GET', '/api/merchants/me', undefined, this.retries),

    /**
     * Update the authenticated merchant's profile.
     * 
     * Canonical route: PATCH /api/merchants/me
     */
    updateProfile: (data: {
      business_name?: string;
      email?: string;
      settlement_schedule?: 'daily' | 'weekly';
      settlement_day?: number;
    }): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'PATCH', '/api/merchants/me', data, this.retries),

    /**
     * Update webhook URL.
     * 
     * Canonical route: PATCH /api/merchants/me/webhook
     */
    updateWebhook: (webhook_url: string): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'PATCH', '/api/merchants/me/webhook', { webhook_url }, this.retries),

    /**
     * Update settlement schedule.
     * 
     * Canonical route: PATCH /api/merchants/me/settlement-schedule
     */
    updateSettlementSchedule: (data: {
      settlement_schedule: 'daily' | 'weekly';
      settlement_day?: number;
    }): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'PATCH', '/api/merchants/me/settlement-schedule', data, this.retries),

    /**
     * Add a bank account for settlements.
     * 
     * Canonical route: POST /api/merchants/me/bank-account
     */
    addBankAccount: (data: {
      account_number: string;
      bank_name: string;
      bank_code: string;
      account_name?: string;
    }): Promise<unknown> =>
      request(this.baseUrl, this.apiKey, 'POST', '/api/merchants/me/bank-account', data, this.retries),
  };

  // ── webhooks ────────────────────────────────────────────────────────────────

  readonly webhooks = {
    /**
     * Verify a webhook signature.
     *
     * FluxaPay signs webhook payloads using HMAC-SHA256.
     * The signature covers the payload **and** the timestamp header, so
     * provide the same `X-FluxaPay-Timestamp` value if you have it.
     *
     * @example
     * ```ts
     * const isValid = client.webhooks.verify(rawBody, signature, webhookSecret, timestamp);
     * if (!isValid) throw new Error('Invalid webhook signature');
     * const event = JSON.parse(rawBody) as WebhookEvent;
     * ```
     */
    verify: (rawBody: string, signature: string, webhookSecret: string, timestamp?: string): boolean => {
      // Delegates to the standalone verifyWebhookSignature helper.
      // Node.js 18+ only – never expose your webhook secret client-side.
      const ts = timestamp ?? new Date().toISOString();
      return verifyWebhookSignature(rawBody, signature, ts, webhookSecret, {
        // When no timestamp is provided we skip replay-protection by using a large window.
        toleranceSeconds: timestamp ? 300 : Number.MAX_SAFE_INTEGER,
      }).valid;
    },

    /**
     * Verify a webhook and return the parsed event, throwing on failure.
     *
     * Uses a constant-time comparison and rejects deliveries whose
     * `X-FluxaPay-Timestamp` is outside `toleranceSeconds` (default 300).
     *
     * @throws {SignatureVerificationError} invalid or missing signature
     * @throws {TimestampToleranceError}    timestamp outside the tolerance window
     *
     * @example
     * ```ts
     * const event = client.webhooks.verifySignature(req.body, req.headers, process.env.FLUXAPAY_WEBHOOK_SECRET!);
     * ```
     */
    verifySignature: (
      rawBody: string | Buffer,
      signatureHeader: WebhookSignatureHeader,
      secret: string,
      toleranceSeconds: number = DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
    ): WebhookEvent => verifySignature(rawBody, signatureHeader, secret, toleranceSeconds),

    /**
     * Parse and return a typed `WebhookEvent` from the raw body string.
     * Always call `verify()` before parsing in production.
     */
    parse: (rawBody: string): WebhookEvent => {
      return JSON.parse(rawBody) as WebhookEvent;
    },
  };

  // ── invoices ─────────────────────────────────────────────────────────────────

  readonly invoices = {
    /**
     * Create a new invoice.
     * 
     * Canonical route: POST /api/invoices
     */
    create: (params: CreateInvoiceParams): Promise<Invoice> =>
      request<Invoice>(this.baseUrl, this.apiKey, 'POST', '/api/invoices', params, this.retries),

    /**
     * Retrieve an invoice by its ID.
     * 
     * Canonical route: GET /api/invoices/:invoice_id
     */
    get: (invoiceId: string): Promise<Invoice> =>
      request<Invoice>(this.baseUrl, this.apiKey, 'GET', `/api/invoices/${invoiceId}`, undefined, this.retries),

    /**
     * List invoices.
     * 
     * Canonical route: GET /api/invoices
     */
    list: (params?: { page?: number; limit?: number; status?: string }): Promise<{ invoices: Invoice[]; total: number }> => {
      const qs = new URLSearchParams();
      if (params?.page) qs.set('page', String(params.page));
      if (params?.limit) qs.set('limit', String(params.limit));
      if (params?.status) qs.set('status', params.status);
      const query = qs.toString();
      return request(this.baseUrl, this.apiKey, 'GET', `/api/invoices${query ? `?${query}` : ''}`, undefined, this.retries);
    },

    /**
     * Update invoice status.
     * 
     * Canonical route: PATCH /api/invoices/:invoice_id/status
     */
    updateStatus: (invoiceId: string, status: Invoice['status']): Promise<Invoice> =>
      request<Invoice>(this.baseUrl, this.apiKey, 'PATCH', `/api/invoices/${invoiceId}/status`, { status }, this.retries),
  };
}

export default FluxaPay;
export * from './telemetry';
export * from './batchPaymentLinks';
export * from './mock';

/**
 * Auto-paging iterator for list methods that support pagination.
 * Automatically fetches subsequent pages as you iterate.
 * 
 * @example
 * ```ts
 * for await (const payment of autoPagingIterator(client.payments.list, { limit: 10 })) {
 *   console.log(payment);
 * }
 * ```
 */
export async function* autoPagingIterator<T extends { id: string }>(
  listFn: (params: { page: number; limit: number }) => Promise<Record<string, T[] | number> & { total: number }>,
  options: { limit?: number; maxItems?: number } = {}
): AsyncGenerator<T, void, unknown> {
  const { limit = 50, maxItems } = options;
  let page = 1;
  let yielded = 0;

  while (true) {
    const response = await listFn({ page, limit });
    const items = Object.values(response).find(Array.isArray) as T[] | undefined;
    if (!items) break;

    for (const item of items) {
      if (maxItems && yielded >= maxItems) return;
      yield item;
      yielded++;
    }

    if (items.length < limit) break; // Last page
    page++;
  }
}
