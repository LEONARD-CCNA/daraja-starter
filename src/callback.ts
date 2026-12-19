/**
 * Reads the JSON Safaricom posts to the callback URL when an STK prompt ends.
 *
 *   { "Body": { "stkCallback": { "MerchantRequestID", "CheckoutRequestID", "ResultCode", "ResultDesc",
 *       "CallbackMetadata": { "Item": [ { "Name": "Amount", "Value": 1 }, { "Name": "MpesaReceiptNumber", ... },
 *       { "Name": "TransactionDate", "Value": 20191219102115 }, { "Name": "PhoneNumber", "Value": 254708374149 } ] } } } }
 *
 * CallbackMetadata only comes with successful payments.
 */
export class CallbackError extends Error {}

export interface StkCallback {
  merchantRequestId: string;
  checkoutRequestId: string;
  resultCode: number;
  resultDesc: string;
  amount: number | null;
  receipt: string | null;
  transactionTime: string | null;
  phone: string | null;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

export function parseCallback(body: unknown): StkCallback {
  const callback = isObject(body) && isObject(body["Body"]) ? body["Body"]["stkCallback"] : undefined;
  if (!isObject(callback)) throw new CallbackError("Not an STK callback: Body.stkCallback is missing.");
  const checkoutRequestId = callback["CheckoutRequestID"];
  if (typeof checkoutRequestId !== "string" || !checkoutRequestId) throw new CallbackError("The callback has no CheckoutRequestID.");
  const resultCode = Number(callback["ResultCode"]);
  if (!Number.isInteger(resultCode)) throw new CallbackError("The callback has no ResultCode.");

  const items = new Map<string, unknown>();
  const metadata = callback["CallbackMetadata"];
  if (isObject(metadata) && Array.isArray(metadata["Item"])) {
    for (const item of metadata["Item"]) {
      if (isObject(item) && typeof item["Name"] === "string") items.set(item["Name"], item["Value"]);
    }
  }
  const amount = items.has("Amount") ? Number(items.get("Amount")) : null;
  const receipt = items.get("MpesaReceiptNumber");
  const phone = items.get("PhoneNumber");

  return {
    merchantRequestId: String(callback["MerchantRequestID"] ?? ""),
    checkoutRequestId,
    resultCode,
    resultDesc: String(callback["ResultDesc"] ?? ""),
    amount: amount !== null && Number.isFinite(amount) ? amount : null,
    receipt: typeof receipt === "string" && receipt ? receipt : null,
    transactionTime: transactionTime(items.get("TransactionDate")),
    phone: phone === undefined || phone === null || phone === "" ? null : String(phone),
  };
}

/** 20191219102115 (Nairobi time) becomes 2019-12-19T10:21:15+03:00. */
export function transactionTime(value: unknown): string | null {
  const digits = value === undefined || value === null ? "" : String(value);
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(digits);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+03:00` : null;
}

/** The answer Safaricom expects, sent for every callback we accept so it doesn't keep retrying. */
export const ACKNOWLEDGEMENT = { ResultCode: 0, ResultDesc: "Accepted" } as const;
