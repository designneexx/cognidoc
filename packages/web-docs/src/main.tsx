import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { loadDocumentation } from './docs/doc';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import './styles.css';

/**
 * Документация грузится до первого рендера.
 *
 * Иначе компоненты успели бы отрисоваться с пустым состоянием «документация
 * не создана», а через мгновение — с настоящей: читатель увидел бы, как
 * интерфейс мигает пустотой.
 *
 * Файл идёт отдельным запросом, а не внутри бандла: он большой, и держать
 * его в общем куске значит заставлять платить за него всех и всегда.
 */
async function start(): Promise<void> {
  const container = document.getElementById('root');

  if (!container) throw new Error('Не найден корневой элемент #root');

  await loadDocumentation();

  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void start();
