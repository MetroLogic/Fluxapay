import { apiError } from "../helpers/apiError.helper";
import { ErrorCode } from "../types/errors";
import { PrismaClient, Prisma } from "../generated/client/client";
import { prisma } from "../config/prisma";
import {
  normalizeCheckoutAccentHex,
  normalizeCheckoutLogoUrl,
} from "../utils/checkout-branding.util";
import { countryMap } from "../utils/country-map.util";
import bcrypt from "bcrypt";
import { assertSafeWebhookUrl } from "../utils/webhookUrlSsrf.util";
import { createOtp, verifyOtp as verifyOtpService } from "./otp.service";
import { sendOtpEmail } from "./email.service";
import { sendMerchantOtpSms } from "./smsOtp.service";
import { isDevEnv } from "../helpers/env.helper";
import { generateToken } from "../helpers/jwt.helper";
import { merchantRegistryService } from "./merchantRegistry.service";
import { generateApiKey, generateWebhookSecret, hashKey, getLastFour, ApiKeyMode } from "../helpers/crypto.helper";
import { invalidateApiKeyCacheForMerchant } from "../utils/apiKeyCache.util";
import * as crypto from "crypto";
import { type AuditRequestContext, recordApiKeyEvent } from "./apiKeyAudit.service";
import {
  logMerchantProfileUpdate,
  logBankAccountChange,
  logApiKeyRotation,
  logWebhookSecretRotation,
} from "./audit.service";

const DEFAULT_API_KEY_ROTATION_GRACE_PERIOD_HOURS = 24;

function getApiKeyRotationGracePeriodHours(configuredHours?: number): number {
  if (configuredHours === undefined) {
    return DEFAULT_API_KEY_ROTATION_GRACE_PERIOD_HOURS;
  }
  if (!Number.isFinite(configuredHours) || configuredHours <= 0) {
    throw apiError(400, ErrorCode.INVALID_REQUEST_BODY, "gracePeriodHours must be a positive number");
  }
  return configuredHours;
}


export async function signupMerchantService(data: {
  business_name: string;
  email: string;
  phone_number: string;
  country: string;
  settlement_currency: string;
  password: string;
  account_name?: string;
  account_number?: string;
  bank_name?: string;
  bank_code?: string;
}) {
  const {
    email,
    phone_number,
    password,
    business_name,
    country,
    settlement_currency,
    account_name,
    account_number,
    bank_name,
    bank_code,
  } = data;

  // Check duplicates
  const existing = await prisma.merchant.findFirst({
    where: { OR: [{ email }, { phone_number }] },
  });
  if (existing)
    throw apiError(400, ErrorCode.EMAIL_ALREADY_REGISTERED, "Email or phone already registered");

  // Hash password
  const hashedPassword = await bcrypt.hash(password, 10);

  // Generate API key
  const apiKey = generateApiKey();
  const apiKeyHashed = await hashKey(apiKey);
  const apiKeyLastFour = getLastFour(apiKey);

  // Create merchant and bank account in a transaction
  const result = await prisma.$transaction(async (tx) => {
    const merchant = await tx.merchant.create({
      data: {
        business_name,
        email,
        phone_number,
        country,
        settlement_currency,
        webhook_secret: crypto.randomBytes(32).toString("hex"),
        password: hashedPassword,
        api_key_hashed: apiKeyHashed,
        api_key_last_four: apiKeyLastFour,
      },
    });

    if (account_name && account_number && bank_name) {
      await tx.bankAccount.create({
        data: {
          merchantId: merchant.id,
          account_name,
          account_number,
          bank_name,
          bank_code,
          currency: settlement_currency,
          country,
        },
      });
    }

    return merchant;
  });

  const merchant = result;

  // On-chain registration (non-blocking)
  merchantRegistryService.register_merchant(merchant.id, business_name, settlement_currency).catch(err => {
    if (isDevEnv()) {
      console.error("Non-blocking error during on-chain merchant registration:", err);
    }
  });

  // Generate OTP (non-blocking — merchant record is already committed)
  try {
    const otp = await createOtp(merchant.id, "email", email);
    await sendOtpEmail(email, otp);
  } catch (err) {
    console.error("OTP email delivery failed during signup:", err);
  }

  return {
    message: "Merchant registered. Verify OTP to activate.",
    merchantId: merchant.id,
    apiKey,
  };
}

export async function loginMerchantService(data: {
  email: string;
  password: string;
}) {
  const { email, password } = data;
  const merchant = await prisma.merchant.findUnique({ where: { email } });

  if (!merchant) throw apiError(400, ErrorCode.INVALID_CREDENTIALS, "Invalid credentials");
  if (merchant.status !== "active")
    throw apiError(403, ErrorCode.ACCOUNT_NOT_VERIFIED, "Account not verified");

  const match = await bcrypt.compare(password, merchant.password);
  if (!match) throw apiError(400, ErrorCode.INVALID_CREDENTIALS, "Invalid credentials");
  //   jwt sign
  const { token } = generateToken(merchant.id, merchant.email);
  return { message: "Login successful", merchantId: merchant.id, token };
}

export async function verifyOtpMerchantService(data: {
  merchantId: string;
  channel: "email" | "phone";
  otp: string;
}) {
  const { merchantId, channel, otp } = data;

  const { success, message } = await verifyOtpService(merchantId, channel, otp);
  if (!success) throw apiError(400, ErrorCode.VALIDATION_ERROR, message ?? "Validation failed");

  // Activate merchant
  await prisma.merchant.update({
    where: { id: merchantId },
    data: { status: "active" },
  });

  return { message: "Merchant verified and activated" };
}

export async function resendOtpMerchantService(data: {
  merchantId: string;
  channel: "email" | "phone";
  ip?: string;
}) {
  const { merchantId, channel, ip } = data;
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
  });

  if (!merchant) throw apiError(404, ErrorCode.MERCHANT_NOT_FOUND, "Merchant not found");


  const otp = await createOtp(merchantId, channel, channel === "email" ? merchant.email : undefined);
  if (channel === "email") {
    await sendOtpEmail(merchant.email, otp);
  } else {
    await sendMerchantOtpSms(merchantId, merchant.phone_number, otp, ip);
  }

  return { message: "OTP resent" };
}

export async function getMerchantUserService(data: {
  merchantId: string;
}) {
  const { merchantId } = data;
  const merchant = await prisma.merchant.findUnique({
    where: { id: merchantId },
    include: { bankAccount: true },
  });

  if (!merchant) throw apiError(404, ErrorCode.MERCHANT_NOT_FOUND, "Merchant not found");

  const { api_key_hashed, api_key_last_four, ...merchantData } = merchant;
  const apiKeyMasked = merchant.api_key_last_four ? `sk_live_****${merchant.api_key_last_four}` : null;

  return {
    message: "Merchant found",
    merchant: {
      ...merchantData,
      api_key_masked: apiKeyMasked,
      api_key_last_four: merchant.api_key_last_four,
    }
  };
}

export async function regenerateApiKeyService(data: {
  merchantId: string;
  mode?: ApiKeyMode;
  gracePeriodHours?: number;
  /** Who triggered this and from where (#1250 audit trail). */
  auditContext?: AuditRequestContext;
  /** Recorded action; `rotateApiKeyService` passes "rotated". */
  auditAction?: "regenerated" | "rotated";
}) {
  const { merchantId, mode = "live" } = data;
  const gracePeriodHours = getApiKeyRotationGracePeriodHours(data.gracePeriodHours);
  const expiresAt = new Date(Date.now() + gracePeriodHours * 60 * 60 * 1000);

  const apiKey = generateApiKey(mode);
  const apiKeyHashed = await hashKey(apiKey);
  const apiKeyLastFour = getLastFour(apiKey);

  let previousLastFour: string | null = null;
  let newKeyId: string | null = null;

  await prisma.$transaction(async (tx) => {
    const merchant = await tx.merchant.findUnique({
      where: { id: merchantId },
      select: { api_key_hashed: true, api_key_last_four: true },
    });
    previousLastFour = merchant?.api_key_last_four ?? null;

    if (merchant?.api_key_hashed && merchant.api_key_last_four) {
      const existingKey = await tx.apiKey.findUnique({
        where: { key_hash: merchant.api_key_hashed },
        select: { id: true },
      });

      if (existingKey) {
        await tx.apiKey.update({
          where: { id: existingKey.id },
          data: { status: "active", expires_at: expiresAt },
        });
      } else {
        await tx.apiKey.create({
          data: {
            merchantId,
            name: "Rotated API key",
            key_hash: merchant.api_key_hashed,
            key_last_four: merchant.api_key_last_four,
            environment: mode,
            expires_at: expiresAt,
          },
        });
      }
    }

    await tx.merchant.update({
      where: { id: merchantId },
      data: {
        api_key_hashed: apiKeyHashed,
        api_key_last_four: apiKeyLastFour,
      },
    });

    const created = await tx.apiKey.create({
      data: {
        merchantId,
        name: "Primary API key",
        key_hash: apiKeyHashed,
        key_last_four: apiKeyLastFour,
        environment: mode,
      },
    });
    newKeyId = created.id;
  });

  await invalidateApiKeyCacheForMerchant(merchantId);

  // Audit log: API key rotation
  logApiKeyRotation({ merchantId, lastFour: apiKeyLastFour }).catch(() => {});
  await recordApiKeyEvent({
    merchantId,
    action: data.auditAction ?? "regenerated",
    context: data.auditContext ?? { actorId: merchantId, actorType: "api_key" },
    apiKeyId: newKeyId,
    // safeKeyPrefix inside the audit service reduces this to e.g. "sk_live_".
    keyPrefix: apiKey,
    keyLastFour: apiKeyLastFour,
    environment: mode,
    metadata: {
      previousKeyLastFour: previousLastFour,
      previousKeyExpiresAt: expiresAt.toISOString(),
      gracePeriodHours,
    },
  });

  return { message: "API key rotated", apiKey, expiresAt, gracePeriodHours };
}

export async function rotateApiKeyService(data: {
  merchantId: string;
  gracePeriodHours?: number;
  auditContext?: AuditRequestContext;
}) {
  return regenerateApiKeyService({ ...data, auditAction: "rotated" });
}

export async function updateMerchantProfileService(data: {
  merchantId: string;
  business_name?: string;
  email?: string;
}) {
  const { merchantId, ...updateData } = data;

  // Fetch old values for audit log
  const existing = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { business_name: true, email: true },
  });

  const merchant = await prisma.merchant.update({
    where: { id: merchantId },
    data: updateData,
  });

  // Audit log: profile change
  if (existing) {
    const changedFields = Object.keys(updateData).filter(
      (k) => (updateData as any)[k] !== (existing as any)[k],
    );
    if (changedFields.length > 0) {
      const oldValues: Record<string, any> = {};
      const newValues: Record<string, any> = {};
      for (const field of changedFields) {
        oldValues[field] = (existing as any)[field];
        newValues[field] = (updateData as any)[field];
      }
      logMerchantProfileUpdate({ merchantId, changedFields, oldValues, newValues }).catch(() => {});
    }
  }

  return { message: "Profile updated", merchant };
}

export async function updateMerchantWebhookService(data: {
  merchantId: string;
  webhook_url: string;
}) {
  const { merchantId, webhook_url } = data;
  await assertSafeWebhookUrl(webhook_url);
  await prisma.merchant.update({
    where: { id: merchantId },
    data: { webhook_url },
  });
  return { message: "Webhook URL updated", webhook_url };
}

export async function rotateWebhookSecretService(data: {
  merchantId: string;
}) {
  const { merchantId } = data;

  const existing: any = await (prisma.merchant as any).findUnique({
    where: { id: merchantId },
    select: { webhook_secret: true, webhook_secret_secondary: true },
  });

  if (existing?.webhook_secret_secondary) {
    throw apiError(
      409,
      ErrorCode.WEBHOOK_ROTATION_IN_PROGRESS,
      "A webhook key rotation is already in progress. Promote or revoke the secondary key first.",
    );
  }

  const newSecret = `whsec_${crypto.randomBytes(32).toString("hex")}`;

  await (prisma.merchant as any).update({
    where: { id: merchantId },
    data: {
      webhook_secret_secondary: newSecret,
      webhook_secret_secondary_created_at: new Date(),
    },
  });

  // Audit log: webhook secret rotation. The raw secret values (old or new)
  // are never logged — only the last 4 characters of the previous secret
  // are recorded, as a fingerprint for forensic/audit purposes.
  logWebhookSecretRotation({
    merchantId,
    previousSecretLastFour: existing?.webhook_secret ? getLastFour(existing.webhook_secret) : undefined,
  }).catch(() => {});

  return {
    message: "Webhook secret rotation initiated. Both keys are active during the grace window.",
    webhook_secret: newSecret,
  };
}

export async function updateSettlementScheduleService(data: {
  merchantId: string;
  settlement_schedule: "daily" | "weekly";
  settlement_day?: number;
}) {
  const { merchantId, settlement_schedule, settlement_day } = data;

  // Enforce data consistency: clear the day if schedule is daily
  const finalSettlementDay = settlement_schedule === "daily" ? null : settlement_day;

  // Fetch old values for audit log
  const existing = await prisma.merchant.findUnique({
    where: { id: merchantId },
    select: { settlement_schedule: true, settlement_day: true },
  });

  await prisma.merchant.update({
    where: { id: merchantId },
    data: { 
      settlement_schedule, 
      settlement_day: finalSettlementDay 
    },
  });

  // Audit log: schedule change
  if (existing) {
    const updateData = { settlement_schedule, settlement_day: finalSettlementDay };
    const changedFields = Object.keys(updateData).filter(
      (k) => (updateData as any)[k] !== (existing as any)[k],
    );
    if (changedFields.length > 0) {
      const oldValues: Record<string, any> = {};
      const newValues: Record<string, any> = {};
      for (const field of changedFields) {
        oldValues[field] = (existing as any)[field];
        newValues[field] = (updateData as any)[field];
      }
      logMerchantProfileUpdate({ merchantId, changedFields, oldValues, newValues }).catch(() => {});
    }
  }

  return { message: "Settlement schedule updated", settlement_schedule, settlement_day: finalSettlementDay };
}

export async function updateBankAccountService(data: {
  merchantId: string;
  account_name?: string;
  account_number?: string;
  bank_name?: string;
  bank_code?: string;
  currency?: string;
  country?: string;
}) {
  const { merchantId, ...updates } = data;

  const existing = await prisma.bankAccount.findUnique({ where: { merchantId } });
  if (!existing) throw apiError(404, ErrorCode.NO_BANK_ACCOUNT, 'No bank account found. Use POST /me/bank-account to create one.');

  // Cross-validate country/currency when both are present after merge
  const mergedCountry = updates.country ?? existing.country;
  const mergedCurrency = updates.currency ?? existing.currency;
  const entry = countryMap.find((x) => x.countryCode === mergedCountry);
  if (entry && entry.currencyCode !== mergedCurrency) {
    throw apiError(
      400,
      ErrorCode.INVALID_CURRENCY,
      `Currency ${mergedCurrency} is not valid for country ${mergedCountry}. Expected ${entry.currencyCode}.`,
    );
  }

  const changedFields = Object.keys(updates).filter(
    (k) => (updates as any)[k] !== undefined && (updates as any)[k] !== (existing as any)[k],
  );

  const bankAccount = await prisma.bankAccount.update({
    where: { merchantId },
    data: updates,
  });

  if (changedFields.length > 0) {
    const oldValues: Record<string, any> = {};
    const newValues: Record<string, any> = {};
    for (const field of changedFields) {
      oldValues[field] = (existing as any)[field];
      newValues[field] = field === 'account_number'
        ? `****${String((updates as any)[field]).slice(-4)}`
        : (updates as any)[field];
    }
    logBankAccountChange({ merchantId, action: 'updated', changedFields, oldValues, newValues }).catch(() => {});
  }

  return { message: 'Bank account updated', bankAccount };
}

export async function addBankAccountService(data: {
  merchantId: string;
  account_name: string;
  account_number: string;
  bank_name: string;
  bank_code?: string;
  currency: string;
  country: string;
}) {
  const { merchantId, ...bankData } = data;

  // Fetch existing bank account for audit diff
  const existing = await prisma.bankAccount.findUnique({
    where: { merchantId },
  });

  const bankAccount = await prisma.bankAccount.upsert({
    where: { merchantId },
    create: { merchantId, ...bankData },
    update: bankData,
  });

  // Audit log: bank account created or updated
  const action = existing ? "updated" : "created";
  const changedFields = existing
    ? Object.keys(bankData).filter((k) => (bankData as any)[k] !== (existing as any)[k])
    : Object.keys(bankData);

  const oldValues: Record<string, any> = {};
  const newValues: Record<string, any> = {};
  for (const field of changedFields) {
    oldValues[field] = existing ? (existing as any)[field] : null;
    // Mask account number in audit log
    newValues[field] = field === "account_number"
      ? `****${String((bankData as any)[field]).slice(-4)}`
      : (bankData as any)[field];
  }

  logBankAccountChange({ merchantId, action, changedFields, oldValues, newValues }).catch(() => {});

  return { message: "Bank account updated", bankAccount };
}
