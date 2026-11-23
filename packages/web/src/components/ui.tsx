import {
  useEffect,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import type { TaskStatus } from "../api.ts";
import { IconCheck, IconClose } from "./icons.tsx";

export function SectionTitle({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <h2 className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--color-muted)]">
      {children}
    </h2>
  );
}

const STATUS_META: Record<TaskStatus, { color: string; label: string; title: string }> = {
  running: { color: "var(--color-ok)", label: "running", title: "正在执行后台编排运行" },
  pending: { color: "var(--color-warn)", label: "pending", title: "待启动运行" },
  active: { color: "var(--color-accent)", label: "active", title: "就绪 / 可继续运行" },
  stopped: { color: "var(--color-danger)", label: "stopped", title: "已停止" },
  completed: { color: "#10b981", label: "finished", title: "全部目标已达成" },
  finished: { color: "#10b981", label: "finished", title: "全部目标已达成" },
};

export function StatusBadge({ status }: { status: TaskStatus }): React.ReactElement {
  const meta = STATUS_META[status] ?? STATUS_META.active;
  const done = status === "completed" || status === "finished";
  return (
    <span
      title={meta.title}
      className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[9px] font-medium uppercase tracking-wide tabular-nums"
      style={{
        color: meta.color,
        border: `1px solid color-mix(in srgb, ${meta.color} 35%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${meta.color} 11%, transparent)`,
      }}
    >
      {status === "running" && (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
      )}
      {done && <IconCheck size={9} />}
      <span>{meta.label}</span>
    </span>
  );
}

export function containerStatusStyle(status: string | undefined): { label: string; color: string } {
  switch (status) {
    case "available":
      return { label: "容器运行中", color: "var(--color-ok)" };
    case "pending":
      return { label: "容器拉起中", color: "var(--color-warn)" };
    case "stop_pending":
      return { label: "正在关闭", color: "var(--color-warn)" };
    case "stopped":
      return { label: "容器已停止", color: "var(--color-muted)" };
    default:
      return { label: "状态未查询", color: "var(--color-muted)" };
  }
}

export function ContainerStatusBadge({
  status,
}: {
  status: string | undefined;
}): React.ReactElement {
  const meta = containerStatusStyle(status);
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium"
      style={{
        color: meta.color,
        border: `1px solid color-mix(in srgb, ${meta.color} 38%, transparent)`,
        backgroundColor: `color-mix(in srgb, ${meta.color} 11%, transparent)`,
      }}
    >
      {status === "available" && <span className="h-1.5 w-1.5 rounded-full bg-[var(--color-ok)]" />}
      {meta.label}
    </span>
  );
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "xs" | "sm" | "md";
}

export function Button({
  variant = "secondary",
  size = "sm",
  className = "",
  children,
  ...rest
}: ButtonProps): React.ReactElement {
  const sizeClass =
    size === "xs"
      ? "h-6 px-2 text-[11px] rounded"
      : size === "md"
        ? "h-8 px-3.5 text-xs rounded-md"
        : "h-7 px-2.5 text-xs rounded-md";

  const variantClass =
    variant === "primary"
      ? "border border-[var(--color-accent)]/55 bg-[var(--color-accent)]/18 text-[var(--color-accent)] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] hover:border-[var(--color-accent)]/80 hover:bg-[var(--color-accent)]/28"
      : variant === "danger"
        ? "border border-[var(--color-danger)]/45 bg-[var(--color-danger)]/14 text-[var(--color-danger)] hover:border-[var(--color-danger)]/75 hover:bg-[var(--color-danger)]/24"
        : variant === "ghost"
          ? "border border-transparent text-[var(--color-muted)] hover:bg-[var(--color-panel-2)]/85 hover:text-[var(--color-text)]"
          : "border border-[var(--color-border)] bg-[var(--color-panel-2)]/90 text-[var(--color-text)] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] hover:border-[var(--color-muted)]/60 hover:bg-[var(--color-panel-2)]";

  return (
    <button
      type="button"
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 font-medium transition-all duration-150 focus-visible:ring-1 focus-visible:ring-[var(--color-accent)] focus-visible:outline-none active:translate-y-[0.5px] disabled:pointer-events-none disabled:opacity-40 ${sizeClass} ${variantClass} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

const INPUT_BASE =
  "rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]/85 px-2.5 py-1.5 text-xs text-[var(--color-text)] placeholder:text-[var(--color-muted)]/60 transition-colors hover:border-[var(--color-muted)]/45 focus:border-[var(--color-accent)] focus:ring-1 focus:ring-[var(--color-accent)]/25 focus:outline-none disabled:opacity-50";

function withWidth(className: string): string {
  return /\bw-\S+/.test(className) ? className : `w-full ${className}`;
}

export function TextInput({
  className = "",
  ...rest
}: InputHTMLAttributes<HTMLInputElement>): React.ReactElement {
  return <input className={`${INPUT_BASE} ${withWidth(className)}`} {...rest} />;
}

export function TextArea({
  className = "",
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement>): React.ReactElement {
  return <textarea className={`${INPUT_BASE} leading-relaxed ${withWidth(className)}`} {...rest} />;
}

export function Select({
  className = "",
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>): React.ReactElement {
  return (
    <select className={`${INPUT_BASE} cursor-pointer ${withWidth(className)}`} {...rest}>
      {children}
    </select>
  );
}

export function Field({
  label,
  hint,
  required,
  children,
}: {
  label: string;
  hint?: string;
  required?: boolean;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <label className="block space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[var(--color-text)]/95">
          {label}
          {required && <span className="ml-0.5 text-[var(--color-danger)]">*</span>}
        </span>
      </div>
      {children}
      {hint && <p className="text-[10px] leading-relaxed text-[var(--color-muted)]">{hint}</p>}
    </label>
  );
}

export function Modal({
  open,
  title,
  subtitle,
  widthClass = "max-w-lg",
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  widthClass?: string;
  onClose: () => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement | null {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-2 backdrop-blur-[2px] sm:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={`suisei-modal-enter flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-panel)] shadow-[0_24px_64px_rgba(0,0,0,0.6),inset_0_1px_0_rgba(255,255,255,0.06)] sm:max-h-[88vh] ${widthClass}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] bg-[var(--color-panel-2)]/40 px-3.5 py-2.5 sm:px-4 sm:py-3">
          <div>
            <h3 className="text-sm font-semibold tracking-tight text-[var(--color-text)]">
              {title}
            </h3>
            {subtitle && <p className="mt-0.5 text-[11px] text-[var(--color-muted)]">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--color-muted)] transition-colors hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
          >
            <IconClose size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 sm:px-4 sm:py-3.5">
          {children}
        </div>

        {footer && (
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--color-border)] bg-[var(--color-bg)]/45 px-3.5 py-2.5 sm:px-4">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function ConfirmModal({
  open,
  title,
  message,
  confirmLabel = "确认删除",
  danger = true,
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}): React.ReactElement | null {
  return (
    <Modal
      open={open}
      title={title}
      widthClass="max-w-sm"
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm} disabled={busy}>
            {busy ? "处理中…" : confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-xs leading-relaxed text-[var(--color-muted)]">{message}</p>
    </Modal>
  );
}
