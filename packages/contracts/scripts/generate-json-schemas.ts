import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod';

import {
  apiErrorSchema,
  researchBacktestRegistrationSchema,
  researchBacktestSchema,
  researchConfirmationRegistrationStructuralSchema,
  researchConfirmationSummaryRegistrationSchema,
  researchDatasetCoverageSchema,
  researchDatasetQueryStructuralSchema,
  researchDatasetSelectionStructuralSchema,
  researchDatasetsSchema,
  researchSearchRegistrationStructuralSchema,
  researchSearchStructuralSchema,
  researchSearchSummaryRegistrationSchema,
} from '../src/api.js';
import { auditEventStructuralSchema } from '../src/audit.js';
import {
  researchConfirmationSpecStructuralSchema,
  researchConfirmationSummaryStructuralSchema,
} from '../src/research-confirmation.js';
import {
  backtestDecisionStructuralSchema,
  backtestPositionStructuralSchema,
  backtestResultStructuralSchema,
  backtestSpecStructuralSchema,
} from '../src/backtest.js';
import { operationalConditionEventStructuralSchema } from '../src/conditions.js';
import { contractOfferStructuralSchema } from '../src/contract-offer.js';
import { contractQuoteStructuralSchema } from '../src/contract-quote.js';
import { dataQualityIncidentStructuralSchema } from '../src/data-quality.js';
import { dataViewEventStructuralSchema } from '../src/data-view-event.js';
import {
  evidenceReportStructuralSchema,
  researchCandidateFreezeRegistrationSchema,
  researchCandidateFreezeStructuralSchema,
  researchConfirmationFamilyStructuralSchema,
  researchFamilyStatsStructuralSchema,
  strategyPreRegistrationStructuralSchema,
} from '../src/evaluation.js';
import {
  datasetManifestStructuralSchema,
  publishedManifestRecordStructuralSchema,
} from '../src/dataset.js';
import { healthReportStructuralSchema } from '../src/health.js';
import { liveDerivationCheckpointStructuralSchema } from '../src/live-checkpoint.js';
import { marketCandleStructuralSchema } from '../src/market-candle.js';
import { marketTickStructuralSchema } from '../src/market-tick.js';
import {
  researchCandidateListStructuralSchema,
  researchCandidateRowStructuralSchema,
  researchDatasetSetStructuralSchema,
  researchEngineDiagnosticStructuralSchema,
  researchEngineNoteStructuralSchema,
  researchEngineStatusStructuralSchema,
  researchSearchSpecStructuralSchema,
  researchSearchSummaryStructuralSchema,
  researchWeeklyReportStructuralSchema,
} from '../src/research.js';
import {
  researchBacktestJobResultStructuralSchema,
  researchBacktestJobStructuralSchema,
} from '../src/research-backtest-job.js';
import {
  researchViewJobResultStructuralSchema,
  researchViewJobStructuralSchema,
} from '../src/research-view.js';
import {
  shadowDecisionStructuralSchema,
  shadowEngineStatusStructuralSchema,
  shadowInputStructuralSchema,
  shadowPositionStructuralSchema,
  signalEventStructuralSchema,
} from '../src/shadow.js';
import { sourceCatalogSnapshotStructuralSchema } from '../src/source-catalog.js';
import { ingestionCursorSchema, sourceEventStructuralSchema } from '../src/source-events.js';
import { strategyDefinitionStructuralSchema } from '../src/strategy-definition.js';
import { tradingSessionStructuralSchema } from '../src/trading-session.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDirectory = resolve(packageRoot, 'generated/json-schema');
const checkOnly = process.argv.includes('--check');

// Los mensajes de la API no tienen JSON Schema propio, salvo los de las rutas del motor de
// investigación y el error, que valida `research/python` (PR 4d2 de ADR-0023 §14).
const schemas = [
  ['api-error.schema.json', apiErrorSchema],
  ['audit-event.schema.json', auditEventStructuralSchema],
  ['backtest-decision.schema.json', backtestDecisionStructuralSchema],
  ['backtest-position.schema.json', backtestPositionStructuralSchema],
  ['backtest-result.schema.json', backtestResultStructuralSchema],
  ['backtest-spec.schema.json', backtestSpecStructuralSchema],
  ['contract-offer.schema.json', contractOfferStructuralSchema],
  ['contract-quote.schema.json', contractQuoteStructuralSchema],
  ['data-quality-incident.schema.json', dataQualityIncidentStructuralSchema],
  ['data-view-event.schema.json', dataViewEventStructuralSchema],
  ['evidence-report.schema.json', evidenceReportStructuralSchema],
  ['dataset-manifest.schema.json', datasetManifestStructuralSchema],
  ['health-report.schema.json', healthReportStructuralSchema],
  ['ingestion-cursor.schema.json', ingestionCursorSchema],
  ['live-derivation-checkpoint.schema.json', liveDerivationCheckpointStructuralSchema],
  ['market-candle.schema.json', marketCandleStructuralSchema],
  ['market-tick.schema.json', marketTickStructuralSchema],
  ['operational-condition-event.schema.json', operationalConditionEventStructuralSchema],
  ['published-manifest-record.schema.json', publishedManifestRecordStructuralSchema],
  ['research-backtest-job-result.schema.json', researchBacktestJobResultStructuralSchema],
  ['research-backtest-job.schema.json', researchBacktestJobStructuralSchema],
  ['research-backtest-registration.schema.json', researchBacktestRegistrationSchema],
  ['research-backtest.schema.json', researchBacktestSchema],
  ['research-candidate-freeze-registration.schema.json', researchCandidateFreezeRegistrationSchema],
  ['research-candidate-freeze.schema.json', researchCandidateFreezeStructuralSchema],
  ['research-candidate-list.schema.json', researchCandidateListStructuralSchema],
  ['research-candidate-row.schema.json', researchCandidateRowStructuralSchema],
  ['research-confirmation-family.schema.json', researchConfirmationFamilyStructuralSchema],
  [
    'research-confirmation-registration.schema.json',
    researchConfirmationRegistrationStructuralSchema,
  ],
  ['research-confirmation-spec.schema.json', researchConfirmationSpecStructuralSchema],
  [
    'research-confirmation-summary-registration.schema.json',
    researchConfirmationSummaryRegistrationSchema,
  ],
  ['research-confirmation-summary.schema.json', researchConfirmationSummaryStructuralSchema],
  ['research-dataset-coverage.schema.json', researchDatasetCoverageSchema],
  ['research-dataset-query.schema.json', researchDatasetQueryStructuralSchema],
  ['research-dataset-selection.schema.json', researchDatasetSelectionStructuralSchema],
  ['research-dataset-set.schema.json', researchDatasetSetStructuralSchema],
  ['research-datasets.schema.json', researchDatasetsSchema],
  ['research-engine-diagnostic.schema.json', researchEngineDiagnosticStructuralSchema],
  ['research-engine-note.schema.json', researchEngineNoteStructuralSchema],
  ['research-engine-status.schema.json', researchEngineStatusStructuralSchema],
  ['research-family-stats.schema.json', researchFamilyStatsStructuralSchema],
  ['research-search-registration.schema.json', researchSearchRegistrationStructuralSchema],
  ['research-search-spec.schema.json', researchSearchSpecStructuralSchema],
  ['research-search-summary-registration.schema.json', researchSearchSummaryRegistrationSchema],
  ['research-search-summary.schema.json', researchSearchSummaryStructuralSchema],
  ['research-search.schema.json', researchSearchStructuralSchema],
  ['research-view-job-result.schema.json', researchViewJobResultStructuralSchema],
  ['research-view-job.schema.json', researchViewJobStructuralSchema],
  ['research-weekly-report.schema.json', researchWeeklyReportStructuralSchema],
  ['shadow-decision.schema.json', shadowDecisionStructuralSchema],
  ['shadow-engine-status.schema.json', shadowEngineStatusStructuralSchema],
  ['shadow-input.schema.json', shadowInputStructuralSchema],
  ['shadow-position.schema.json', shadowPositionStructuralSchema],
  ['signal-event.schema.json', signalEventStructuralSchema],
  ['source-catalog-snapshot.schema.json', sourceCatalogSnapshotStructuralSchema],
  ['source-event.schema.json', sourceEventStructuralSchema],
  ['strategy-definition.schema.json', strategyDefinitionStructuralSchema],
  ['strategy-pre-registration.schema.json', strategyPreRegistrationStructuralSchema],
  ['trading-session.schema.json', tradingSessionStructuralSchema],
] as const;

let mismatch = false;
if (!checkOnly) {
  await mkdir(outputDirectory, { recursive: true });
}
for (const [fileName, schema] of schemas) {
  const jsonSchema = z.toJSONSchema(schema, {
    cycles: 'throw',
    target: 'draft-2020-12',
    unrepresentable: 'throw',
  });
  const content = `${JSON.stringify(jsonSchema, null, 2)}\n`;
  const path = resolve(outputDirectory, fileName);

  if (checkOnly) {
    let current: string;
    try {
      current = await readFile(path, 'utf8');
    } catch {
      mismatch = true;
      console.error(`Falta esquema generado: ${fileName}`);
      continue;
    }
    if (current !== content) {
      mismatch = true;
      console.error(`Esquema desactualizado: ${fileName}`);
    }
  } else {
    await writeFile(path, content, 'utf8');
    console.log(`generated ${fileName}`);
  }
}

if (mismatch) {
  process.exitCode = 1;
}
