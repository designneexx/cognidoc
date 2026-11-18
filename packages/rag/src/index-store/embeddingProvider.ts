import type { EmbeddingProvider } from '@cognidoc/contracts';
import { BaseEmbedding } from 'llamaindex';

/**
 * Адаптер пользовательского поставщика векторов к `BaseEmbedding`.
 *
 * Индекс и поиск работают не с нашим типом, а с классом llamaindex: он же
 * передаётся в `PGVectorStore` и в построение индекса. Наследование — самый
 * короткий путь подключить чужой провайдер, потому что всё, что нужно
 * библиотеке (`getTextEmbedding`, `getQueryEmbedding`, размер пачки),
 * остаётся на месте.
 *
 * Пачка отдаётся целой: `embed(texts)` у провайдера — пакетный вызов, и
 * разбивать его на отдельные запросы значило бы ходить в сеть на каждый
 * фрагмент, тогда как синхронизация корпуса — это тысячи фрагментов.
 */
class ProvidedEmbedding extends BaseEmbedding {
  constructor(private readonly provider: EmbeddingProvider) {
    super();
    this.embedBatchSize = 64;
  }

  async getTextEmbedding(text: string): Promise<number[]> {
    const [vector] = await this.provider.embed([text]);

    if (!vector) throw new Error('Поставщик эмбеддингов вернул пустой ответ');

    return vector;
  }

  override getTextEmbeddings = async (texts: string[]): Promise<number[][]> => {
    if (texts.length === 0) return [];

    const vectors = await this.provider.embed(texts);

    /**
     * Несовпадение длины — ошибка поставщика, а не повод подставить нули:
     * векторы разъезжаются с текстами, и поиск после этого врёт тихо.
     */
    if (vectors.length !== texts.length) {
      throw new Error(
        `Поставщик эмбеддингов вернул ${vectors.length} векторов на ${texts.length} текстов`,
      );
    }

    return vectors;
  };
}

/** Обёртка над готовым провайдером; `undefined` — провайдера нет, работает OpenAI. */
export function providedEmbedding(
  provider: EmbeddingProvider | undefined,
): BaseEmbedding | undefined {
  return provider ? new ProvidedEmbedding(provider) : undefined;
}
