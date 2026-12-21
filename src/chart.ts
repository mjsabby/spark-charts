// The Chart: owns the canvases, scales, interaction and render loop.
//
// Two stacked canvases:
//   * main    – background, grid, axes, threshold lines, series. Redrawn only
//               when data / viewport / size changes.
//   * overlay – series value pills + crosshair. Redrawn on every pointer move,
//               which is why it never touches the (potentially huge) series.
//
// A tiny requestAnimationFrame scheduler coalesces invalidations so a burst of
// events results in at most one redraw per frame.

import type {
  AxisSide,
  ChartOptions,
  ChartOptionsInput,
  DataPoint,
  LineStyle,
  PlotRect,
  RenderContext,
  SeriesHost,
  Time,
  TimeRange,
} from './types';
import { resolveOptions, deepMerge } from './defaults';
import { generateTimeTicks, formatCrosshairTime } from './time';
import { valueTicks } from './scale';
import { CandlestickSeries, HistogramSeries, LineSeries, lineDashFor } from './series';
import type {
  CandlestickSeriesOptions,
  HistogramSeriesOptions,
  LineSeriesOptions,
  Series,
} from './series';
import { LEGEND_INSET_TOP, Legend } from './legend';
import { clamp, contrastText, roundRectPath, spreadLabels, uniqueId } from './utils';

export interface ThresholdLineOptions {
  id?: string;
  value: number;
  color?: string;
  lineWidth?: number;
  lineStyle?: LineStyle;
  /** Name pill text (e.g. "high p90"). */
  label?: string;
  /** Value pill text; defaults to the formatted value. */
  labelValue?: string | null;
  labelColor?: string;
  labelBackground?: string;
  /** Override colours for the value pill (defaults to the label colours). */
  valueColor?: string | null;
  valueBackground?: string | null;
  /** Show the value pill next to the label. */
  showValuePill?: boolean;
  side?: AxisSide | null;
}

interface ThresholdLine {
  id: string;
  value: number;
  color: string;
  lineWidth: number;
  lineStyle: LineStyle;
  label: string | null;
  labelValue: string | null;
  labelColor: string;
  labelBackground: string;
  valueColor: string;
  valueBackground: string;
  showValuePill: boolean;
  side: AxisSide | null;
}

interface PillSegment {
  text: string;
  bg: string;
  fg: string;
}

/** A pill docked on a value axis, wanting to sit at `y` (the value it marks). */
interface AxisPill {
  y: number;
  segments: PillSegment[];
  side: AxisSide;
}

/** A value pill floating beside a crosshair marker at (mx, my). */
interface FloatingPill {
  mx: number;
  my: number;
  text: string;
  bg: string;
  fg: string;
}

interface DragState {
  active: boolean;
  /** True once the press has travelled past `panThreshold` and is panning. */
  moved: boolean;
  pointerId: number;
  startX: number;
  startY: number;
  fromAtStart: Time;
  toAtStart: Time;
}

interface HoverState {
  active: boolean;
  x: number;
  y: number;
}

const PILL_H = 16;

export class Chart {
  options: ChartOptions;
  private readonly container: HTMLElement;
  private readonly mainCanvas: HTMLCanvasElement;
  private readonly overlayCanvas: HTMLCanvasElement;
  private readonly mainCtx: CanvasRenderingContext2D;
  private readonly overlayCtx: CanvasRenderingContext2D;
  private readonly legend: Legend | null;

  private readonly series: Series[] = [];
  private readonly thresholds: ThresholdLine[] = [];

  private cssWidth = 0;
  private cssHeight = 0;
  private dpr = 1;

  // Visible time window. `null` until there is data.
  private timeFrom: Time | null = null;
  private timeTo: Time | null = null;
  // True once the user pans/zooms/sets a range; until then the view auto-fits
  // to the data on every change (so add-then-setData "just works").
  private userRange = false;

  // Cached data extent / resolution.
  private dataMin = 0;
  private dataMax = 1;
  private medianDt = 86_400;
  private hasPoints = false;

  // Cached scales from the last main render (used by the overlay).
  private rc: RenderContext | null = null;

  private drag: DragState = {
    active: false, moved: false, pointerId: -1, startX: 0, startY: 0, fromAtStart: 0, toAtStart: 0,
  };
  private hover: HoverState = { active: false, x: 0, y: 0 };
  private cursor = '';

  private readonly resetButton: HTMLButtonElement;
  private readonly wheelHint: HTMLDivElement;
  private wheelHintTimer = 0;
  private readonly rangeListeners = new Set<(range: TimeRange) => void>();
  private lastEmittedRange: TimeRange | null = null;
  private dprQuery: MediaQueryList | null = null;
  // Height of the title + legend block; the plot starts below it.
  private legendHeight = 0;
  private legendObserver: ResizeObserver | null = null;
  // Value ticks from the last main render (labels are drawn on the overlay so
  // they can make way for the value pills).
  private vTicks: number[] = [];
  private ariaLabel = '';

  private mainDirty = true;
  private overlayDirty = true;
  private frameHandle = 0;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;

  private readonly host: SeriesHost = {
    invalidateMain: () => { this.invalidateMain(); },
    invalidateOverlay: () => { this.invalidateOverlay(); },
    onSeriesDataChanged: () => { this.onSeriesDataChanged(); },
    onSeriesOptionsChanged: () => { this.syncLegend(); },
  };

  constructor(container: HTMLElement, options?: ChartOptionsInput) {
    this.container = container;
    this.options = resolveOptions(options);

    const style = getComputedStyle(container);
    if (style.position === 'static') container.style.position = 'relative';
    container.style.overflow = 'hidden';
    container.style.background = this.options.layout.background;

    this.mainCanvas = this.createCanvas(1, 'none');
    this.overlayCanvas = this.createCanvas(2, 'none');
    this.mainCtx = must2d(this.mainCanvas);
    this.overlayCtx = must2d(this.overlayCanvas);

    this.legend = new Legend(
      this.options.layout,
      this.options.legend,
      this.options.title,
      this.options.crosshair.labelBackground,
      {
        onToggle: (id) => { this.toggleSeries(id); },
        onClear: () => { this.clearSeries(); },
      },
    );
    container.appendChild(this.legend.element);
    this.legendHeight = this.legend.element.offsetHeight;
    this.legendObserver = new ResizeObserver(() => { this.onLegendResize(); });
    this.legendObserver.observe(this.legend.element);

    this.resetButton = this.createResetButton();
    this.wheelHint = this.createWheelHint();
    this.applyControlStyles();

    this.attachEvents();
    this.measure();

    this.resizeObserver = new ResizeObserver(() => { this.measure(); });
    this.resizeObserver.observe(container);
  }

  // --- canvas / sizing -----------------------------------------------------

  private createCanvas(z: number, pointerEvents: string): HTMLCanvasElement {
    const c = document.createElement('canvas');
    Object.assign(c.style, {
      position: 'absolute',
      inset: '0',
      width: '100%',
      height: '100%',
      zIndex: String(z),
      pointerEvents,
    } as CSSStyleDeclaration);
    this.container.appendChild(c);
    return c;
  }

  private measure(): void {
    if (this.destroyed) return;
    // The canvases fill the container's padding box (`inset: 0`), so size the
    // backing store from clientWidth/Height. getBoundingClientRect() would
    // include borders and make the browser resample every frame (blurry).
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    this.watchDevicePixelRatio(dpr);
    if (w === this.cssWidth && h === this.cssHeight && dpr === this.dpr) return;
    this.dpr = dpr;
    this.cssWidth = w;
    this.cssHeight = h;
    for (const c of [this.mainCanvas, this.overlayCanvas]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    this.mainCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Resizing cleared both canvases. Repaint now — ResizeObserver callbacks
    // run between layout and paint — rather than on the next animation frame,
    // which would let one blank frame reach the screen (flicker).
    this.renderNow();
  }

  /** Full synchronous repaint (used from ResizeObserver callbacks). */
  private renderNow(): void {
    this.mainDirty = true;
    this.overlayDirty = true;
    if (this.frameHandle) {
      cancelAnimationFrame(this.frameHandle);
      this.frameHandle = 0;
    }
    this.frame();
  }

  /** The title / legend block changed height (chips added, wrapped, …). */
  private onLegendResize(): void {
    const h = this.legend?.element.offsetHeight ?? 0;
    if (h === this.legendHeight || this.destroyed) return;
    this.legendHeight = h;
    this.renderNow();
  }

  /** Re-measure when the device pixel ratio changes (browser zoom, moving the
   *  window to another monitor) even if the container's CSS size doesn't. */
  private watchDevicePixelRatio(dpr: number): void {
    if (this.dprQuery?.media === `(resolution: ${dpr}dppx)`) return;
    this.dprQuery?.removeEventListener('change', this.onDevicePixelRatioChange);
    this.dprQuery = typeof window.matchMedia === 'function'
      ? window.matchMedia(`(resolution: ${dpr}dppx)`)
      : null;
    this.dprQuery?.addEventListener('change', this.onDevicePixelRatioChange);
  }

  private onDevicePixelRatioChange = (): void => { this.measure(); };

  private plotRect(): PlotRect {
    const { layout, valueAxis, timeAxis } = this.options;
    const axisW = valueAxis.visible ? valueAxis.width : 0;
    const left = layout.padding.left + (valueAxis.side === 'left' ? axisW : 0);
    const right = this.cssWidth - layout.padding.right - (valueAxis.side === 'right' ? axisW : 0);
    const legendBottom = this.options.legend.reserveSpace && this.legendHeight > 0
      ? LEGEND_INSET_TOP + this.legendHeight + 6
      : 0;
    // On a short chart a tall legend would crush the plot; let it float then.
    const top = legendBottom > this.cssHeight * 0.4
      ? layout.padding.top
      : Math.max(layout.padding.top, legendBottom);
    const bottom = this.cssHeight - layout.padding.bottom - (timeAxis.visible ? timeAxis.height : 0);
    return { left, right, top, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  // --- public API: series --------------------------------------------------

  addLineSeries(options: LineSeriesOptions = {}): LineSeries {
    const s = new LineSeries(options.id ?? uniqueId('line'), options);
    return this.registerSeries(s) as LineSeries;
  }

  /** Convenience: a line with an area fill enabled by default. */
  addAreaSeries(options: LineSeriesOptions = {}): LineSeries {
    return this.addLineSeries({ ...options, area: options.area ?? true });
  }

  addHistogramSeries(options: HistogramSeriesOptions = {}): HistogramSeries {
    const s = new HistogramSeries(options.id ?? uniqueId('hist'), options);
    return this.registerSeries(s) as HistogramSeries;
  }

  addCandlestickSeries(options: CandlestickSeriesOptions = {}): CandlestickSeries {
    const s = new CandlestickSeries(options.id ?? uniqueId('candle'), options);
    return this.registerSeries(s) as CandlestickSeries;
  }

  /**
   * Merge new options over the current ones at runtime (deep merge; functions
   * and arrays replace). Used to re-theme in place — e.g. a dark-mode flip —
   * without recreating the chart, so series and the zoom window are preserved.
   */
  applyOptions(input: ChartOptionsInput): void {
    this.options = deepMerge(this.options, input);
    this.container.style.background = this.options.layout.background;
    this.legend?.applyOptions(
      this.options.layout,
      this.options.legend,
      this.options.title,
      this.options.crosshair.labelBackground,
    );
    this.applyControlStyles();
    this.updateResetButton();
    this.invalidateMain();
  }

  private registerSeries(s: Series): Series {
    if (this.series.some((x) => x.id === s.id)) {
      throw new Error(`spark-charts: a series with id "${s.id}" already exists`);
    }
    s.attach(this.host);
    this.series.push(s);
    this.legend?.addSeries(s.id, s.title, s.color, s.visible);
    this.onSeriesDataChanged();
    return s;
  }

  removeSeries(target: Series | string): void {
    const id = typeof target === 'string' ? target : target.id;
    const idx = this.series.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const [removed] = this.series.splice(idx, 1);
    removed.attach(null);
    this.legend?.removeSeries(id);
    // Re-fit (auto-fit mode) or re-clamp (user range) to the remaining data.
    this.onSeriesDataChanged();
  }

  getSeries(): readonly Series[] {
    return this.series;
  }

  private toggleSeries(id: string): void {
    const s = this.series.find((x) => x.id === id);
    s?.setVisible(!s.visible);
  }

  private clearSeries(): void {
    const anyVisible = this.series.some((s) => s.visible);
    for (const s of this.series) s.visible = !anyVisible;
    this.syncLegend();
    this.invalidateMain();
  }

  private syncLegend(): void {
    for (const s of this.series) this.legend?.updateSeries(s.id, s.title, s.color, s.visible);
  }

  // --- public API: thresholds ---------------------------------------------

  addThresholdLine(options: ThresholdLineOptions): string {
    const bg = options.labelBackground ?? options.color ?? '#3a4a66';
    const fg = options.labelColor ?? contrastText(bg);
    const line: ThresholdLine = {
      id: options.id ?? uniqueId('threshold'),
      value: options.value,
      color: options.color ?? '#9aa7bd',
      lineWidth: options.lineWidth ?? 1,
      lineStyle: options.lineStyle ?? 'dashed',
      label: options.label ?? null,
      labelValue: options.labelValue ?? null,
      labelColor: fg,
      labelBackground: bg,
      valueColor: options.valueColor ?? fg,
      valueBackground: options.valueBackground ?? bg,
      showValuePill: options.showValuePill ?? true,
      side: options.side ?? null,
    };
    this.thresholds.push(line);
    this.invalidateMain();
    return line.id;
  }

  removeThresholdLine(id: string): void {
    const idx = this.thresholds.findIndex((t) => t.id === id);
    if (idx >= 0) {
      this.thresholds.splice(idx, 1);
      this.invalidateMain();
    }
  }

  // --- public API: viewport ------------------------------------------------

  /** Show the whole data range and resume auto-fitting on data changes. */
  fitContent(): void {
    this.recomputeExtent();
    const full = this.fullRange();
    this.userRange = false;
    this.setWindow(full.from, full.to);
  }

  /**
   * Show [from, to] and stop auto-fitting. Called before any data exists (e.g.
   * restoring a saved view), the window is kept as-is and only clamped once
   * data arrives.
   */
  setVisibleRange(from: Time, to: Time): void {
    if (!(to > from) || !isFinite(from) || !isFinite(to)) return;
    this.userRange = true;
    const c = this.hasPoints ? this.clampWindow(from, to) : { from, to };
    this.setWindow(c.from, c.to);
  }

  getVisibleRange(): TimeRange | null {
    return this.timeFrom == null || this.timeTo == null
      ? null
      : { from: this.timeFrom, to: this.timeTo };
  }

  /** False once the user (or `setVisibleRange`) moved the view off auto-fit. */
  isAutoFit(): boolean {
    return !this.userRange;
  }

  /** Call `listener` whenever the visible window changes (pan, zoom, fit, data). */
  subscribeVisibleRangeChange(listener: (range: TimeRange) => void): void {
    this.rangeListeners.add(listener);
  }

  unsubscribeVisibleRangeChange(listener: (range: TimeRange) => void): void {
    this.rangeListeners.delete(listener);
  }

  private setWindow(from: Time, to: Time): void {
    this.timeFrom = from;
    this.timeTo = to;
    this.updateResetButton();
    this.invalidateMain();
    const prev = this.lastEmittedRange;
    if (prev && prev.from === from && prev.to === to) return;
    this.lastEmittedRange = { from, to };
    for (const listener of [...this.rangeListeners]) listener({ from, to });
  }

  /** Apply a pan / zoom result; a no-op leaves auto-fit untouched. */
  private applyUserWindow(c: TimeRange): void {
    if (c.from === this.timeFrom && c.to === this.timeTo) return;
    // Zooming all the way out is the same as a reset: resume auto-fit.
    const full = this.fullRange();
    const eps = (full.to - full.from) * 1e-9;
    this.userRange = c.from > full.from + eps || c.to < full.to - eps;
    this.setWindow(c.from, c.to);
  }

  /**
   * The auto-fit window: all data plus half a sample of padding per side, so
   * edge bars aren't half-clipped and a single point sits mid-plot.
   */
  private fullRange(): TimeRange {
    if (this.dataMax > this.dataMin) {
      const pad = this.medianDt / 2;
      return { from: this.dataMin - pad, to: this.dataMax + pad };
    }
    return { from: this.dataMin - this.medianDt * 5, to: this.dataMin + this.medianDt * 5 };
  }

  // --- data extent ---------------------------------------------------------

  private onSeriesDataChanged(): void {
    this.recomputeExtent();
    if (!this.userRange) {
      this.fitContent();
    } else if (this.hasPoints && this.timeFrom != null && this.timeTo != null) {
      // Keep the user's window, just nudge it back inside the new data bounds.
      const c = this.clampWindow(this.timeFrom, this.timeTo);
      this.setWindow(c.from, c.to);
    } else {
      this.invalidateMain();
    }
  }

  private recomputeExtent(): void {
    let mn = Infinity;
    let mx = -Infinity;
    let primary: Series | null = null;
    let best = -1;
    for (const s of this.series) {
      if (s.data.length === 0) continue;
      mn = Math.min(mn, s.data[0].time);
      mx = Math.max(mx, s.data[s.data.length - 1].time);
      if (s.data.length > best) {
        best = s.data.length;
        primary = s;
      }
    }
    this.hasPoints = isFinite(mn);
    if (!this.hasPoints) {
      this.dataMin = 0;
      this.dataMax = 1;
      this.medianDt = 86_400;
      return;
    }
    this.dataMin = mn;
    this.dataMax = mx;
    this.medianDt = primary ? estimateMedianDt(primary.data) : 86_400;
  }

  // --- scheduling ----------------------------------------------------------

  invalidateMain(): void {
    this.mainDirty = true;
    this.schedule();
  }

  invalidateOverlay(): void {
    this.overlayDirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.frameHandle || this.destroyed) return;
    this.frameHandle = requestAnimationFrame(() => {
      this.frameHandle = 0;
      this.frame();
    });
  }

  private frame(): void {
    if (this.destroyed) return;
    if (this.cssWidth === 0 || this.cssHeight === 0) return;
    if (this.mainDirty) {
      this.buildScales();
      this.renderMain();
      this.mainDirty = false;
      this.overlayDirty = true;
    }
    if (this.overlayDirty) {
      this.renderOverlay();
      this.overlayDirty = false;
    }
  }

  // --- scales --------------------------------------------------------------

  private buildScales(): void {
    const plot = this.plotRect();
    const from = this.timeFrom ?? this.dataMin;
    const to = this.timeTo ?? this.dataMin + this.medianDt * 10;
    const span = Math.max(1, to - from);
    const vd = this.computeValueDomain(from, to);
    const vSpan = vd.max - vd.min || 1;
    const invert = this.options.valueAxis.invert;

    const timeToX = (t: Time): number => plot.left + ((t - from) / span) * plot.width;
    const valueToY = (v: number): number => {
      const f = (v - vd.min) / vSpan;
      return invert ? plot.top + f * plot.height : plot.bottom - f * plot.height;
    };

    let densest = 1;
    for (const s of this.series) {
      if (!s.visible) continue;
      const [i0, i1] = s.visibleRange(from, to);
      densest = Math.max(densest, i1 - i0 + 1);
    }
    const pixelsPerPoint = plot.width / Math.max(1, densest - 1);

    this.rc = {
      ctx: this.mainCtx,
      plot,
      timeMin: from,
      timeMax: to,
      valueMin: vd.min,
      valueMax: vd.max,
      timeToX,
      valueToY,
      pixelsPerPoint,
    };
  }

  private xToTime(x: number): Time {
    const rc = this.rc!;
    const span = rc.timeMax - rc.timeMin;
    return rc.timeMin + ((x - rc.plot.left) / Math.max(1, rc.plot.width)) * span;
  }

  private yToValue(y: number): number {
    const rc = this.rc!;
    const f = (rc.plot.bottom - y) / Math.max(1, rc.plot.height);
    const v = rc.valueMin + f * (rc.valueMax - rc.valueMin);
    return this.options.valueAxis.invert
      ? rc.valueMin + (1 - f) * (rc.valueMax - rc.valueMin)
      : v;
  }

  private computeValueDomain(from: Time, to: Time): { min: number; max: number } {
    const o = this.options.valueAxis;
    // autoScale fits the visible window; otherwise the full data range.
    const qFrom = o.autoScale ? from : -Infinity;
    const qTo = o.autoScale ? to : Infinity;
    let mn = Infinity;
    let mx = -Infinity;
    for (const s of this.series) {
      if (!s.visible || s.data.length === 0) continue;
      const [i0, i1] = s.visibleRange(qFrom, qTo);
      for (let i = i0; i <= i1; i++) {
        const lo = s.lowAt(i);
        const hi = s.highAt(i);
        if (lo < mn) mn = lo;
        if (hi > mx) mx = hi;
      }
      if (s instanceof HistogramSeries) {
        if (s.base < mn) mn = s.base;
        if (s.base > mx) mx = s.base;
      }
    }
    if (o.includeThresholds) {
      for (const t of this.thresholds) {
        if (t.value < mn) mn = t.value;
        if (t.value > mx) mx = t.value;
      }
    }
    if (!isFinite(mn) || !isFinite(mx)) {
      mn = 0;
      mx = 1;
    }
    // Treat float-noise spans (e.g. 1 vs 1 + 2^-52) as flat.
    if (mx - mn <= Math.max(Math.abs(mn), Math.abs(mx)) * 1e-12) {
      mn -= 1;
      mx += 1;
    }
    const range = mx - mn;
    mn -= range * o.scaleMargins.bottom;
    mx += range * o.scaleMargins.top;
    if (o.minValue != null) mn = o.minValue;
    if (o.maxValue != null) mx = o.maxValue;
    return { min: mn, max: mx };
  }

  // --- main render ---------------------------------------------------------

  private renderMain(): void {
    const rc = this.rc;
    if (!rc) return;
    const ctx = this.mainCtx;
    const o = this.options;
    const plot = rc.plot;

    ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);
    ctx.fillStyle = o.layout.background;
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
    ctx.font = `${o.layout.fontSize}px ${o.layout.fontFamily}`;

    const span = rc.timeMax - rc.timeMin;
    const target = Math.max(2, Math.floor(plot.width / o.timeAxis.minTickSpacing));
    const timeTicks = generateTimeTicks(rc.timeMin, rc.timeMax, target, o.timeAxis.timezone);
    // Fewer value ticks on short plots so labels never crowd.
    const vTarget = Math.max(2, Math.min(
      o.valueAxis.ticks,
      Math.floor(plot.height / Math.max(1, o.valueAxis.minTickSpacing)),
    ));
    const vTicks = valueTicks(rc.valueMin, rc.valueMax, vTarget);
    this.vTicks = vTicks;

    // Grid.
    if (o.grid.visible) {
      ctx.strokeStyle = o.grid.color;
      ctx.lineWidth = o.grid.lineWidth;
      ctx.setLineDash([]);
      ctx.beginPath();
      for (const v of vTicks) {
        const y = Math.round(rc.valueToY(v)) + 0.5;
        if (y < plot.top - 1 || y > plot.bottom + 1) continue;
        ctx.moveTo(plot.left, y);
        ctx.lineTo(plot.right, y);
      }
      for (const t of timeTicks) {
        const x = Math.round(rc.timeToX(t.time)) + 0.5;
        if (x < plot.left - 1 || x > plot.right + 1) continue;
        ctx.moveTo(x, plot.top);
        ctx.lineTo(x, plot.bottom);
      }
      ctx.stroke();
    }

    // Threshold lines (behind the series).
    for (const t of this.thresholds) {
      const y = rc.valueToY(t.value);
      if (y < plot.top || y > plot.bottom) continue;
      ctx.strokeStyle = t.color;
      ctx.lineWidth = t.lineWidth;
      ctx.setLineDash(lineDashFor(t.lineStyle));
      ctx.beginPath();
      ctx.moveTo(plot.left, Math.round(y) + 0.5);
      ctx.lineTo(plot.right, Math.round(y) + 0.5);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Per-series last-value price line: a dashed horizontal line at each series'
    // most recent value, in the series colour (matches the axis pill).
    for (const s of this.series) {
      if (!s.visible || !s.priceLineVisible || s.data.length === 0) continue;
      const y = rc.valueToY(s.data[s.data.length - 1].value);
      if (y < plot.top || y > plot.bottom) continue;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(plot.left, Math.round(y) + 0.5);
      ctx.lineTo(plot.right, Math.round(y) + 0.5);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Series, clipped to the plot.
    ctx.save();
    ctx.beginPath();
    ctx.rect(plot.left, plot.top, plot.width, plot.height);
    ctx.clip();
    for (const s of this.series) {
      if (s.visible) s.draw(rc);
    }
    ctx.restore();

    // Value-axis labels and every value pill are drawn on the overlay, where
    // they're laid out together so pills never pile up or cover labels.
    this.drawTimeAxis(ctx, timeTicks, span);
    this.layoutControls(plot);
    this.updateAriaLabel();
  }

  /** Value tick labels, skipping any that a pill or leader line covers. */
  private drawValueAxis(
    ctx: CanvasRenderingContext2D,
    covers: readonly { y0: number; y1: number; x0: number; x1: number }[],
  ): void {
    const o = this.options;
    if (!o.valueAxis.visible) return;
    const rc = this.rc!;
    const plot = rc.plot;
    const ticks = this.vTicks;
    ctx.fillStyle = o.layout.textColor;
    ctx.textBaseline = 'middle';
    const onRight = o.valueAxis.side === 'right';
    ctx.textAlign = onRight ? 'left' : 'right';
    const x = onRight ? plot.right + 8 : plot.left - 8;
    const step = ticks.length > 1 ? ticks[1] - ticks[0] : undefined;
    const half = o.layout.fontSize / 2 + 1;
    for (const v of ticks) {
      const y = rc.valueToY(v);
      if (y < plot.top - 1 || y > plot.bottom + 1) continue;
      const text = o.valueAxis.format(v, step);
      const w = ctx.measureText(text).width;
      const lx0 = onRight ? x : x - w;
      const lx1 = onRight ? x + w : x;
      const covered = covers.some((c) =>
        c.y0 < y + half && c.y1 > y - half && c.x0 < lx1 && c.x1 > lx0);
      if (!covered) ctx.fillText(text, x, y);
    }
  }

  private drawTimeAxis(
    ctx: CanvasRenderingContext2D,
    ticks: ReturnType<typeof generateTimeTicks>,
    _span: number,
  ): void {
    const o = this.options;
    if (!o.timeAxis.visible) return;
    const rc = this.rc!;
    const plot = rc.plot;
    ctx.fillStyle = o.layout.textColor;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    const y = plot.bottom + 7;
    for (const t of ticks) {
      const x = rc.timeToX(t.time);
      if (x < plot.left - 30 || x > plot.right + 30) continue;
      const label = o.timeAxis.format
        ? o.timeAxis.format(t.time, t.unit, null)
        : t.label;
      ctx.fillText(label, x, y);
    }
  }

  // --- overlay render ------------------------------------------------------

  private renderOverlay(): void {
    const rc = this.rc;
    if (!rc) return;
    const ctx = this.overlayCtx;
    const o = this.options;
    const plot = rc.plot;
    ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);
    ctx.font = `${o.layout.fontSize}px ${o.layout.fontFamily}`;

    const hovering = this.hover.active;
    let snapTime: Time | null = null;
    let snapX = 0;
    if (hovering) {
      const tAt = this.xToTime(this.hover.x);
      const ref = this.primarySeries();
      if (o.crosshair.snap && ref && ref.data.length) {
        const idx = ref.nearestIndex(tAt);
        snapTime = ref.data[idx].time;
        snapX = rc.timeToX(snapTime);
      } else {
        snapTime = tAt;
        snapX = this.hover.x;
      }
    }

    // Crosshair lines.
    if (hovering && o.crosshair.visible) {
      ctx.save();
      ctx.strokeStyle = o.crosshair.color;
      ctx.lineWidth = o.crosshair.lineWidth;
      ctx.setLineDash(o.crosshair.lineDash);
      if (o.crosshair.verticalLine) {
        const vx = Math.round(snapX) + 0.5;
        ctx.beginPath();
        ctx.moveTo(vx, plot.top);
        ctx.lineTo(vx, plot.bottom);
        ctx.stroke();
      }
      if (o.crosshair.horizontalLine) {
        const hy = Math.round(clamp(this.hover.y, plot.top, plot.bottom)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(plot.left, hy);
        ctx.lineTo(plot.right, hy);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Per-series pills (+ markers when hovering).
    //
    // Legacy (pinLastValue = false): one colored pill per series that sits at
    // the last value when idle and slides to the crosshair point on hover.
    //
    // pinLastValue = true: the colored pill stays pinned at the last value (so
    // the "final" readout never disappears), and the live value under the
    // crosshair is shown per `crosshair.valueLabel` — floating beside each
    // marker ('marker'), docked on the value axis ('axis'), or legend-only
    // ('none').
    //
    // Pills are collected first and laid out together afterwards, so a crowd
    // of series spreads out instead of stacking into an unreadable pile.
    const pin = o.crosshair.pinLastValue;
    const valueLabel = o.crosshair.valueLabel;
    const axisPills: AxisPill[] = [];
    const floating: FloatingPill[] = [];
    const neutral = (text: string): PillSegment[] =>
      [{ text, bg: o.crosshair.labelBackground, fg: o.crosshair.labelColor }];
    const inBand = (y: number): boolean => y >= plot.top - PILL_H && y <= plot.bottom + PILL_H;

    for (const t of this.thresholds) {
      const y = rc.valueToY(t.value);
      if (!inBand(y)) continue;
      const segments: PillSegment[] = [];
      if (t.label) segments.push({ text: t.label, bg: t.labelBackground, fg: t.labelColor });
      if (t.showValuePill) {
        const txt = t.labelValue ?? o.valueAxis.format(t.value);
        segments.push({ text: txt, bg: t.valueBackground, fg: t.valueColor });
      }
      if (segments.length) axisPills.push({ y, segments, side: t.side ?? o.valueAxis.side });
    }

    // A series only reports a value under the crosshair inside its own data
    // range; past its ends (it started later / stopped earlier) it shows none,
    // instead of passing off its nearest point as the value at that time.
    const tol = this.medianDt / 2;
    for (const s of this.series) {
      if (!s.visible || s.data.length === 0) continue;
      const fmt = s.valueFormat ?? o.valueAxis.format;
      const lastP = s.data[s.data.length - 1];
      let snapIdx = s.data.length - 1;
      let inRange = true;
      if (hovering && snapTime != null) {
        snapIdx = s.nearestIndex(snapTime);
        inRange = snapTime >= s.data[0].time - tol && snapTime <= lastP.time + tol;
      }
      const snapP = s.data[snapIdx];

      // The legend mirrors the value under the crosshair (or the last value
      // when idle).
      this.legend?.setValue(s.id, inRange ? fmt(snapP.value) : '—');

      // Crosshair marker dot, and — in 'marker' mode — a value pill that floats
      // beside it and rides the crosshair across the canvas.
      if (hovering && inRange) {
        const mx = rc.timeToX(snapP.time);
        const my = rc.valueToY(snapP.value);
        const mc = s.markerColorAt(snapIdx);
        if (inBand(my)) {
          if (s.crosshairMarkerVisible) this.drawMarker(ctx, mx, my, mc);
          if (pin && valueLabel === 'marker') {
            floating.push({ mx, my, text: fmt(snapP.value), bg: mc, fg: contrastText(mc) });
          }
        }
      }

      // Colored value pill: pinned at the last value (pinLastValue) or following
      // the crosshair (legacy).
      const coloredP = pin || !inRange ? lastP : snapP;
      if (s.lastValueVisible || (!pin && hovering && inRange)) {
        const y = rc.valueToY(coloredP.value);
        if (inBand(y)) {
          const valTxt = fmt(coloredP.value);
          const text = s.lastValueTitleVisible ? `${s.title}  ${valTxt}` : valTxt;
          axisPills.push({ y, segments: [{ text, bg: s.color, fg: contrastText(s.color) }], side: o.valueAxis.side });
        }
      }

      // 'axis' mode: a neutral crosshair pill docked on the value axis at the
      // snapped value.
      if (pin && hovering && inRange && valueLabel === 'axis') {
        const y = rc.valueToY(snapP.value);
        if (inBand(y)) axisPills.push({ y, segments: neutral(fmt(snapP.value)), side: o.valueAxis.side });
      }
    }

    // Legacy: a single neutral pill at the cursor's Y.
    if (hovering && snapTime != null && !pin) {
      const y = clamp(this.hover.y, plot.top, plot.bottom);
      axisPills.push({ y, segments: neutral(o.valueAxis.format(this.yToValue(y))), side: o.valueAxis.side });
    }

    this.drawFloatingPills(ctx, floating);
    this.drawAxisPills(ctx, axisPills);

    if (hovering && snapTime != null) {
      // Date readout at the bottom.
      const label = o.timeAxis.crosshairFormat
        ? o.timeAxis.crosshairFormat(snapTime)
        : formatCrosshairTime(snapTime, o.timeAxis.timezone, this.medianDt);
      this.drawTimePill(ctx, snapX, label);
    }
  }

  private primarySeries(): Series | null {
    let best: Series | null = null;
    let n = -1;
    for (const s of this.series) {
      if (s.visible && s.data.length > n) {
        n = s.data.length;
        best = s;
      }
    }
    return best;
  }

  // --- overlay primitives --------------------------------------------------

  private drawMarker(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
    const r = this.options.crosshair.markerRadius;
    ctx.beginPath();
    ctx.arc(x, y, r + 1.5, 0, Math.PI * 2);
    ctx.fillStyle = this.options.layout.background;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }

  /**
   * Lay out and draw the value-axis pills, then the tick labels they leave
   * uncovered. Pills on each axis side are spread vertically so none overlap;
   * one pushed away from its value gets a thin leader line back to it.
   */
  private drawAxisPills(ctx: CanvasRenderingContext2D, pills: readonly AxisPill[]): void {
    const plot = this.rc!.plot;
    const padX = 6;
    const margin = 2;
    const covers: { y0: number; y1: number; x0: number; x1: number }[] = [];
    const draws: (() => void)[] = [];
    for (const side of ['left', 'right'] as const) {
      const group = pills.filter((p) => p.side === side);
      if (!group.length) continue;
      const ys = spreadLabels(
        group.map((p) => p.y),
        PILL_H,
        Math.max(1, plot.top - PILL_H / 2),
        Math.min(this.cssHeight - 1, plot.bottom + PILL_H / 2),
      );
      group.forEach((p, i) => {
        const widths = p.segments.map((s) => Math.ceil(ctx.measureText(s.text).width) + padX * 2);
        const total = widths.reduce((a, b) => a + b, 0);
        // Flush to the canvas edge on the axis side, so multi-segment pills
        // (name + value) are never clipped; they may extend over the plot.
        const x0 = side === 'right' ? this.cssWidth - margin - total : margin;
        const y = ys[i];
        const edge = side === 'right' ? plot.right : plot.left;
        const tip = side === 'right' ? Math.max(x0, edge) + 1 : Math.min(x0 + total, edge) - 1;
        const leader = Math.abs(y - p.y) > 1;
        if (side === this.options.valueAxis.side) {
          covers.push({ y0: y - PILL_H / 2, y1: y + PILL_H / 2, x0, x1: x0 + total });
          if (leader) {
            covers.push({
              y0: Math.min(y, p.y), y1: Math.max(y, p.y), x0: Math.min(edge, tip), x1: Math.max(edge, tip),
            });
          }
        }
        draws.push(() => {
          if (leader) this.drawLeader(ctx, edge, p.y, tip, y, p.segments[p.segments.length - 1].bg);
          this.drawPillAt(ctx, x0, y, p.segments, widths);
        });
      });
    }
    this.drawValueAxis(ctx, covers);
    for (const draw of draws) draw();
  }

  /**
   * The 'marker'-mode pills riding beside the crosshair markers: all on one
   * side of the markers (right unless that would overflow), spread vertically
   * so they don't overlap, with leader lines to markers they had to leave.
   * Skipped when far too crowded to read and the legend already lists them.
   */
  private drawFloatingPills(ctx: CanvasRenderingContext2D, pills: readonly FloatingPill[]): void {
    if (!pills.length) return;
    const plot = this.rc!.plot;
    if (pills.length > 1 && plot.height / pills.length < 12 && this.options.legend.visible) return;
    const padX = 6;
    const gap = this.options.crosshair.markerRadius + 6;
    const widths = pills.map((p) => Math.ceil(ctx.measureText(p.text).width) + padX * 2);
    const rightmost = Math.max(...pills.map((p, i) => p.mx + gap + widths[i]));
    const onRight = rightmost <= plot.right;
    const ys = spreadLabels(pills.map((p) => p.my), PILL_H, plot.top + 1, plot.bottom - 1);
    pills.forEach((p, i) => {
      const w = widths[i];
      const x = clamp(onRight ? p.mx + gap : p.mx - gap - w, plot.left + 1, Math.max(plot.left + 1, plot.right - w - 1));
      const y = ys[i];
      if (Math.abs(y - p.my) > 1) {
        this.drawLeader(ctx, p.mx, p.my, onRight ? x : x + w, y, p.bg);
      }
      this.drawPillAt(ctx, x, y, [{ text: p.text, bg: p.bg, fg: p.fg }], [w]);
    });
  }

  /** Adjacent pill segments starting at x, vertically centred on cy. */
  private drawPillAt(
    ctx: CanvasRenderingContext2D,
    x: number,
    cy: number,
    segments: readonly PillSegment[],
    widths: readonly number[],
  ): void {
    const y = clamp(Math.round(cy - PILL_H / 2), 1, this.cssHeight - PILL_H - 1);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < segments.length; i++) {
      const w = widths[i];
      roundRectPath(ctx, x, y, w, PILL_H, 3);
      ctx.fillStyle = segments[i].bg;
      ctx.fill();
      ctx.fillStyle = segments[i].fg;
      ctx.fillText(segments[i].text, x + w / 2, y + PILL_H / 2 + 0.5);
      x += w;
    }
  }

  private drawLeader(
    ctx: CanvasRenderingContext2D,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: string,
  ): void {
    ctx.save();
    ctx.globalAlpha = 0.7;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
    ctx.restore();
  }

  private drawTimePill(ctx: CanvasRenderingContext2D, cx: number, text: string): void {
    const o = this.options;
    const plot = this.rc!.plot;
    const padX = 7;
    const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
    const h = Math.min(o.timeAxis.height - 2, 18);
    let x = cx - w / 2;
    x = clamp(x, plot.left, plot.right - w);
    const y = plot.bottom + (o.timeAxis.height - h) / 2 + 1;
    roundRectPath(ctx, x, y, w, h, 3);
    ctx.fillStyle = o.crosshair.labelBackground;
    ctx.fill();
    ctx.fillStyle = o.crosshair.labelColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + w / 2, y + h / 2 + 0.5);
  }

  // --- interaction ---------------------------------------------------------
  //
  // Gestures are "cooperative" by default (like Google Maps / Mapbox): a plain
  // wheel scrolls the page and a hint explains how to zoom; Ctrl/⌘ + wheel or a
  // trackpad pinch (which browsers deliver as Ctrl + wheel) zooms; a sideways
  // swipe pans. A press must travel `panThreshold` px horizontally before it
  // pans, so clicks never nudge the view, and touch leaves vertical swipes to
  // the page.

  private attachEvents(): void {
    const el = this.overlayCanvas;
    el.style.pointerEvents = 'auto';
    // Keyboard + screen readers: the canvas is focusable, described by an
    // aria-label (title, series, visible dates) and driven by keys.
    el.tabIndex = 0;
    el.setAttribute('role', 'img');
    el.setAttribute('aria-roledescription', 'interactive chart');
    el.style.outlineOffset = '-2px';
    el.addEventListener('keydown', this.onKeyDown);
    el.addEventListener('pointerdown', this.onPointerDown);
    el.addEventListener('pointermove', this.onPointerMove);
    el.addEventListener('pointerup', this.onPointerUp);
    el.addEventListener('pointercancel', this.onPointerCancel);
    el.addEventListener('lostpointercapture', this.onLostPointerCapture);
    el.addEventListener('pointerleave', this.onPointerLeave);
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('dblclick', this.onDoubleClick);
    window.addEventListener('blur', this.onWindowBlur);
    document.addEventListener('mouseleave', this.clearHover);
  }

  private localPoint(e: PointerEvent | WheelEvent | MouseEvent): { x: number; y: number } {
    const rect = this.overlayCanvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  private insidePlot(x: number, y: number): boolean {
    const p = this.plotRect();
    return x >= p.left && x <= p.right && y >= p.top && y <= p.bottom;
  }

  private setCursor(cursor: string): void {
    if (this.cursor === cursor) return;
    this.cursor = cursor;
    this.overlayCanvas.style.cursor = cursor;
  }

  private setHover(x: number, y: number): void {
    this.hover = { active: this.insidePlot(x, y), x, y };
    this.invalidateOverlay();
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (this.drag.active) {
      // A second finger: not a one-finger pan any more (let the browser pinch).
      this.endDrag();
      return;
    }
    if (e.button !== 0) return;
    const { x, y } = this.localPoint(e);
    const touch = e.pointerType === 'touch';
    if (touch) this.setHover(x, y);
    const ia = this.options.interaction;
    if (this.timeFrom == null || this.timeTo == null || !(touch ? ia.touchPan : ia.dragPan)) return;
    this.drag = {
      active: true,
      moved: false,
      pointerId: e.pointerId,
      startX: x,
      startY: y,
      fromAtStart: this.timeFrom,
      toAtStart: this.timeTo,
    };
    // Touch pointers are captured implicitly.
    if (!touch) this.overlayCanvas.setPointerCapture(e.pointerId);
  };

  private onPointerMove = (e: PointerEvent): void => {
    const { x, y } = this.localPoint(e);
    const d = this.drag;
    if (d.active) {
      if (e.pointerId !== d.pointerId) return;
      if (e.pointerType !== 'touch' && (e.buttons & 1) === 0) {
        // The button was released without a pointerup reaching us (context
        // menu, OS gesture, alert…): stop, rather than pan on plain hover.
        this.endDrag();
      } else {
        if (!d.moved) {
          const adx = Math.abs(x - d.startX);
          const ady = Math.abs(y - d.startY);
          const threshold = this.options.interaction.panThreshold;
          if (adx >= threshold && adx >= ady) {
            // Start panning from here so the view doesn't jump by the threshold.
            d.moved = true;
            d.startX = x;
            d.fromAtStart = this.timeFrom ?? d.fromAtStart;
            d.toAtStart = this.timeTo ?? d.toAtStart;
            this.hover.active = false;
            this.setCursor('grabbing');
          } else if (e.pointerType === 'touch' && ady >= threshold && ady > adx) {
            // A mostly-vertical swipe is a page scroll: never pan on its wobble.
            this.endDrag();
            return;
          }
        }
        if (d.moved) this.panTo(x - d.startX);
        return;
      }
    }
    if (e.pointerType === 'touch') return;
    this.setCursor('crosshair');
    this.setHover(x, y);
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (!this.drag.active || e.pointerId !== this.drag.pointerId) return;
    this.endDrag();
    const { x, y } = this.localPoint(e);
    this.setHover(x, y);
  };

  private onPointerCancel = (e: PointerEvent): void => {
    if (this.drag.active && e.pointerId === this.drag.pointerId) this.endDrag();
    this.clearHover();
  };

  private onLostPointerCapture = (e: PointerEvent): void => {
    if (this.drag.active && e.pointerId === this.drag.pointerId) this.endDrag();
  };

  // Touch pointers "leave" as soon as the finger lifts; keep the crosshair a
  // tap placed until the next interaction.
  private onPointerLeave = (e: PointerEvent): void => {
    if (e.pointerType !== 'touch') this.clearHover();
  };

  private onWindowBlur = (): void => {
    this.endDrag();
    this.clearHover();
  };

  private endDrag(): void {
    const d = this.drag;
    if (!d.active) return;
    d.active = false;
    d.moved = false;
    if (this.overlayCanvas.hasPointerCapture(d.pointerId)) {
      this.overlayCanvas.releasePointerCapture(d.pointerId);
    }
    this.setCursor('crosshair');
    this.invalidateOverlay();
  }

  // Clears the crosshair. Bound to the canvas `pointerleave` AND to window
  // `blur` / document `mouseleave`, because those last two fire when the pointer
  // leaves via paths that never deliver a canvas `pointerleave` (tab/app switch,
  // the cursor leaving the viewport) — otherwise the crosshair + value pills
  // would freeze on screen.
  private clearHover = (): void => {
    if (this.drag.active || !this.hover.active) return;
    this.hover.active = false;
    this.invalidateOverlay();
  };

  private onWheel = (e: WheelEvent): void => {
    const mode = this.options.interaction.wheel;
    if (mode === 'none' || this.timeFrom == null || this.timeTo == null || !this.rc) return;
    // Normalise to pixels: Firefox reports mouse wheels in lines.
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(1, this.cssHeight) : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    const zoomKey = e.ctrlKey || e.metaKey;
    if (!zoomKey && Math.abs(dx) > Math.abs(dy)) {
      // Sideways swipe / Shift + wheel pans. Always consumed, so a swipe that
      // hits the data edge can't turn into browser back/forward navigation.
      e.preventDefault();
      const span = this.timeTo - this.timeFrom;
      const dt = (dx / Math.max(1, this.rc.plot.width)) * span;
      this.applyUserWindow(this.clampWindow(this.timeFrom + dt, this.timeTo + dt));
      return;
    }
    if (dy === 0 || !(this.options.zoomSpeed > 1)) return;
    if (mode === 'cooperative' && !zoomKey) {
      this.showWheelHint();
      return; // let the page scroll
    }
    e.preventDefault();
    const { x, y } = this.localPoint(e);
    this.zoomAt(x, dy);
    this.hover = { active: this.insidePlot(x, y), x, y };
  };

  /**
   * Zoom around screen x. A mouse notch zooms one `zoomSpeed` step; smaller
   * deltas (trackpads, pinch, momentum) zoom proportionally instead of a full
   * step per event.
   */
  private zoomAt(x: number, deltaPx: number): void {
    const speed = this.options.zoomSpeed;
    if (this.timeFrom == null || this.timeTo == null || !this.rc) return;
    const notch = 100 * Math.log(speed);
    const factor = Math.exp(clamp(deltaPx, -notch, notch) / 100);
    const plot = this.rc.plot;
    const anchor = this.xToTime(clamp(x, plot.left, plot.right));
    const from = anchor - (anchor - this.timeFrom) * factor;
    const to = anchor + (this.timeTo - anchor) * factor;
    this.applyUserWindow(this.clampWindow(from, to, anchor));
  }

  /**
   * ← / → pan by a tenth of the view (Shift: half), + / − zoom around the
   * centre, 0 / Home / Esc reset.
   */
  private onKeyDown = (e: KeyboardEvent): void => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (this.timeFrom == null || this.timeTo == null || !this.rc) return;
    const plot = this.rc.plot;
    const span = this.timeTo - this.timeFrom;
    const zoomable = this.options.zoomSpeed > 1;
    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const dt = span * (e.shiftKey ? 0.5 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1);
        this.applyUserWindow(this.clampWindow(this.timeFrom + dt, this.timeTo + dt));
        break;
      }
      case '+':
      case '=':
        if (zoomable) this.zoomAt((plot.left + plot.right) / 2, -100);
        break;
      case '-':
      case '_':
        if (zoomable) this.zoomAt((plot.left + plot.right) / 2, 100);
        break;
      case '0':
      case 'Home':
      case 'Escape':
        this.fitContent();
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  private updateAriaLabel(): void {
    const names = this.series.filter((s) => s.visible).map((s) => s.title);
    const day = (t: Time): string => (isFinite(t) ? new Date(t * 1000).toISOString().slice(0, 10) : '');
    let label = this.options.title || 'Chart';
    if (names.length) label += `: ${names.join(', ')}`;
    if (this.hasPoints && this.timeFrom != null && this.timeTo != null) {
      label += `, ${day(this.timeFrom)} to ${day(this.timeTo)}`;
    }
    label += '. Arrow keys pan, plus and minus zoom, 0 resets.';
    if (label === this.ariaLabel) return;
    this.ariaLabel = label;
    this.overlayCanvas.setAttribute('aria-label', label);
  }

  private onDoubleClick = (e: MouseEvent): void => {
    if (!this.options.interaction.doubleClickReset) return;
    e.preventDefault();
    this.fitContent();
  };

  private panTo(dxPixels: number): void {
    const plot = this.plotRect();
    const span = this.drag.toAtStart - this.drag.fromAtStart;
    const dt = (dxPixels / Math.max(1, plot.width)) * span;
    this.applyUserWindow(this.clampWindow(this.drag.fromAtStart - dt, this.drag.toAtStart - dt));
  }

  /**
   * Keep a window sane: its span within [a few samples, the full extent] and
   * its edges near the data. When the span has to change (zoom limits),
   * `anchor` keeps its screen position, so zooming at the limit never pans.
   * Overscroll past the data is at most 10% of the *view* and shrinks to zero
   * as the view approaches the full extent, so a fitted chart can't be pushed
   * sideways and a zoomed-in one can't be dragged into empty space.
   */
  private clampWindow(from: Time, to: Time, anchor?: Time): TimeRange {
    const full = this.fullRange();
    const fullSpan = full.to - full.from;
    const minSpan = Math.min(fullSpan, Math.max(this.medianDt * 3, fullSpan * 1e-4));
    let span = to - from;
    const clamped = clamp(span, minSpan, fullSpan);
    if (clamped !== span) {
      const a = anchor ?? (from + to) / 2;
      const r = span > 0 ? clamp((a - from) / span, 0, 1) : 0.5;
      from = a - r * clamped;
      span = clamped;
    }
    const over = Math.min(span * 0.1, (fullSpan - span) / 2);
    const lo = full.from - over;
    const hi = full.to + over;
    if (from < lo) from = lo;
    if (from + span > hi) from = hi - span;
    return { from, to: from + span };
  }

  // --- on-chart controls (reset button, wheel hint) -------------------------

  private createResetButton(): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = 'Reset';
    b.title = 'Reset zoom';
    b.setAttribute('aria-label', 'Reset zoom');
    Object.assign(b.style, {
      position: 'absolute',
      zIndex: '4',
      display: 'none',
      transform: 'translate(-50%, -50%)',
      padding: '2px 8px',
      border: 'none',
      borderRadius: '4px',
      fontSize: '11px',
      lineHeight: '14px',
      cursor: 'pointer',
    } as CSSStyleDeclaration);
    b.addEventListener('click', () => { this.fitContent(); });
    this.container.appendChild(b);
    return b;
  }

  private createWheelHint(): HTMLDivElement {
    const h = document.createElement('div');
    h.setAttribute('aria-hidden', 'true');
    Object.assign(h.style, {
      position: 'absolute',
      zIndex: '5',
      transform: 'translate(-50%, -50%)',
      padding: '6px 12px',
      borderRadius: '6px',
      background: 'rgba(0, 0, 0, 0.62)',
      color: '#ffffff',
      fontSize: '13px',
      whiteSpace: 'nowrap',
      pointerEvents: 'none',
      opacity: '0',
      transition: 'opacity .18s ease',
    } as CSSStyleDeclaration);
    this.container.appendChild(h);
    return h;
  }

  private applyControlStyles(): void {
    const o = this.options;
    this.overlayCanvas.style.touchAction = o.interaction.touchPan ? 'pan-y pinch-zoom' : 'auto';
    Object.assign(this.resetButton.style, {
      fontFamily: o.layout.fontFamily,
      background: o.crosshair.labelBackground,
      color: o.crosshair.labelColor,
    } as CSSStyleDeclaration);
    this.wheelHint.style.fontFamily = o.layout.fontFamily;
  }

  private updateResetButton(): void {
    const show = this.userRange && this.hasPoints && this.options.interaction.resetButton;
    this.resetButton.style.display = show ? 'block' : 'none';
  }

  /** Park the reset button in the empty corner where the two axes meet (or
   *  inside the plot's bottom corner when an axis is hidden), and centre the
   *  wheel hint over the plot. */
  private layoutControls(plot: PlotRect): void {
    const o = this.options;
    const cornerW = o.valueAxis.visible ? o.valueAxis.width : 0;
    const cornerH = o.timeAxis.visible ? o.timeAxis.height : 0;
    const onRight = o.valueAxis.side === 'right';
    let x: number;
    let y: number;
    if (cornerW >= 44 && cornerH >= 18) {
      x = onRight ? plot.right + cornerW / 2 : plot.left - cornerW / 2;
      y = plot.bottom + cornerH / 2;
    } else {
      x = onRight ? plot.right - 30 : plot.left + 30;
      y = plot.bottom - 14;
    }
    this.resetButton.style.left = `${x}px`;
    this.resetButton.style.top = `${y}px`;
    this.wheelHint.style.left = `${(plot.left + plot.right) / 2}px`;
    this.wheelHint.style.top = `${(plot.top + plot.bottom) / 2}px`;
  }

  private showWheelHint(): void {
    const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
    this.wheelHint.textContent =
      this.options.interaction.wheelHint ?? `Use ${isMac ? '⌘' : 'Ctrl'} + scroll to zoom`;
    this.wheelHint.style.opacity = '1';
    clearTimeout(this.wheelHintTimer);
    this.wheelHintTimer = window.setTimeout(() => { this.wheelHint.style.opacity = '0'; }, 1200);
  }

  // --- teardown ------------------------------------------------------------

  destroy(): void {
    this.destroyed = true;
    if (this.frameHandle) cancelAnimationFrame(this.frameHandle);
    clearTimeout(this.wheelHintTimer);
    this.resizeObserver?.disconnect();
    this.legendObserver?.disconnect();
    this.dprQuery?.removeEventListener('change', this.onDevicePixelRatioChange);
    const el = this.overlayCanvas;
    el.removeEventListener('keydown', this.onKeyDown);
    el.removeEventListener('pointerdown', this.onPointerDown);
    el.removeEventListener('pointermove', this.onPointerMove);
    el.removeEventListener('pointerup', this.onPointerUp);
    el.removeEventListener('pointercancel', this.onPointerCancel);
    el.removeEventListener('lostpointercapture', this.onLostPointerCapture);
    el.removeEventListener('pointerleave', this.onPointerLeave);
    el.removeEventListener('wheel', this.onWheel);
    el.removeEventListener('dblclick', this.onDoubleClick);
    window.removeEventListener('blur', this.onWindowBlur);
    document.removeEventListener('mouseleave', this.clearHover);
    for (const s of this.series) s.attach(null);
    this.rangeListeners.clear();
    this.legend?.destroy();
    this.resetButton.remove();
    this.wheelHint.remove();
    this.mainCanvas.remove();
    this.overlayCanvas.remove();
  }
}

// --- module helpers --------------------------------------------------------

function must2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('spark-charts: 2D canvas context unavailable');
  return ctx;
}

function estimateMedianDt(data: DataPoint[]): number {
  if (data.length < 2) return 86_400;
  const sampleStride = Math.max(1, Math.floor((data.length - 1) / 200));
  const diffs: number[] = [];
  for (let i = sampleStride; i < data.length; i += sampleStride) {
    diffs.push((data[i].time - data[i - sampleStride].time) / sampleStride);
  }
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(diffs.length / 2)] || 86_400;
}
