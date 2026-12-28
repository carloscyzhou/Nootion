import { intlLocale } from "@nootion/shared";

export function formatSize(bytes: number): string {
  const [value, unit, digits] = bytes < 1024 ? [bytes, "byte", 0] : bytes < 1024 * 1024 ? [bytes / 1024, "kilobyte", 0] : [bytes / 1024 / 1024, "megabyte", 1];
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: digits }).format(value);
}
