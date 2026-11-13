-- Полная документация проекта по поколениям.
--
-- Фрагменты в таблице векторов годятся для поиска, но восстановить из них
-- документацию целиком нельзя: связи сущностей, сводки категорий и порядок
-- страниц при нарезке теряются. Поэтому документация хранится как есть,
-- рядом с векторами того же поколения, и публикуется той же транзакцией,
-- что и переключение активного поколения.
--
-- Тип `json`, а не `jsonb`: `jsonb` переупорядочивает ключи, а порядок
-- страниц в `pages` виден читателю — в оглавлении и в выдаче поиска.

CREATE TABLE IF NOT EXISTS cognidoc_documentation (
  project_id TEXT NOT NULL,
  -- Совпадает с `cognidoc_index_state.active_generation` активного поколения.
  generation TEXT NOT NULL,
  generated_at TIMESTAMPTZ,
  content JSON NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, generation)
);
