import { Component, lazy, Suspense, type ComponentType, type ReactNode } from "react";

export function createLazy<P extends object>(load: () => Promise<{ default: ComponentType<P> }>): {
  Component: ComponentType<P>;
  reset: () => void;
} {
  let Target = lazy(load);
  // Keep a stable wrapper so a retry also updates already-created children.
  return {
    Component: props => <Target {...props} />,
    reset: () => { Target = lazy(load); },
  };
}

interface Props {
  variant: "modal" | "panel" | "pane";
  label: string;
  backdropClass?: string;
  onClose?: () => void;
  onRetry?: () => void;
  children: ReactNode;
}

export class LazyPanelBoundary extends Component<Props, { error: string | null }> {
  state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  render() {
    const { variant, label, backdropClass, onClose, onRetry, children } = this.props;
    const { error } = this.state;
    const className = `lazy-${variant}-loading`;
    const content = error === null ? (
      <div className={className} role="status" aria-busy="true" aria-label={label}>
        {label}<div className="skeleton" />
      </div>
    ) : (
      <div className={className}>
        <div className="lazy-error-card" role="alert">
          <strong>加载失败</strong>
          <p>{error}</p>
          <button className="btn" data-action="retry-lazy" onClick={() => {
            onRetry?.();
            this.setState({ error: null });
          }}>重试</button>
          {onClose && <button className="btn" onClick={onClose}>关闭</button>}
        </div>
      </div>
    );
    const fallback = variant === "modal" ? (
      <div className={backdropClass} onClick={e => {
        if (e.target === e.currentTarget) onClose?.();
      }}>{content}</div>
    ) : content;
    return error === null ? <Suspense fallback={fallback}>{children}</Suspense> : fallback;
  }
}
