import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Recover gracefully when a fresh deployment invalidates older hashed JS/CSS chunks
const PRELOAD_RELOAD_KEY = 'hermes_vite_preload_reloaded_at';
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    const lastReload = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY) || '0');
    const now = Date.now();
    // Guard against reload loops (allow at most once per 15 seconds)
    if (now - lastReload > 15_000) {
      sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now));
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

// Safely handle cross-origin external script errors (e.g. third-party iframe scripts)
window.addEventListener('error', (event) => {
  if (event.message === 'Script error.' || event.message?.includes('Script error')) {
    event.preventDefault();
  }
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js')
      .then((reg) => console.log('Hermes Service Worker registered:', reg.scope))
      .catch((err) => console.error('Hermes Service Worker registration failed:', err));
  });
}
