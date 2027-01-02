import { intlLocale } from "@nootion/shared";

/** First day of the week in the user's language (1 = Monday, as getDay() counts, 0 = Sunday). */
export function weekStart(): number {
  try {
    const locale = new Intl.Locale(intlLocale()) as Intl.Locale & { getWeekInfo?: () => { firstDay: number }; weekInfo?: { firstDay: number } };
    const first = (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay;
    return first ? first % 7 : 1;
  } catch {
    return 1;
  }
}
