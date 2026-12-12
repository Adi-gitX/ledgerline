/**
 * Apache ECharts, tree-shaken to what the overview draws: stacked bars for evidence per run and
 * animated flow lines for the tool hub. Loaded on demand so the first paint does not wait for it.
 */
import { BarChart, LinesChart } from "echarts/charts";
import { AriaComponent, GridComponent, TooltipComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";

echarts.use([BarChart, LinesChart, GridComponent, TooltipComponent, AriaComponent, CanvasRenderer]);

export { echarts };
export type { ECharts, EChartsCoreOption } from "echarts/core";
