import type { AnomalyReport, AnomalySignal } from '@cognidoc/contracts';
import { readJson } from '../world/api';

export type AnomalyList = {
  projectId: string;
  generatedAt: string;
  collected: boolean;
  signals: AnomalySignal[];
  reports: AnomalyReport[];
};

export async function loadAnomalies(
  galaxyName: string | undefined,
  signal: AbortSignal,
  nodeId?: string,
) {
  const params = new URLSearchParams();
  if (galaxyName) params.set('galaxyName', galaxyName);
  if (nodeId) params.set('nodeId', nodeId);
  const data = await readJson<AnomalyList>('/api/anomalies' + (params.size ? '?' + params : ''), {
    signal,
  });
  if (!Array.isArray(data.signals) || !Array.isArray(data.reports))
    throw new Error('Не удалось прочитать список аномалий.');
  return {
    ...data,
    reports: data.reports.filter((report) => report.generatedAt === data.generatedAt),
  };
}

type Investigation = {
  id: string;
  generatedAt: string;
  galaxyName?: string;
  question: string;
  expectation: string;
};

export async function investigateAnomaly(request: Investigation, signal: AbortSignal) {
  const report = await readJson<AnomalyReport>('/api/anomalies/investigate', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...request,
      question: request.question.trim() || undefined,
      expectation: request.expectation.trim() || undefined,
    }),
  });
  if (report.id !== request.id || report.generatedAt !== request.generatedAt)
    throw new Error('Ответ относится к другому сигналу или публикации. Обновите список.');
  return report;
}
