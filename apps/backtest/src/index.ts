export { BacktestError, type BacktestErrorCode } from './errors.js';
export {
  MANIFEST_MAX_BYTES,
  PART_MAX_LINE_BYTES,
  PART_MAX_LOGICAL_BYTES,
  PART_MAX_OBJECT_BYTES,
  readDatasetManifest,
  readDocument,
  readPart,
  readParts,
  type DatasetManifestRef,
  type DatasetPart,
  type ObjectReader,
  type ReadableRole,
  type RoleRecords,
} from './parts.js';
export {
  BACKTEST_SEQUENCES,
  checkSeries,
  seriesLayout,
  type SequenceData,
  type Series,
  type SeriesDataset,
  type SeriesLog,
  type SeriesSequence,
} from './series.js';
export {
  logStartInstant,
  VIEW_PART_MAX_OBJECT_BYTES,
  writeDatasetView,
  writeLogEndView,
  writeViewParts,
  type SavedLogView,
  type ViewPart,
  type ViewPartSink,
} from './view.js';
