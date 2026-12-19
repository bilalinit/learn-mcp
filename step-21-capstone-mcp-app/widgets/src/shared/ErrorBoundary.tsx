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

  static getDerivedStateFromError(_error: Error): ErrorBoundaryState {
    return {
      errorMessage: "Unexpected rendering error.",
    };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Rendering failures may contain sensitive tool data.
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
