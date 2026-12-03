import { Component, type ReactNode } from "react";
import i18n from "../i18n";

/**
 * Without a boundary, one exception during render unmounts the whole React tree and the
 * window goes blank. This contains the failure to the view, logs it, and retries once
 * automatically (most glitches are transient, e.g. mid-transition), then offers a button.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; name: string }, { error: Error | null; attempt: number }> {
  state = { error: null as Error | null, attempt: 0 };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error(`[${this.props.name}] render error:`, error, info.componentStack);
    if (this.state.attempt === 0) {
      setTimeout(() => this.setState({ error: null, attempt: 1 }), 50);
    }
  }

  render() {
    if (this.state.error && this.state.attempt > 0) {
      return (
        <div className="grid flex-1 place-items-center p-8 text-center">
          <div>
            <div className="text-[15px] font-semibold">{i18n.t("errors.viewCrashed")}</div>
            <div className="mt-1 max-w-md truncate text-[12px] text-white/45">{this.state.error.message}</div>
            <button
              onClick={() => this.setState({ error: null, attempt: 0 })}
              className="mt-4 rounded-xl bg-white px-4 py-1.5 text-[13px] font-semibold text-black"
            >
              {i18n.t("errors.retry")}
            </button>
          </div>
        </div>
      );
    }
    return this.state.error ? null : this.props.children;
  }
}
