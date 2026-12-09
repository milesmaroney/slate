import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerServiceWorker } from './pwa/register';
import { showUpdateToast } from './pwa/UpdateToast';
import { router } from './router';
import './styles.css';
import { watchTheme } from './theme';

watchTheme();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);

// Production only: in dev, Vite serves unhashed modules that a cache-first worker would pin.
if (import.meta.env.PROD) registerServiceWorker(showUpdateToast);
