// Series types. A Series owns sorted data and knows how to draw itself given
// a RenderContext (scales + plot rect). Dense data is decimated to a min/max
// envelope per pixel column so a 20-year daily series stays cheap to draw
// without losing spikes.

import type {
  DataPoint,
  LineStyle,
  RenderContext,
  SeriesHost,
  Time,
} from './types';
import { lowerBound, nearestIndex, withAlpha } from './utils';

export function lineDashFor(style: LineStyle): number[] {
  if (style === 'dashed') return [6, 4];
  if (style === 'dotted') return [2, 3];
  return [];
}

/** Insert `item` keeping `arr` sorted by time; an equal time is replaced. */
function upsertSorted<T extends { time: Time }>(arr: T[], item: T): number {
  const n = arr.length;
  if (n === 0 || item.time > arr[n - 1].time) {
    arr.push(item);
    return n;
  }
  const i = lowerBound(arr, item.time);
  if (arr[i].time === item.time) arr[i] = item;
  else arr.splice(i, 0, item);
  return i;
}

/** Path for `color`, created on first use (one fill/stroke per colour). */
function pathFor(paths: Map<string, Path2D>, color: string): Path2D {
  let p = paths.get(color);
  if (!p) {
    p = new Path2D();
    paths.set(color, p);
  }
  return p;
}

export interface BaseSeriesOptions {
  id?: string;
  title?: string;
  color?: string;
  visible?: boolean;
  /** Draw a value pill on the axis for the last point. */
  lastValueVisible?: boolean;
  /** Prefix the value pill with the series title (e.g. `SPY  0.42%`). */
  lastValueTitleVisible?: boolean;
  /** Draw a dashed horizontal line across the plot at the last value. */
  priceLineVisible?: boolean;
  /** Show the marker dot under the crosshair. */
  crosshairMarkerVisible?: boolean;
  /** Per-series value formatter (falls back to the axis formatter). */
  valueFormat?: ((v: number) => string) | null;
}

export abstract class Series {
  readonly id: string;
  title: string;
  color: string;
  visible: boolean;
  lastValueVisible: boolean;
  lastValueTitleVisible: boolean;
  priceLineVisible: boolean;
  crosshairMarkerVisible: boolean;
  valueFormat: ((v: number) => string) | null;
  data: DataPoint[] = [];
  protected host: SeriesHost | null = null;

  constructor(id: string, opts: BaseSeriesOptions) {
    this.id = id;
    this.title = opts.title ?? id;
    this.color = opts.color ?? '#4c8dff';
    this.visible = opts.visible ?? true;
    this.lastValueVisible = opts.lastValueVisible ?? true;
    this.lastValueTitleVisible = opts.lastValueTitleVisible ?? false;
    this.priceLineVisible = opts.priceLineVisible ?? false;
    this.crosshairMarkerVisible = opts.crosshairMarkerVisible ?? true;
    this.valueFormat = opts.valueFormat ?? null;
  }

  /** @internal */
  attach(host: SeriesHost | null): void {
    this.host = host;
  }

  /** Update the shared (base) options in place and request a redraw. */
  applyOptions(opts: BaseSeriesOptions): void {
    if (opts.title !== undefined) this.title = opts.title;
    if (opts.color !== undefined) this.color = opts.color;
    if (opts.visible !== undefined) this.visible = opts.visible;
    if (opts.lastValueVisible !== undefined) this.lastValueVisible = opts.lastValueVisible;
    if (opts.lastValueTitleVisible !== undefined) this.lastValueTitleVisible = opts.lastValueTitleVisible;
    if (opts.priceLineVisible !== undefined) this.priceLineVisible = opts.priceLineVisible;
    if (opts.crosshairMarkerVisible !== undefined) {
      this.crosshairMarkerVisible = opts.crosshairMarkerVisible;
    }
    if (opts.valueFormat !== undefined) this.valueFormat = opts.valueFormat;
    this.host?.onSeriesOptionsChanged();
    this.host?.invalidateMain();
  }

  setData(data: DataPoint[]): this {
    this.data = data.slice().sort((a, b) => a.time - b.time);
    this.host?.onSeriesDataChanged();
    return this;
  }

  /**
   * Append a point, or replace the point with the same time. Out-of-order
   * points are inserted in place.
   */
  update(point: DataPoint): this {
    upsertSorted(this.data, point);
    this.host?.onSeriesDataChanged();
    return this;
  }

  setVisible(visible: boolean): this {
    if (this.visible !== visible) {
      this.visible = visible;
      this.host?.onSeriesOptionsChanged();
      this.host?.invalidateMain();
    }
    return this;
  }

  nearestIndex(time: Time): number {
    return nearestIndex(this.data, time);
  }

  /** [firstIndex, lastIndex] visible in [tMin, tMax], padded by one each side. */
  visibleRange(tMin: Time, tMax: Time): [number, number] {
    const d = this.data;
    if (d.length === 0) return [0, -1];
    const i0 = Math.max(0, lowerBound(d, tMin) - 1);
    const i1 = Math.min(d.length - 1, lowerBound(d, tMax));
    return [i0, i1];
  }

  /** Colour of the crosshair marker at a given index (sign-aware for bars). */
  markerColorAt(_index: number): string {
    return this.color;
  }

  /** Lowest / highest plotted value at an index — overridden by OHLC series so
   *  the value axis auto-scales to the wicks, not just the close. */
  lowAt(index: number): number {
    return this.data[index].value;
  }

  highAt(index: number): number {
    return this.data[index].value;
  }

  abstract draw(rc: RenderContext): void;

  /**
   * Build the visible polyline, decimating to a min/max envelope when there
   * are far more points than pixels.
   */
  protected buildPoints(rc: RenderContext): { x: number[]; y: number[] } {
    const x: number[] = [];
    const y: number[] = [];
    const [i0, i1] = this.visibleRange(rc.timeMin, rc.timeMax);
    const count = i1 - i0 + 1;
    if (count <= 0) return { x, y };
    const d = this.data;

    if (count <= rc.plot.width * 2) {
      for (let i = i0; i <= i1; i++) {
        x.push(rc.timeToX(d[i].time));
        y.push(rc.valueToY(d[i].value));
      }
      return { x, y };
    }

    // Dense path: one column at a time, emitting first, min, max, last so the
    // line preserves vertical spikes while staying ~4 points per pixel.
    let col = Math.floor(rc.timeToX(d[i0].time));
    let firstT = d[i0].time, firstV = d[i0].value;
    let lastT = firstT, lastV = firstV;
    let minT = firstT, minV = firstV, maxT = firstT, maxV = firstV;

    const flush = (): void => {
      x.push(rc.timeToX(firstT));
      y.push(rc.valueToY(firstV));
      if (minT <= maxT) {
        x.push(rc.timeToX(minT)); y.push(rc.valueToY(minV));
        x.push(rc.timeToX(maxT)); y.push(rc.valueToY(maxV));
      } else {
        x.push(rc.timeToX(maxT)); y.push(rc.valueToY(maxV));
        x.push(rc.timeToX(minT)); y.push(rc.valueToY(minV));
      }
      x.push(rc.timeToX(lastT));
      y.push(rc.valueToY(lastV));
    };

    for (let i = i0; i <= i1; i++) {
      const t = d[i].time;
      const v = d[i].value;
      const c = Math.floor(rc.timeToX(t));
      if (c !== col) {
        flush();
        col = c;
        firstT = t; firstV = v;
        minT = maxT = t; minV = maxV = v;
      } else {
        if (v < minV) { minV = v; minT = t; }
        if (v > maxV) { maxV = v; maxT = t; }
      }
      lastT = t; lastV = v;
    }
    flush();
    return { x, y };
  }
}

// ---------------------------------------------------------------------------

export interface AreaFill {
  topColor: string;
  bottomColor: string;
  /** Baseline the fill drops to: a value, or the plot edge. */
  baseline: number | 'bottom' | 'top';
}

export interface LineSeriesOptions extends BaseSeriesOptions {
  lineWidth?: number;
  lineStyle?: LineStyle;
  /** Draw the connecting line. Set false (with point markers) for a dot cloud. */
  lineVisible?: boolean;
  /** Draw a filled dot at each (decimated) point. */
  pointMarkersVisible?: boolean;
  /** Radius of the point-marker dots, in CSS px. */
  pointMarkersRadius?: number;
  /**
   * Fill under the line. `true` derives a translucent gradient from `color`;
   * pass an object to control it explicitly.
   */
  area?: Partial<AreaFill> | boolean;
}

export class LineSeries extends Series {
  lineWidth: number;
  lineStyle: LineStyle;
  lineVisible: boolean;
  pointMarkersVisible: boolean;
  pointMarkersRadius: number;
  area: AreaFill | null;

  constructor(id: string, opts: LineSeriesOptions = {}) {
    super(id, opts);
    this.lineWidth = opts.lineWidth ?? 1.5;
    this.lineStyle = opts.lineStyle ?? 'solid';
    this.lineVisible = opts.lineVisible ?? true;
    this.pointMarkersVisible = opts.pointMarkersVisible ?? false;
    this.pointMarkersRadius = opts.pointMarkersRadius ?? 2;
    this.area = LineSeries.resolveArea(opts.area, this.color);
  }

  override applyOptions(opts: LineSeriesOptions): void {
    if (opts.lineWidth !== undefined) this.lineWidth = opts.lineWidth;
    if (opts.lineStyle !== undefined) this.lineStyle = opts.lineStyle;
    if (opts.lineVisible !== undefined) this.lineVisible = opts.lineVisible;
    if (opts.pointMarkersVisible !== undefined) this.pointMarkersVisible = opts.pointMarkersVisible;
    if (opts.pointMarkersRadius !== undefined) this.pointMarkersRadius = opts.pointMarkersRadius;
    if (opts.area !== undefined) {
      this.area = LineSeries.resolveArea(opts.area, opts.color ?? this.color);
    }
    super.applyOptions(opts);
  }

  private static resolveArea(
    area: Partial<AreaFill> | boolean | undefined,
    color: string,
  ): AreaFill | null {
    if (!area) return null;
    const base: AreaFill = {
      topColor: withAlpha(color, 0.28),
      bottomColor: withAlpha(color, 0.02),
      baseline: 'bottom',
    };
    return area === true ? base : { ...base, ...area };
  }

  draw(rc: RenderContext): void {
    const { ctx, plot } = rc;
    const { x, y } = this.buildPoints(rc);
    if (x.length === 0) return;

    if (this.area) {
      const baseY =
        this.area.baseline === 'bottom'
          ? plot.bottom
          : this.area.baseline === 'top'
            ? plot.top
            : rc.valueToY(this.area.baseline);
      ctx.beginPath();
      ctx.moveTo(x[0], baseY);
      for (let i = 0; i < x.length; i++) ctx.lineTo(x[i], y[i]);
      ctx.lineTo(x[x.length - 1], baseY);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, plot.top, 0, plot.bottom);
      grad.addColorStop(0, this.area.topColor);
      grad.addColorStop(1, this.area.bottomColor);
      ctx.fillStyle = grad;
      ctx.fill();
    }

    if (this.lineVisible) {
      ctx.beginPath();
      ctx.moveTo(x[0], y[0]);
      for (let i = 1; i < x.length; i++) ctx.lineTo(x[i], y[i]);
      ctx.lineWidth = this.lineWidth;
      ctx.strokeStyle = this.color;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'butt';
      ctx.setLineDash(lineDashFor(this.lineStyle));
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (this.pointMarkersVisible) {
      const r = this.pointMarkersRadius;
      ctx.fillStyle = this.color;
      ctx.beginPath();
      for (let i = 0; i < x.length; i++) {
        ctx.moveTo(x[i] + r, y[i]);
        ctx.arc(x[i], y[i], r, 0, Math.PI * 2);
      }
      ctx.fill();
    }
  }
}

// ---------------------------------------------------------------------------

export interface HistogramSeriesOptions extends BaseSeriesOptions {
  /** Value the bars grow from (the "open" / zero line). */
  base?: number;
  positiveColor?: string;
  negativeColor?: string;
  /** Bar width as a fraction of the point spacing (0..1). */
  barWidth?: number;
}

export class HistogramSeries extends Series {
  base: number;
  positiveColor: string;
  negativeColor: string;
  barWidthFraction: number;

  constructor(id: string, opts: HistogramSeriesOptions = {}) {
    super(id, opts);
    this.base = opts.base ?? 0;
    this.positiveColor = opts.positiveColor ?? opts.color ?? '#26a37b';
    this.negativeColor = opts.negativeColor ?? '#e0524e';
    this.barWidthFraction = opts.barWidth ?? 0.6;
  }

  override markerColorAt(index: number): string {
    const p = this.data[index];
    return p && p.value >= this.base ? this.positiveColor : this.negativeColor;
  }

  draw(rc: RenderContext): void {
    const { ctx, plot } = rc;
    const [i0, i1] = this.visibleRange(rc.timeMin, rc.timeMax);
    if (i1 < i0) return;
    const d = this.data;
    const base = this.base;
    const baseY = rc.valueToY(base);
    const pos = new Path2D();
    const neg = new Path2D();
    const stick = (path: Path2D, x: number, w: number, v: number): void => {
      const y = rc.valueToY(v);
      path.rect(x, Math.min(y, baseY), w, Math.max(1, Math.abs(y - baseY)));
    };

    if (i1 - i0 + 1 > plot.width) {
      // Denser than the pixel grid: one 1px stick per column spanning the
      // column's extremes, so spikes survive and the cost is O(width) paths.
      let col = Math.floor(rc.timeToX(d[i0].time));
      let hi = -Infinity;
      let lo = Infinity;
      for (let i = i0; i <= i1 + 1; i++) {
        const c = i <= i1 ? Math.floor(rc.timeToX(d[i].time)) : NaN;
        if (c !== col) {
          if (hi >= base) stick(pos, col, 1, hi);
          if (lo < base) stick(neg, col, 1, lo);
          col = c;
          hi = -Infinity;
          lo = Infinity;
        }
        if (i <= i1) {
          const v = d[i].value;
          if (v > hi) hi = v;
          if (v < lo) lo = v;
        }
      }
    } else {
      const bw = Math.max(1, Math.min(rc.pixelsPerPoint * this.barWidthFraction, 48));
      const thin = bw <= 1.25;
      for (let i = i0; i <= i1; i++) {
        const p = d[i];
        const x = rc.timeToX(p.time);
        if (thin) stick(p.value >= base ? pos : neg, Math.round(x), 1, p.value);
        else stick(p.value >= base ? pos : neg, x - bw / 2, bw, p.value);
      }
    }
    ctx.fillStyle = this.positiveColor;
    ctx.fill(pos);
    ctx.fillStyle = this.negativeColor;
    ctx.fill(neg);
  }
}

// ---------------------------------------------------------------------------

/** One OHLC bar. `color` overrides the up/down colour for this bar only. */
export interface OhlcPoint {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  color?: string;
}

export type CandlestickStyle = 'candle' | 'bar';

export interface CandlestickSeriesOptions extends BaseSeriesOptions {
  /** `candle` = filled body + wick; `bar` = OHLC bar (high-low with open/close ticks). */
  style?: CandlestickStyle;
  upColor?: string;
  downColor?: string;
  wickUpColor?: string;
  wickDownColor?: string;
  borderVisible?: boolean;
  /** Body/bar width as a fraction of the point spacing (0..1). */
  barWidth?: number;
  /** OHLC-bar style: draw the open tick on the left. */
  openVisible?: boolean;
  /** Force 1px-wide marks regardless of spacing. */
  thinBars?: boolean;
}

export class CandlestickSeries extends Series {
  style: CandlestickStyle;
  upColor: string;
  downColor: string;
  wickUpColor: string;
  wickDownColor: string;
  borderVisible: boolean;
  barWidthFraction: number;
  openVisible: boolean;
  thinBars: boolean;
  /** Full OHLC data, kept in sync (and sorted) alongside the base `data`
   *  (whose `value` mirrors each bar's close for the crosshair / nearest-index). */
  bars: OhlcPoint[] = [];

  constructor(id: string, opts: CandlestickSeriesOptions = {}) {
    super(id, opts);
    this.style = opts.style ?? 'candle';
    this.upColor = opts.upColor ?? opts.color ?? '#26a37b';
    this.downColor = opts.downColor ?? '#e0524e';
    this.wickUpColor = opts.wickUpColor ?? this.upColor;
    this.wickDownColor = opts.wickDownColor ?? this.downColor;
    this.borderVisible = opts.borderVisible ?? false;
    this.barWidthFraction = opts.barWidth ?? 0.6;
    this.openVisible = opts.openVisible ?? true;
    this.thinBars = opts.thinBars ?? false;
  }

  override applyOptions(opts: CandlestickSeriesOptions): void {
    if (opts.style !== undefined) this.style = opts.style;
    if (opts.upColor !== undefined) this.upColor = opts.upColor;
    if (opts.downColor !== undefined) this.downColor = opts.downColor;
    if (opts.wickUpColor !== undefined) this.wickUpColor = opts.wickUpColor;
    if (opts.wickDownColor !== undefined) this.wickDownColor = opts.wickDownColor;
    if (opts.borderVisible !== undefined) this.borderVisible = opts.borderVisible;
    if (opts.barWidth !== undefined) this.barWidthFraction = opts.barWidth;
    if (opts.openVisible !== undefined) this.openVisible = opts.openVisible;
    if (opts.thinBars !== undefined) this.thinBars = opts.thinBars;
    super.applyOptions(opts);
  }

  /** Replace the OHLC data (analogue of `Series.setData` for bars). */
  setBars(bars: OhlcPoint[]): this {
    this.bars = bars.slice().sort((a, b) => a.time - b.time);
    this.data = this.bars.map((b) => ({ time: b.time, value: b.close }));
    this.host?.onSeriesDataChanged();
    return this;
  }

  /** Plain points become flat bars (open = high = low = close = value). */
  override setData(data: DataPoint[]): this {
    return this.setBars(data.map((p) => flatBar(p.time, p.value)));
  }

  /**
   * Streaming update that keeps `bars` and `data` in sync. An `OhlcPoint`
   * appends a bar or replaces the bar with the same time; a plain `DataPoint`
   * is treated as a tick: it updates the close (and extends high / low) of the
   * bar at that time, or starts a new flat bar.
   */
  override update(point: DataPoint | OhlcPoint): this {
    let bar: OhlcPoint;
    if ('close' in point) {
      bar = point;
    } else {
      const i = lowerBound(this.bars, point.time);
      const cur = i < this.bars.length && this.bars[i].time === point.time ? this.bars[i] : null;
      bar = cur
        ? { ...cur, close: point.value, high: Math.max(cur.high, point.value), low: Math.min(cur.low, point.value) }
        : flatBar(point.time, point.value);
    }
    const i = upsertSorted(this.bars, bar);
    const p = { time: bar.time, value: bar.close };
    if (this.data.length === this.bars.length) this.data[i] = p;
    else this.data.splice(i, 0, p);
    this.host?.onSeriesDataChanged();
    return this;
  }

  /** Append / replace one OHLC bar (alias of `update` for bars). */
  updateBar(bar: OhlcPoint): this {
    return this.update(bar);
  }

  override lowAt(index: number): number {
    return this.bars[index]?.low ?? this.data[index].value;
  }

  override highAt(index: number): number {
    return this.bars[index]?.high ?? this.data[index].value;
  }

  override markerColorAt(index: number): string {
    const b = this.bars[index];
    if (!b) return this.color;
    return b.color ?? (b.close >= b.open ? this.upColor : this.downColor);
  }

  draw(rc: RenderContext): void {
    const { ctx, plot } = rc;
    const [i0, i1] = this.visibleRange(rc.timeMin, rc.timeMax);
    if (i1 < i0 || i1 >= this.bars.length) return;
    const bars = this.bars;
    // Marks are grouped into one path per colour (wicks, then bodies, then
    // strokes): a handful of fill / stroke calls per frame, not several per bar.
    const wicks = new Map<string, Path2D>();
    const bodies = new Map<string, Path2D>();
    const strokes = new Map<string, Path2D>();

    if (i1 - i0 + 1 > plot.width) {
      // Denser than the pixel grid: one high-low stick per pixel column,
      // coloured by the column's net move (first open -> last close).
      let col = Math.floor(rc.timeToX(bars[i0].time));
      let hi = -Infinity;
      let lo = Infinity;
      let open = bars[i0].open;
      let close = open;
      for (let i = i0; i <= i1 + 1; i++) {
        const c = i <= i1 ? Math.floor(rc.timeToX(bars[i].time)) : NaN;
        if (c !== col) {
          const yH = rc.valueToY(hi);
          const yL = rc.valueToY(lo);
          const color = close >= open ? this.upColor : this.downColor;
          pathFor(bodies, color).rect(col, Math.min(yH, yL), 1, Math.max(1, Math.abs(yL - yH)));
          if (i > i1) break;
          col = c;
          hi = -Infinity;
          lo = Infinity;
          open = bars[i].open;
        }
        const b = bars[i];
        if (b.high > hi) hi = b.high;
        if (b.low < lo) lo = b.low;
        close = b.close;
      }
    } else {
      const bw = Math.max(1, Math.min(rc.pixelsPerPoint * this.barWidthFraction, 18));
      const half = Math.max(1, bw / 2);
      const thin = this.thinBars || bw <= 1.25;
      ctx.lineWidth = this.style === 'bar' && !thin ? 1.5 : 1;
      for (let i = i0; i <= i1; i++) {
        const b = bars[i];
        const xr = Math.round(rc.timeToX(b.time));
        const xc = xr + 0.5;
        const yH = rc.valueToY(b.high);
        const yL = rc.valueToY(b.low);
        const yO = rc.valueToY(b.open);
        const yC = rc.valueToY(b.close);
        const up = b.close >= b.open;
        const col = b.color ?? (up ? this.upColor : this.downColor);

        if (this.style === 'bar') {
          const path = pathFor(strokes, col);
          path.moveTo(xc, yH);
          path.lineTo(xc, yL);
          if (this.openVisible) {
            path.moveTo(xc - half, yO);
            path.lineTo(xc, yO);
          }
          path.moveTo(xc, yC);
          path.lineTo(xc + half, yC);
        } else {
          const wick = up ? this.wickUpColor : this.wickDownColor;
          pathFor(wicks, wick).rect(xr, Math.min(yH, yL), 1, Math.abs(yL - yH));
          const top = Math.min(yO, yC);
          const h = Math.max(1, Math.abs(yC - yO));
          if (thin) {
            pathFor(bodies, col).rect(xr, top, 1, h);
          } else {
            pathFor(bodies, col).rect(xc - half, top, bw, h);
            if (this.borderVisible) pathFor(strokes, col).rect(xc - half, top, bw, h);
          }
        }
      }
    }
    for (const group of [wicks, bodies]) {
      for (const [color, path] of group) {
        ctx.fillStyle = color;
        ctx.fill(path);
      }
    }
    for (const [color, path] of strokes) {
      ctx.strokeStyle = color;
      ctx.stroke(path);
    }
  }
}

function flatBar(time: Time, value: number): OhlcPoint {
  return { time, open: value, high: value, low: value, close: value };
}
