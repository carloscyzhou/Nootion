import { ArrowRight, CheckCircle2, ExternalLink, KeyRound, ShieldCheck } from "lucide-react";

const CLASSIC_TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo,read:org&description=Nootion";

/**
 * Clean, step-by-step guide for creating a GitHub Classic PAT with the scopes Nootion needs
 * (private repos, collaborator repos, org repos, auto-clone, git push, and GitHub MCP).
 */
export function GithubTokenGuide({
  configured,
  onGoSettings,
}: {
  configured?: boolean;
  onGoSettings?: () => void;
}) {
  return (
    <div className="space-y-4 rounded-2xl border border-line bg-canvas p-5 text-sm text-ink" data-github-token-guide>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill text-dim">
            {configured ? <CheckCircle2 size={16} className="text-good" /> : <KeyRound size={16} />}
          </div>
          <div className="min-w-0">
            <h4 className="truncate text-sm font-semibold text-ink">
              {configured ? "已配置 Nootion GitHub 令牌" : "如何正确创建 GitHub 个人访问令牌（Classic PAT）"}
            </h4>
            <p className="mt-0.5 text-xs text-dim">
              {configured
                ? "GitHub 仓库读取、自动克隆、推送与 GitHub MCP 均共用这一份令牌。"
                : "一次配置，全平台仓库读取、自动克隆、推送与 GitHub MCP 自动复用。"}
            </p>
          </div>
        </div>
        <a
          href={CLASSIC_TOKEN_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-line bg-card px-3 text-xs font-medium whitespace-nowrap text-ink transition-colors hover:bg-fill focus-visible:ring-2 focus-visible:ring-accent"
        >
          打开 GitHub 生成页
          <ExternalLink size={13} className="shrink-0 text-dim" />
        </a>
      </div>

      <ol className="space-y-2.5 border-t border-line pt-3.5 text-xs leading-relaxed text-dim">
        <li className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-fill text-xs font-semibold tabular-nums text-ink">
            1
          </span>
          <span className="min-w-0 flex-1">
            选择 <strong className="font-medium text-ink">Tokens (classic)</strong>（不要选 Fine-grained PAT，否则无法访问他人邀请的协作者私有库），点击上方按钮已为你自动预填好权限。
          </span>
        </li>
        <li className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-fill text-xs font-semibold tabular-nums text-ink">
            2
          </span>
          <span className="min-w-0 flex-1">
            确认勾选 <code className="rounded bg-fill px-1.5 py-0.5 font-mono text-ink">repo</code> 与{" "}
            <code className="rounded bg-fill px-1.5 py-0.5 font-mono text-ink">read:org</code>，点击底部 Generate token 并复制{" "}
            <code className="rounded bg-fill px-1.5 py-0.5 font-mono text-ink">ghp_…</code> 令牌。
          </span>
        </li>
        <li className="flex items-start gap-2.5">
          <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-fill text-xs font-semibold tabular-nums text-ink">
            3
          </span>
          <span className="min-w-0 flex-1">
            若目标仓库属于开启了 SAML SSO 的组织，生成后在令牌右侧点击{" "}
            <strong className="font-medium text-ink">Configure SSO → Authorize</strong> 授权该组织。
          </span>
        </li>
      </ol>

      {onGoSettings && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3.5">
          <span className="inline-flex items-center gap-1.5 text-xs text-dim">
            <ShieldCheck size={14} className="shrink-0 text-dim" />
            令牌加密保存于 Nootion 账号设置，无需在 MCP 中重复填写
          </span>
          <button
            type="button"
            onClick={onGoSettings}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-accent-hover focus-visible:ring-2 focus-visible:ring-accent"
            data-go-github-settings
          >
            {configured ? "管理 GitHub 令牌" : "前往 Nootion GitHub 设置"}
            <ArrowRight size={13} className="shrink-0" />
          </button>
        </div>
      )}
    </div>
  );
}
