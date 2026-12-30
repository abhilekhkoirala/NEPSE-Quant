import { Component } from "react";
import { PageHeader } from "./PageHeader.jsx";

// Keeps a failure on one page from blanking the whole site. The menu stays, and
// opening another page starts fresh, because App keys the page by its tab.
class PageError extends Component {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch(error, info) { console.error("Page failed:", error, info.componentStack); }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert">
        <PageHeader title="This page didn't load." subtitle="The other pages still work. Reload to try this one again." />
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}

export { PageError };
