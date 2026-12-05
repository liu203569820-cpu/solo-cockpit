import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App.js';

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, color: '#e6edf3', background: '#0d1117', height: '100vh', fontFamily: 'sans-serif' }}>
          <h2 style={{ color: '#f85149', margin: '0 0 12px' }}>控制台界面渲染异常（已拦截，避免黑屏）</h2>
          <pre style={{ background: '#161b22', padding: 12, borderRadius: 8, overflow: 'auto', fontSize: 12 }}>
            {this.state.error.message}
            {'\n\n'}
            {this.state.error.stack}
          </pre>
          <button
            onClick={() => {
              localStorage.removeItem('solo_cockpit_dock_layout_v1');
              location.reload();
            }}
            style={{ marginTop: 12, padding: '8px 16px', background: '#1f6feb', color: '#fff', border: 0, borderRadius: 6, cursor: 'pointer' }}
          >
            重置布局并刷新
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
);
