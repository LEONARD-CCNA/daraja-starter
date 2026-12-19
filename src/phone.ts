/**
 * Kenyan mobile numbers in the one form Daraja accepts: 254 followed by nine digits starting with 7 or 1.
 * People type them every way: 0712 345 678, +254 712-345-678, 712345678. All of those become 254712345678.
 */
export class PhoneError extends Error {}

export function normalisePhone(input: string): string {
  const digits = input.replace(/[\s\-().]/g, "").replace(/^\+/, "");
  if (!/^\d+$/.test(digits)) throw new PhoneError("A phone number can only contain digits, spaces, dashes and a leading +.");
  let national: string;
  if (digits.startsWith("254")) national = digits.slice(3);
  else if (digits.startsWith("0")) national = digits.slice(1);
  else national = digits;
  if (!/^[71]\d{8}$/.test(national)) {
    throw new PhoneError("Enter a Kenyan mobile number, like 0712 345 678 or 0110 123 456.");
  }
  return "254" + national;
}

/** For logs: enough to tell numbers apart, not enough to call anyone. 254712345678 becomes 254712***678. */
export function maskPhone(phone: string): string {
  return phone.length > 9 ? phone.slice(0, 6) + "***" + phone.slice(-3) : "***";
}
