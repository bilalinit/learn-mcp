import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  widgetName: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  errorMessage: string | null;
}

export class WidgetErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      errorMessage: error.message || "Unexpected rendering error.",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[${this.props.widgetName}] Render error:`, error, info.componentStack);
  }

  render() {
    if (this.state.errorMessage !== null) {
      return (
        <section className="sr-shell" aria-label={this.props.widgetName}>
          <div className="sr-banner sr-banner-error" role="alert">
            Unable to render {this.props.widgetName}: {this.state.errorMessage}
          </div>
          <div>
            <button
              type="button"
              className="sr-btn"
              onClick={() => this.setState({ errorMessage: null })}
            >
              Retry
            </button>
          </div>
        </section>
      );
    }
    return this.props.children;
  }
}
