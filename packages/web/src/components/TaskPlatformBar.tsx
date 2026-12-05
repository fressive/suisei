import { useEffect, useState } from "react";
import {
  api,
  type Asset,
  type Fact,
  type Task,
  type TaskPlatformInfo,
  type TaskPlatformStatus,
} from "../api.ts";
import { copyTextToClipboard } from "../clipboard.ts";
import { Button, ConfirmModal, ContainerStatusBadge, containerStatusStyle } from "./ui.tsx";
import {
  IconCheck,
  IconChevronDown,
  IconCopy,
  IconPlay,
  IconRefresh,
  IconStop,
} from "./icons.tsx";

interface TaskPlatformBarProps {
  task: Task;
  platform: TaskPlatformInfo;
  assets: Asset[];
  facts?: Fact[];
  embedded?: boolean;
  onRefreshTask: () => Promise<void>;
  onOpenProjectSettings: () => void;
  onLog: (level: "info" | "warn" | "error", message: string) => void;
  onError: (message: string | null) => void;
}

export function TaskPlatformBar({
  task,
  platform,
  assets,
  facts = [],
  embedded = false,
  onRefreshTask,
  onOpenProjectSettings,
  onLog,
  onError,
}: TaskPlatformBarProps): React.ReactElement | null {
  const [statusInfo, setStatusInfo] = useState<TaskPlatformStatus | null>(null);
  const [busyAction, setBusyAction] = useState<"status" | "start" | "close" | "hint" | null>(null);
  const [hintText, setHintText] = useState<string | null>(null);
  const [hintDismissed, setHintDismissed] = useState(false);
  const [hintConfirmOpen, setHintConfirmOpen] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);

  useEffect(() => {
    setStatusInfo(null);
    setHintText(null);
    setHintDismissed(false);
    setHintConfirmOpen(false);
    setBusyAction(null);
    setCopiedAddr(null);
    setMobileActionsOpen(false);
  }, [task.id]);

  const recordedHintFact = facts.find(
    (fact) => fact.path.startsWith("hint/") || fact.content.startsWith("平台提示 ("),
  );
  const displayedHint = !hintDismissed ? (hintText ?? recordedHintFact?.content ?? null) : null;

  const handleCopyAddress = async (addr: string): Promise<void> => {
    try {
      await copyTextToClipboard(addr);
      setCopiedAddr(addr);
      window.setTimeout(() => setCopiedAddr((cur) => (cur === addr ? null : cur)), 1400);
    } catch {
      // Clipboard may still be blocked by browser policy.
    }
  };

  if (!platform.externalId && !platform.configured) {
    return null;
  }

  const knownAddresses =
    statusInfo?.containerStatus === "stopped"
      ? []
      : statusInfo?.addresses?.length
        ? Array.from(new Set(statusInfo.addresses))
        : Array.from(
            new Set(
              assets
                .filter((asset) => {
                  const code = asset.meta["unique_code"];
                  const status = asset.meta["container_status"];
                  const belongsToTask =
                    asset.taskId === task.id ||
                    (asset.taskId == null &&
                      typeof code === "string" &&
                      code === platform.externalId);
                  return (
                    asset.state === "alive" &&
                    typeof status === "string" &&
                    status !== "stopped" &&
                    belongsToTask
                  );
                })
                .map((asset) => asset.name),
            ),
          );

  const resolvedContainerStatus =
    statusInfo?.containerStatus ?? (knownAddresses.length > 0 ? "available" : undefined);
  void containerStatusStyle(resolvedContainerStatus);

  const handleCheckStatus = async (): Promise<void> => {
    setBusyAction("status");
    onError(null);
    try {
      const next = await api.taskPlatformStatus(task.id);
      setStatusInfo(next);
      onLog(
        "info",
        next.note
          ? `平台状态 [${next.externalId}]: ${next.note}`
          : `平台状态 [${next.externalId}]: ${next.containerStatus ?? "unknown"}${
              next.addresses?.length ? ` (${next.addresses.join(", ")})` : ""
            }`,
      );
      if (
        (next.containerStatus === "available" && next.addresses?.length) ||
        next.containerStatus === "stopped"
      ) {
        await onRefreshTask();
      }
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleContainer = async (action: "start" | "close"): Promise<void> => {
    setBusyAction(action);
    onError(null);
    try {
      const result = await api.controlTaskContainer(task.id, action);
      setStatusInfo((prev) => ({
        externalId: platform.externalId ?? task.id,
        ...prev,
        containerStatus: result.containerStatus,
        addresses: action === "start" ? (result.addresses ?? []) : [],
      }));
      onLog(
        "info",
        action === "start"
          ? result.addresses?.length
            ? `已启动靶场容器: ${result.addresses.join(", ")}`
            : "已发送容器启动请求，若尚未返回地址可稍后点击“查询状态”"
          : result.note
            ? result.note
            : result.closed
              ? "靶场容器已关闭，槽位已释放"
              : "已发送关闭容器请求",
      );
      await onRefreshTask();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleFetchHint = async (): Promise<void> => {
    setBusyAction("hint");
    onError(null);
    try {
      const result = await api.fetchTaskPlatformHint(task.id);
      setHintDismissed(false);
      setHintText(result.hint ?? "该题目在平台上未提供提示内容。");
      setHintConfirmOpen(false);
      onLog("info", result.hint ? `已获取平台提示并写入 Fact 图谱` : "平台返回无可用提示");
      await onRefreshTask();
    } catch (cause) {
      setHintConfirmOpen(false);
      onError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const wrapperClass = embedded
    ? "flex flex-col gap-1.5 text-xs"
    : "suisei-card flex shrink-0 flex-col gap-1.5 rounded-xl border border-[var(--color-border)] px-2.5 py-1.5 text-xs sm:px-3.5 sm:py-2";

  return (
    <>
      <div className={wrapperClass}>
        <div className="flex flex-wrap items-center justify-between gap-1.5 sm:gap-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:gap-2">
            <span className="max-w-32 truncate rounded-md border border-[var(--color-accent)]/40 bg-[var(--color-accent)]/12 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--color-accent)] sm:max-w-none sm:px-2">
              {platform.label}
            </span>
            {platform.externalId && (!embedded || platform.externalId !== task.title) && (
              <span
                className={`font-mono text-[11px] text-[var(--color-muted)] ${
                  platform.externalId === task.title ? "hidden sm:inline" : ""
                }`}
              >
                <span className="hidden sm:inline">外部题目: </span>
                <strong className="text-[var(--color-text)]">{platform.externalId}</strong>
              </span>
            )}
            {platform.supportsContainer && (
              <ContainerStatusBadge status={resolvedContainerStatus} />
            )}
            {knownAddresses.map((addr) => (
              <button
                key={addr}
                type="button"
                title="点击复制入口地址"
                onClick={() => void handleCopyAddress(addr)}
                className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-[var(--color-ok)]/35 bg-[var(--color-ok)]/10 px-2 py-0.5 font-mono text-[10px] text-[var(--color-ok)] transition-colors hover:bg-[var(--color-ok)]/18"
              >
                <span className="truncate">{addr}</span>
                {copiedAddr === addr ? <IconCheck size={10} /> : <IconCopy size={10} />}
              </button>
            ))}
            {statusInfo && typeof statusInfo.flagCount === "number" && (
              <span className="rounded border border-[var(--color-border)] bg-[var(--color-bg)]/60 px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-muted)] tabular-nums">
                Flags: {statusInfo.correctFlagCount ?? 0}/{statusInfo.flagCount}
                {statusInfo.isCompleted ? " · 已完成" : ""}
              </span>
            )}
          </div>

          {platform.configured && platform.externalId && (
            <button
              type="button"
              onClick={() => setMobileActionsOpen((open) => !open)}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 py-1 font-mono text-[10px] transition-colors sm:hidden ${
                mobileActionsOpen
                  ? "border-[var(--color-accent)]/60 bg-[var(--color-accent)]/15 text-[var(--color-accent)]"
                  : "border-[var(--color-border)] bg-[var(--color-bg)]/70 text-[var(--color-text)]"
              }`}
              aria-expanded={mobileActionsOpen}
            >
              <span>{recordedHintFact ? "容器/提示" : "操控"}</span>
              <IconChevronDown
                size={10}
                className={`transition-transform ${mobileActionsOpen ? "rotate-180" : ""}`}
              />
            </button>
          )}

          <div
            className={`${
              mobileActionsOpen || !platform.configured ? "flex w-full sm:w-auto" : "hidden sm:flex"
            } shrink-0 flex-wrap items-center gap-1.5 pt-0.5 sm:pt-0`}
          >
            {!platform.configured ? (
              <>
                <span className="font-mono text-[10px] text-[var(--color-warn)]">
                  缺少平台 URL / Token
                </span>
                <Button size="xs" variant="secondary" onClick={onOpenProjectSettings}>
                  去项目设置
                </Button>
              </>
            ) : (
              platform.externalId && (
                <>
                  {platform.supportsContainer && (
                    <>
                      <Button
                        size="xs"
                        variant="secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleCheckStatus()}
                      >
                        <IconRefresh
                          size={11}
                          className={busyAction === "status" ? "animate-spin" : ""}
                        />
                        <span>{busyAction === "status" ? "查询中…" : "查询状态"}</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="primary"
                        disabled={busyAction !== null}
                        onClick={() => void handleContainer("start")}
                      >
                        <IconPlay size={10} />
                        <span>{busyAction === "start" ? "启动中…" : "启动容器"}</span>
                      </Button>
                      <Button
                        size="xs"
                        variant="danger"
                        disabled={busyAction !== null}
                        onClick={() => void handleContainer("close")}
                      >
                        <IconStop size={10} />
                        <span>{busyAction === "close" ? "关闭中…" : "关闭容器"}</span>
                      </Button>
                    </>
                  )}
                  {platform.supportsHint && (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busyAction !== null}
                      onClick={() => {
                        if (recordedHintFact) {
                          setHintDismissed((prev) => !prev);
                        } else {
                          setHintConfirmOpen(true);
                        }
                      }}
                    >
                      {recordedHintFact ? (displayedHint ? "已获取提示" : "查看提示") : "获取提示"}
                    </Button>
                  )}
                </>
              )
            )}
          </div>
        </div>

        {displayedHint && (
          <div className="flex items-start justify-between gap-2 rounded border border-[var(--color-warn)]/40 bg-[var(--color-warn)]/10 px-2.5 py-1.5 text-[11px] text-[var(--color-text)]">
            <div>
              <span className="mr-1.5 font-mono text-[10px] text-[var(--color-warn)]">
                {recordedHintFact?.discoveredBy === "auto-hint" ? "AUTO HINT:" : "HINT:"}
              </span>
              <span>{displayedHint}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setHintDismissed(true);
                setHintText(null);
              }}
              className="cursor-pointer font-mono text-[10px] text-[var(--color-muted)] hover:text-[var(--color-text)]"
            >
              收起
            </button>
          </div>
        )}
      </div>

      <ConfirmModal
        open={hintConfirmOpen}
        title="获取平台提示"
        message={`确定向 ${platform.label} 获取题目 "${platform.externalId ?? task.title}" 的提示吗？平台通常会按比例扣减本题得分，获取后的提示会自动写入当前任务的 Fact 图谱。`}
        confirmLabel="确认获取"
        danger={false}
        busy={busyAction === "hint"}
        onConfirm={() => void handleFetchHint()}
        onClose={() => setHintConfirmOpen(false)}
      />
    </>
  );
}
