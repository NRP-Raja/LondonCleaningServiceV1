import { Component } from 'react';
import { AlertTriangle, Home, RefreshCw } from 'lucide-react';

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    if (import.meta.env.DEV) {
      console.error('Unhandled application error:', error, errorInfo);
    }
  }

  handleReload = () => {
    window.location.reload();
  };

  handleBackHome = () => {
    this.setState({ hasError: false, error: null });
    window.location.assign('/');
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="page-shell">
          <div className="container" style={{ maxWidth: '640px' }}>
            <div className="card">
              <div className="card-body stack-md" role="alert">
                <div className="cluster">
                  <AlertTriangle size={24} className="text-danger" aria-hidden="true" />
                  <h2>Something went wrong</h2>
                </div>
                <p className="text-sage">
                  An unexpected interface error occurred. Your session and bookings are
                  safe—please reload the page or return to the home page.
                </p>
                {this.state.error?.message && (
                  <div className="alert alert-error">
                    <span>{this.state.error.message}</span>
                  </div>
                )}
                <div className="cluster">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={this.handleReload}
                  >
                    <RefreshCw size={16} aria-hidden="true" />
                    Reload Page
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={this.handleBackHome}
                  >
                    <Home size={16} aria-hidden="true" />
                    Back to Home
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
