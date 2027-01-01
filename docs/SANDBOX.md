# 沙箱限制与应对（Agent 指引）

Agent 由 Nootion Runner 拉起。这里说明各 CLI 的权限从哪来、只读问答是什么、以及推送被阻时怎么保存改动。

## 限制从哪来

- **Codex**：Runner 以 `codex exec --sandbox <mode>` 启动（`packages/agent-runner/src/clis.ts`）。
  - `workspace-write`（旧的 work/resume）：只能写工作目录，且 Codex 强制把 `.git`、`.agents`、`.codex`、`.aws` 等设为只读；沙箱默认断网。
  - `danger-full-access`（现在的 work/resume）：不套这层沙箱，可写 `.git`、可联网，push 可以正常做。
  - `read-only`（answer）：只读问答，见下一节。
  - 账号登录和 Key 登录走同一套启动参数。Key 登录本身不会另加沙箱。
- **其他 CLI**：不走 Codex 这层操作系统沙箱。
  - Claude Code：`--permission-mode acceptEdits`，并用允许/禁止工具名单。
  - Grok Build：`--always-approve`。
  - Antigravity：`--dangerously-skip-permissions`。
  - Gemini CLI / Qwen Code：`--approval-mode auto_edit` / `auto-edit`。
  - Copilot、OpenCode：按允许名单放行编辑和常用命令。
- **提权审批通道**（`require_escalated`）：走 Nootion 的审批服务。通道故障时命令会被拒：`Rejected("approval request failed")`。这和用户点「拒绝」不同，后者会有明确回执。

## 只读问答模式

`answer` 用在有人给 Agent 发消息、但这次不是去改仓库干活的时候。它可以读文件、用 Nootion 的只读工具并回答，不改本地文件，也不提交、不推送。项目对话和任务执行走 `work` / `resume`，不是这个模式。

## 快速判断

1. `touch .git/x` 失败 → `.git` 只读，说明还在旧的 Codex `workspace-write` 里（Runner 未更新）。
2. `curl -m 5 https://github.com` 返回 `000` → 当前会话断网。
3. 提权请求返回 `Rejected("approval request failed")` → 审批通道故障，重试无意义，走下面的保存流程。

## 推送被阻时的保存流程

1. 照常改代码、跑测试。
2. 用 `git diff` 导出补丁存到仓库根，例如 `pending-<说明>.patch`，并在回复里写明。
3. 不要把补丁文件提交进仓库。等通道恢复后执行：
   ```
   git am pending-*.patch
   git push origin develop
   ```
4. 把 `.git` 复制到可写目录只能解决 `.git` 只读；推送仍需要网络。

## 恢复完全权限

Runner 更新到包含 `danger-full-access` 的版本并重启后，Codex 的 work/resume 会话不再套 `workspace-write`。在「账号与额度」里重启对应 Runner 即可。
