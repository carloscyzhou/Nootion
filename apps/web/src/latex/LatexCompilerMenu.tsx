import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { Popover } from "radix-ui";
import { LATEX_COMPILERS, t, type LatexCompiler } from "@nootion/shared";

const COMPILER_DESC_KEY: Record<LatexCompiler, "latex.compilerDescPdflatex" | "latex.compilerDescXelatex" | "latex.compilerDescLualatex"> = {
  pdflatex: "latex.compilerDescPdflatex",
  xelatex: "latex.compilerDescXelatex",
  lualatex: "latex.compilerDescLualatex",
};

interface LatexCompilerMenuProps {
  value: LatexCompiler;
  disabled?: boolean;
  className?: string;
  onChange: (compiler: LatexCompiler) => void;
}

export function LatexCompilerMenu({ value, disabled = false, className = "", onChange }: LatexCompilerMenuProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover.Root open={open} onOpenChange={(next) => !disabled && setOpen(next)}>
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={t("latex.compiler")}
          title={t("latex.compiler")}
          data-latex-compiler
          className={`inline-flex h-8 shrink-0 items-center justify-between gap-1.5 rounded-lg border border-line bg-fill px-2.5 text-xs font-medium whitespace-nowrap text-ink transition-colors hover:bg-fill-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
        >
          <span className="truncate">{value}</span>
          <ChevronDown className={`size-3.5 shrink-0 text-dim transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={6}
          className="z-50 w-56 rounded-lg border border-line bg-card p-1 shadow-md outline-none"
          data-latex-compiler-menu
        >
          <div className="px-2 py-1 text-xs font-medium text-dim">{t("latex.compiler")}</div>
          <div role="listbox" aria-label={t("latex.compiler")} className="space-y-0.5">
            {LATEX_COMPILERS.map((compiler) => {
              const selected = compiler === value;
              return (
                <button
                  key={compiler}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-latex-compiler-option={compiler}
                  onClick={() => {
                    setOpen(false);
                    if (compiler !== value) onChange(compiler);
                  }}
                  className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                    selected ? "bg-fill text-ink" : "text-ink hover:bg-fill"
                  }`}
                >
                  <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                    {selected && <Check className="size-3.5 text-accent" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-ink">{compiler}</span>
                    <span className="block truncate text-xs text-dim" title={t(COMPILER_DESC_KEY[compiler])}>
                      {t(COMPILER_DESC_KEY[compiler])}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
