/** Currency for new product prices and charges. Historical records keep theirs. */
export const STORE_CURRENCY = "USD" as const;
export const MONEY_LOCALE = "en-US";

export function formatMoney(minorUnits: number, currency: string = STORE_CURRENCY): string {
  return new Intl.NumberFormat(MONEY_LOCALE, { style: "currency", currency }).format(minorUnits / 100);
}
