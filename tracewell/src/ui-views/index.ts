// Public entry point of the ui-views module, imported elsewhere as '@tw/ui-views': the content of
// the workbench (data grid, import preview, issues register, export centre, daily and monthly report,
// emissions statements, mapping templates, recipes, map, chart, comparison, sites and sources,
// reconciliation, attribution, properties and the bottom panels), the dialogs, the concrete command
// list and the stable test hooks.
import type { ShellViews } from '@tw/ui-shell';
import { AttributionView } from './AttributionView';
import { ChartView } from './ChartView';
import { CompareView } from './CompareView';
import { DataGridView } from './DataGridView';
import { ExportCentreView } from './ExportCentreView';
import { HierarchyView } from './HierarchyView';
import { ImportPreviewView } from './ImportPreviewView';
import { IssuesPanel, IssuesView } from './IssuesView';
import { MapView } from './MapView';
import { JobsPanel, LogPanel } from './panels';
import { PropertiesPanel } from './PropertiesPanel';
import { ViewsHost } from './dialogs';
import { RecipesView } from './RecipesView';
import { ReconciliationView } from './ReconciliationView';
import { ReportView } from './ReportView';
import { StatementView } from './StatementView';
import { TemplatesView } from './TemplatesView';
import './views.css';

export { AttributionView } from './AttributionView';
export { ChartView } from './ChartView';
export { CompareView } from './CompareView';
export { DataGridView } from './DataGridView';
export { ImportPreviewView } from './ImportPreviewView';
export { IssuesPanel, IssuesView } from './IssuesView';
export { ExportCentreView } from './ExportCentreView';
export { HierarchyView } from './HierarchyView';
export { MapView } from './MapView';
export { RecipesView } from './RecipesView';
export { ReportView } from './ReportView';
export { StatementView } from './StatementView';
export { TemplatesView } from './TemplatesView';
export { PropertiesPanel } from './PropertiesPanel';
export { JobsPanel, LogPanel } from './panels';
export {
  ColumnsDialog,
  ConvertUnitsDialog,
  DialogHost,
  FilterDialog,
  OpenReportDialog,
  ProfileSetupDialog,
  ViewsHost,
} from './dialogs';
export { activeDataset, defaultCommands, lastRevertible } from './commands';
export { RowPageCache } from './row-cache';
export type { FilterCondition, FilterFormState, FilterResult } from './filter-form';
export { buildPredicate, predicateFromForm } from './filter-form';
export { TID } from './testids';
export { openDialog } from './store';

export const SHELL_VIEWS: ShellViews = {
  centre: {
    data: DataGridView,
    import: ImportPreviewView,
    issues: IssuesView,
    export: ExportCentreView,
    report: ReportView,
    statements: StatementView,
    templates: TemplatesView,
    recipes: RecipesView,
    map: MapView,
    chart: ChartView,
    compare: CompareView,
    hierarchy: HierarchyView,
    reconciliation: ReconciliationView,
    attribution: AttributionView,
  },
  properties: PropertiesPanel,
  issuesPanel: IssuesPanel,
  logPanel: LogPanel,
  jobsPanel: JobsPanel,
  host: ViewsHost,
};
