import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import './styles.css';

/** Вопрос можно задать сразу, даже когда документация ещё готовится. */
function start(): void {
  const container = document.getElementById('root');

  if (!container) throw new Error('Не найден корневой элемент #root');

  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

start();
