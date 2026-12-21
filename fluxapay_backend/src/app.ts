import express, { Router } from "express";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { specs } from "./docs/swagger";
import { apiError, sendApiError } from "./helpers/apiError.helper";
import { ErrorCode } from "./types/errors";
import { prisma } from "./config/prisma";
import { getDatabasePoolSnapshots } from "./config/database";
import { requestIdMiddleware } from "./middleware/requestId.middleware";
import {
  requestLoggingMiddleware,
  errorLoggingMiddleware,
} from "./middleware/requestLogging.middleware";
import { createMetricsMiddleware } from "./middleware/metrics.middleware";
import { corsMiddleware } from "./middleware/cors.middleware";
import { adminRateLimit, globalRateLimit, merchantRateLimit } from "./middleware/rateLimit.middleware";

import merchantRoutes from "./routes/merchant.route";
import { createHealthRouter } from "./routes/health.route";
import settlementRoutes from "./routes/settlement.route";
import addressPoolRoutes from "./routes/addressPool.route";
import fxRoutes from "./routes/fx.route";
import kycRoutes from "./routes/kyc.route";
import webhookRoutes from "./routes/webhook.route";
import paymentRoutes from "./routes/payment.route";
import invoiceRoutes from "./routes/invoice.route";
import customerRoutes from "./routes/customer.route";
import refundRoutes from "./routes/refund.route";
import reconciliationRoutes from "./routes/reconciliation.route";
import paymentLinkRoutes from "./routes/paymentLink.route";
import dailyReconciliationRoutes from "./routes/dailyReconciliation.route";
import sweepRoutes from "./routes/sweep.route";
import systemRoutes from "./routes/system.route";
import adminConfigRoutes from "./routes/adminConfig.route";
import keysRoutes from "./routes/keys.route";
import settlementBatchRoutes from "./routes/settlementBatch.route";
import dashboardRoutes from "./routes/dashboard.route";
import auditRoutes from "./routes/audit.route";
import merchantDeletionRoutes from "./routes/merchantDeletion.route";
import dataExportRoutes from "./routes/dataExport.route";
import usageRoutes from "./routes/usage.route";
import adminUsageRoutes from "./routes/adminUsage.route";
import oracleRoutes from "./routes/oracle.route";
import chargesRoutes from "./routes/charges.route";
import apiKeyRoutes from "./routes/apiKey.route";
import unallocatedDepositRoutes from "./routes/unallocatedDeposit.route";
import authRoutes from "./routes/auth.route";
import passwordRoutes from "./routes/password.route";
import escrowRoutes from "./routes/escrow.route";
import emailRoutes from "./routes/email.route";

const app = express();
// Observability Middleware (must be first)
app.use(requestIdMiddleware);
app.use(requestLoggingMiddleware);
app.use(createMetricsMiddleware(getDatabasePoolSnapshots));

// CORS Middleware (before routes, after observability)
app.use(corsMiddleware);

/**
 * JSON body parser with a configurable size limit.
 *
 * Express throws a PayloadTooLargeError (status 413, type "entity.too.large")
 * when the body exceeds the limit. The error handler below converts that into
 * a structured JSON 413 response before it reaches any route handler.
 *
 * Configure via REQUEST_BODY_SIZE_LIMIT env var (default: "1mb").
 * Accepts any value accepted by the `bytes` package: "500kb", "2mb", etc.
 */
const bodyLimit = process.env.REQUEST_BODY_SIZE_LIMIT || "1mb";
app.use(express.json({ limit: bodyLimit }));

/**
 * Payload-too-large error handler.
 * Must be registered immediately after express.json() so it catches the error
 * before any route middleware runs.
 */
app.use(
  (
    err: Error & { type?: string; status?: number },
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (err.type === "entity.too.large" || err.status === 413) {
      return sendApiError(
        res,
        apiError(
          413,
          ErrorCode.PAYLOAD_TOO_LARGE,
          `Request body exceeds the ${bodyLimit} limit. Reduce the payload size and try again.`,
          { details: { limit: bodyLimit } },
        ),
      );
    }
    next(err);
  },
);

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    hsts: process.env.NODE_ENV === "production",
  }),
);

app.use((req, res, next) => {
  if (req.path.startsWith("/api/v1") || req.path === "/health") {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
  }
  next();
});

// Per-IP cap for all /api/v1 traffic (see PUBLIC_API_IP_RATE_MAX). Authenticated
// routes also use merchantApiKeyRateLimit in route files.
app.use("/api/v1", globalRateLimit());

// Swagger UI
if (process.env.NODE_ENV !== "production") {
  app.use(
    "/api-docs",
    helmet.contentSecurityPolicy({
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
    swaggerUi.serve,
    swaggerUi.setup(specs),
  );

  // Also expose a more human-friendly path for local/non-production environments
  app.use(
    "/api/docs",
    helmet.contentSecurityPolicy({
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
    swaggerUi.serve,
    swaggerUi.setup(specs),
  );

  // Serve JSON spec for non-production as well
  app.get("/api-docs.json", (_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.send(specs);
  });
} else {
  // In production, still serve the JSON spec at /api-docs.json for automated tooling if desired
  app.get("/api-docs.json", (_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.send(specs);
  });
}

// ── Merchants (single canonical mount) ────────────────────────────────────────
// All merchant-scoped sub-routers are combined here so that
// /api/v1/merchants is mounted exactly once.
const merchantRouter = Router();
merchantRouter.use("/kyc", kycRoutes);
merchantRouter.use("/export", dataExportRoutes);
merchantRouter.use("/", usageRoutes);
merchantRouter.use("/", merchantDeletionRoutes);
merchantRouter.use("/", merchantRoutes);
app.use("/api/v1/merchants", merchantRouter);

// ── Core resource routes ───────────────────────────────────────────────────────
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1", passwordRoutes);
app.use("/api/v1", escrowRoutes);
app.use("/api/v1/settlements", settlementRoutes);
app.use("/api/v1/webhooks", webhookRoutes);
app.use("/api/v1/payments", paymentRoutes);
app.use("/api/v1/charges", chargesRoutes);
app.use("/api/v1/invoices", invoiceRoutes);
app.use("/api/v1/customers", customerRoutes);
app.use("/api/v1/payment-links", paymentLinkRoutes);
app.use("/api/v1/reports/reconciliation", dailyReconciliationRoutes);
app.use("/api/v1/refunds", refundRoutes);
app.use("/api/v1/admin/address-pool", adminRateLimit(), addressPoolRoutes);
app.use("/api/v1/fx-rates", fxRoutes);
app.use("/api/v1/keys", keysRoutes);
app.use("/api/v1/api-keys", apiKeyRoutes);
app.use("/api/v1/dashboard", merchantRateLimit(), dashboardRoutes);

// ── Admin routes ───────────────────────────────────────────────────────────────
app.use("/api/v1/admin/reconciliation", adminRateLimit(), reconciliationRoutes);
app.use("/api/v1/admin/usage", adminRateLimit(), adminUsageRoutes);
app.use("/api/v1/admin/settlement", adminRateLimit(), settlementBatchRoutes);
app.use("/api/v1/admin/sweep", adminRateLimit(), sweepRoutes);
app.use("/api/v1/admin/system", adminRateLimit(), systemRoutes);
app.use("/api/v1/admin/config", adminRateLimit(), adminConfigRoutes);
app.use("/api/v1/admin/unallocated-deposits", adminRateLimit(), unallocatedDepositRoutes);
app.use("/api/v1/admin", adminRateLimit(), auditRoutes);
app.use("/api/v1", oracleRoutes);
app.use("/api/v1/email", emailRoutes);

// Health probes (no auth, not rate-limited)
app.use("/health", createHealthRouter(prisma));
// Basic health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date() });
});

// Error logging middleware (must be last)
app.use(errorLoggingMiddleware);

export { app, prisma };
