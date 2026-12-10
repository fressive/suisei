import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
  label?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ""}]`, error, info);
  }

  override render(): ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    const message = this.state.error.message || String(this.state.error);
    const isChunkError =
      /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk|ChunkLoadError|text\/html/i.test(
        message,
      );

    return (
      <div className="flex min-h-[180px] items-center justify-center p-4">
        <div className="w-full max-w-md rounded-lg border border-[var(--color-danger)]/45 bg-[var(--color-panel)] p-4 text-xs text-[var(--color-text)] shadow-lg">
          <div className="font-semibold text-[var(--color-danger)]">
            {this.props.label ? `${this.props.label}渲染失败` : "页面渲染异常"}
          </div>
          <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--color-muted)]">
            {isChunkError
              ? "前端资源版本已更新或网络加载失败，请刷新页面同步最新脚本。"
              : "组件发生运行时异常，未崩溃整体界面。"}
          </p>
          <pre className="mt-2 max-h-28 overflow-auto rounded border border-[var(--color-border)] bg-[var(--color-bg)] p-2 font-mono text-[10px] text-[var(--color-danger)]">
            {message}
          </pre>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="cursor-pointer rounded border border-[var(--color-accent)]/60 bg-[var(--color-accent)]/18 px-2.5 py-1 text-[11px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-accent)]/28"
            >
              刷新页面
            </button>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="cursor-pointer rounded border border-[var(--color-border)] bg-[var(--color-panel-2)] px-2.5 py-1 text-[11px] text-[var(--color-text)] hover:border-[var(--color-muted)]"
            >
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }
}
