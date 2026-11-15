import {
  useEffect,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import type { TaskStatus } from "../api.ts";

export function SectionTitle({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <h2 className="text-[10px] font-semibold uppercase tracking-wider text-[var(--color-muted)]">
      {children}
    </h2>
  );
}

const STATUS_META: Record<TaskStatus, { color: string; label: string; title: string }> = {
  running: { color: "var(--color-ok)", label: "running", title: "正在执行后台编排运行" },
  pending: { color: "var(--color-warn)", label: "pending", title: "待启动运行" },
  active: { color: "var(--color-accent)", label: "active", title: "就绪 / 可继续运行" },
  stopped: { color: "var(--color-danger)", label: "stopped", title: "已停止" },
  completed: { color: "var(--color-ok)", label: "completed", title: "全部目标已完成" },
  finished: { color: "#10b981", label: "finished ✓", title: "全部目标已通过 checker 校验" },
};

export function StatusBadge({ status }: { status: TaskStatus }): React.ReactElement {
  const meta = STATUS_META[status] ?? STATUS_META.active;
  return (
    <span
      title={meta.title}
      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[9px] uppercase"
      style={{ color: meta.color, border: `1px solid ${meta.color}40` }}
    >
      {status === "running" && (
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--color-ok)]" />
      )}
      {meta.label}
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
      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px]"
      style={{
        color: meta.color,
        border: `1px solid ${meta.color}50`,
        backgroundColor: "color-mix(in srgb, currentColor 10%, transparent)",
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
      ? "px-1.5 py-0.5 text-[10px]"
      : size === "md"
        ? "px-3 py-1.5 text-xs"
        : "px-2.5 py-1 text-xs";

  const variantClass =
    variant === "primary"
      ? "border border-[var(--color-accent)]/60 bg-[var(--color-accent)]/20 text-[var(--color-accent)] hover:bg-[var(--color-accent)]/30"
      : variant === "danger"
        ? "border border-[var(--color-danger)]/50 bg-[var(--color-danger)]/15 text-[var(--color-danger)] hover:bg-[var(--color-danger)]/25"
        : variant === "ghost"
          ? "border border-transparent text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
          : "border border-[var(--color-border)] bg-[var(--color-panel-2)] text-[var(--color-text)] hover:border-[var(--color-muted)]/60";

  return (
    <button
      type="button"
      className={`inline-flex cursor-pointer items-center justify-center gap-1 rounded font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${sizeClass} ${variantClass} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

const INPUT_BASE =
  "w-full rounded border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)] placeholder:text-[var(--color-muted)]/60 focus:border-[var(--color-accent)] focus:outline-none disabled:opacity-50";

export function TextInput({
  className = "",
  ...rest
}: InputHTMLAttributes<HTMLInputElement>): React.ReactElement {
  return <input className={`${INPUT_BASE} ${className}`} {...rest} />;
}

export function TextArea({
  className = "",
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement>): React.ReactElement {
  return <textarea className={`${INPUT_BASE} leading-relaxed ${className}`} {...rest} />;
}

export function Select({
  className = "",
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement>): React.ReactElement {
  return (
    <select className={`${INPUT_BASE} ${className}`} {...rest}>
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
    <label className="block space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-[var(--color-text)]">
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={`flex max-h-[88vh] w-full flex-col overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] shadow-2xl ${widthClass}`}
      >
        <div className="flex items-start justify-between gap-3 border-b border-[var(--color-border)] px-4 py-3">
          <div>
            <h3 className="text-sm font-semibold text-[var(--color-text)]">{title}</h3>
            {subtitle && <p className="mt-0.5 text-[11px] text-[var(--color-muted)]">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="cursor-pointer rounded px-1.5 py-0.5 text-sm text-[var(--color-muted)] hover:bg-[var(--color-panel-2)] hover:text-[var(--color-text)]"
          >
            ×
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">{children}</div>

        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-[var(--color-border)] bg-[var(--color-panel)] px-4 py-2.5">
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
