// Shared types for spark-charts.

/** Epoch time in **seconds** (UTC). The X axis is always time. */
export type Time = number;

/** A single point of a series. */
export interface DataPoint {
  time: Time;
  value: number;
}

export type AxisSide = 'left' | 'right';
export type LineStyle = 'solid' | 'dashed' | 'dotted';
export type Timezone = 'utc' | 'local';

/** Granularity chosen by the time-axis tick generator. */
export type TimeUnit =
  | 'millisecond'
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'
  | 'month'
  | 'year';

/** Recursively-optional version of T, but functions/arrays are kept intact. */
export type DeepPartial<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? U[]
    : T extends object
      ? { [P in keyof T]?: DeepPartial<T[P]> }
      : T;

// ---------------------------------------------------------------------------
// Resolved (fully-specified) option shapes used internally.
// ---------------------------------------------------------------------------

export interface Padding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface LayoutOptions {
  background: string;
  textColor: string;
  /** Slightly brighter colour for titles / emphasised text. */
  titleColor: string;
  fontFamily: string;
  fontSize: number;
  padding: Padding;
}

export interface GridOptions {
  visible: boolean;
  color: string;
  lineWidth: number;
}

export interface ValueAxisOptions {
  side: AxisSide;
  visible: boolean;
  /** Width of the axis gutter in CSS px. */
  width: number;
  /** Auto-fit the value range to the visible data on every redraw. */
  autoScale: boolean;
  /** Flip the axis so larger values are at the bottom. */
  invert: boolean;
  /** Fractional padding above/below the data when auto-scaling (0..1). */
  scaleMargins: { top: number; bottom: number };
  /** Include threshold-line values when auto-scaling. */
  includeThresholds: boolean;
  /** Fixed minimum; `null` = auto. */
  minValue: number | null;
  /** Fixed maximum; `null` = auto. */
  maxValue: number | null;
  /** Target number of value ticks (an upper bound on short charts). */
  ticks: number;
  /** Minimum vertical spacing between value ticks, in CSS px. */
  minTickSpacing: number;
  /**
   * Formats a value for the axis labels / pills. Axis tick labels also receive
   * the tick `step`, so a formatter can show enough decimals to keep adjacent
   * labels distinct.
   */
  format: (value: number, step?: number) => string;
}

export interface TimeAxisOptions {
  visible: boolean;
  height: number;
  timezone: Timezone;
  /** Minimum spacing between ticks in px (drives tick density). */
  minTickSpacing: number;
  /** Override the per-tick label. */
  format: ((time: Time, unit: TimeUnit, prev: Time | null) => string) | null;
  /** Override the crosshair date readout at the bottom. */
  crosshairFormat: ((time: Time) => string) | null;
}

export interface CrosshairOptions {
  visible: boolean;
  /** Snap the vertical line to the nearest data point of the densest series. */
  snap: boolean;
  /**
   * Keep each series' colored value pill pinned at its **last** value while
   * hovering, instead of sliding it to the crosshair — so the "final" readout
   * never disappears. The live value under the crosshair is shown by a neutral
   * pill that rides the crosshair (one per visible series) plus the legend.
   * When `false`, the colored pill follows the crosshair and a single neutral
   * pill tracks the cursor's Y on the axis (the older behaviour).
   */
  pinLastValue: boolean;
  /**
   * Where the live value under the crosshair is shown while hovering (only
   * applies when `pinLastValue` is true):
   * - `'marker'` — a colored pill floats next to each series' crosshair marker
   *   and rides the crosshair across the canvas (default);
   * - `'axis'` — a neutral pill is docked on the value axis at the snapped value;
   * - `'none'` — the value is shown only in the legend.
   */
  valueLabel: 'marker' | 'axis' | 'none';
  horizontalLine: boolean;
  verticalLine: boolean;
  color: string;
  lineWidth: number;
  lineDash: number[];
  labelBackground: string;
  labelColor: string;
  markerRadius: number;
}

export interface LegendOptions {
  visible: boolean;
  /** Show a "Clear" button that toggles every series off/on. */
  showClearButton: boolean;
  /**
   * Push the plot down below the title / legend chips instead of letting them
   * float over the data (skipped when they'd take over 40% of the height).
   */
  reserveSpace: boolean;
  /** Chip background; `null` derives it from the theme. */
  chipBackground: string | null;
  /** Chip border; `null` derives it from the theme. */
  chipBorder: string | null;
}

/**
 * How the mouse wheel / trackpad drives the chart:
 * - `'cooperative'` — a plain scroll scrolls the page (a hint explains how to
 *   zoom); Ctrl/⌘ + scroll or a trackpad pinch zooms; a sideways swipe pans.
 * - `'greedy'` — scrolling over the chart always zooms it.
 * - `'none'` — the chart ignores the wheel.
 */
export type WheelMode = 'cooperative' | 'greedy' | 'none';

export interface InteractionOptions {
  wheel: WheelMode;
  /** Drag (mouse / pen) to pan. */
  dragPan: boolean;
  /**
   * One-finger horizontal drag pans on touch screens; vertical swipes always
   * scroll the page.
   */
  touchPan: boolean;
  /** Horizontal distance (CSS px) a press must travel before it becomes a pan. */
  panThreshold: number;
  /** Double-click resets the view (same as `fitContent()`). */
  doubleClickReset: boolean;
  /** Show a "Reset" button while the view is zoomed / panned. */
  resetButton: boolean;
  /** Text of the cooperative-wheel hint; `null` picks Ctrl or ⌘ per platform. */
  wheelHint: string | null;
}

export interface ChartOptions {
  layout: LayoutOptions;
  grid: GridOptions;
  valueAxis: ValueAxisOptions;
  timeAxis: TimeAxisOptions;
  crosshair: CrosshairOptions;
  legend: LegendOptions;
  interaction: InteractionOptions;
  title: string;
  /** Zoom factor per mouse-wheel notch (1 = off, 1.1 = gentle). */
  zoomSpeed: number;
}

export type ChartOptionsInput = DeepPartial<ChartOptions>;

// ---------------------------------------------------------------------------
// Rendering context handed to each series' draw() method.
// ---------------------------------------------------------------------------

export interface PlotRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface RenderContext {
  ctx: CanvasRenderingContext2D;
  plot: PlotRect;
  timeMin: Time;
  timeMax: Time;
  valueMin: number;
  valueMax: number;
  timeToX(time: Time): number;
  valueToY(value: number): number;
  /** Approximate horizontal spacing between adjacent data points, in px. */
  pixelsPerPoint: number;
}

/** Visible time window, in epoch seconds. */
export interface TimeRange {
  from: Time;
  to: Time;
}

/** Minimal surface a series uses to talk back to its chart. */
export interface SeriesHost {
  invalidateMain(): void;
  invalidateOverlay(): void;
  onSeriesDataChanged(): void;
  /** Title / colour / visibility changed (keeps the legend in sync). */
  onSeriesOptionsChanged(): void;
}
