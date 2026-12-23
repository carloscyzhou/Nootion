import { Monitor, Moon, Sun } from "lucide-react";
import { t } from "@nootion/shared";
import { setTheme, useThemeChoice } from "../lib/theme";

const CHOICES = [
  { value: "light", label: () => t("account.themeLight"), Icon: Sun },
  { value: "dark", label: () => t("account.themeDark"), Icon: Moon },
  { value: "system", label: () => t("account.themeSystem"), Icon: Monitor },
] as const;

/** Light, dark, or as the system: at the foot of the sidebar. */
export function ThemeSwitch() {
  const current = useThemeChoice();
  return (
    <div role="group" aria-label={t("account.theme")} className="mx-1 mb-1 flex gap-0.5 rounded-md bg-neutral-200/50 p-0.5 dark:bg-neutral-800/60" data-theme-switch>
      {CHOICES.map(({ value, label, Icon }) => (
        <button
          key={value}
          onClick={() => setTheme(value)}
          title={label()}
          aria-label={label()}
          aria-pressed={current === value}
          data-theme-choice={value}
          className={`flex flex-1 justify-center rounded py-1 touch:py-2 ${
            current === value ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-700 dark:text-neutral-100" : "text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
          }`}
        >
          <Icon size={15} />
        </button>
      ))}
    </div>
  );
}
