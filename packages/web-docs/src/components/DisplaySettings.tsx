import { useEffect, useState } from 'react';

type Density = 'normal' | 'compact';
type FontSize = 'small' | 'medium' | 'large';

type DisplayPreferences = {
  density: Density;
  fontSize: FontSize;
  sidebarHidden: boolean;
};

const STORAGE_KEY = 'web-docs-display-settings';
const DEFAULT_PREFERENCES: DisplayPreferences = {
  density: 'normal',
  fontSize: 'medium',
  sidebarHidden: false,
};

function readPreferences(): DisplayPreferences {
  if (typeof window === 'undefined') return DEFAULT_PREFERENCES;

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFERENCES;

    const saved = JSON.parse(raw) as Partial<DisplayPreferences>;
    return {
      density: saved.density === 'compact' ? 'compact' : 'normal',
      fontSize:
        saved.fontSize === 'small' || saved.fontSize === 'large' ? saved.fontSize : 'medium',
      sidebarHidden: typeof saved.sidebarHidden === 'boolean' ? saved.sidebarHidden : false,
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

export function DisplaySettings() {
  const [preferences, setPreferences] = useState<DisplayPreferences>(readPreferences);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.density = preferences.density;
    root.dataset.fontSize = preferences.fontSize;
    root.dataset.sidebarHidden = String(preferences.sidebarHidden);

    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
    } catch {
      // Настройки продолжат работать до перезагрузки, даже если хранилище недоступно.
    }
  }, [preferences]);

  return (
    <details className="display-settings">
      <summary>Отображение</summary>
      <div className="display-settings__panel">
        <label className="display-settings__field">
          Плотность элементов
          <select
            value={preferences.density}
            onChange={(event) =>
              setPreferences((current) => ({
                ...current,
                density: event.target.value as Density,
              }))
            }
          >
            <option value="normal">Обычная</option>
            <option value="compact">Компактная</option>
          </select>
        </label>
        <label className="display-settings__field">
          Размер текста
          <select
            value={preferences.fontSize}
            onChange={(event) =>
              setPreferences((current) => ({
                ...current,
                fontSize: event.target.value as FontSize,
              }))
            }
          >
            <option value="small">Маленький</option>
            <option value="medium">Обычный</option>
            <option value="large">Большой</option>
          </select>
        </label>
        <label className="display-settings__toggle">
          <input
            type="checkbox"
            checked={preferences.sidebarHidden}
            onChange={(event) =>
              setPreferences((current) => ({ ...current, sidebarHidden: event.target.checked }))
            }
          />
          Скрыть боковую панель
        </label>
      </div>
    </details>
  );
}
