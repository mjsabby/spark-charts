// Interactive legend rendered as DOM chips that float over the top-left of the
// chart (like the reference "Relative Performance" chart). Clicking a chip
// toggles the series; the optional "Clear" button toggles everything.
//
// The header container is pointer-events:none so the crosshair still tracks
// when the cursor passes over the title; only the chips capture clicks.

import type { LayoutOptions, LegendOptions } from './types';
import { mixColors } from './utils';

/** Distance of the title / legend block from the chart's top edge (px). */
export const LEGEND_INSET_TOP = 8;

interface LegendCallbacks {
  onToggle(id: string): void;
  onClear(): void;
}

interface LegendItem {
  chip: HTMLButtonElement;
  dot: HTMLSpanElement;
  label: HTMLSpanElement;
  valueEl: HTMLSpanElement;
  /** Last text written to `valueEl` (skips redundant DOM writes per frame). */
  value: string;
}

export class Legend {
  readonly element: HTMLDivElement;
  private readonly title: HTMLDivElement;
  private readonly chipRow: HTMLDivElement;
  private readonly items = new Map<string, LegendItem>();
  private layout: LayoutOptions;
  private readonly callbacks: LegendCallbacks;
  private clearButton: HTMLButtonElement | null = null;
  private chipBackground = '';
  private chipBorder = '';

  /**
   * `accent` (the crosshair label colour) seeds the chip colours when the
   * legend options don't set them, so chips follow light / dark themes.
   */
  constructor(
    layout: LayoutOptions,
    legend: LegendOptions,
    titleText: string,
    accent: string,
    callbacks: LegendCallbacks,
  ) {
    this.layout = layout;
    this.callbacks = callbacks;
    const el = document.createElement('div');
    Object.assign(el.style, {
      position: 'absolute',
      top: `${LEGEND_INSET_TOP}px`,
      left: '12px',
      right: '12px',
      pointerEvents: 'none',
      zIndex: '3',
      userSelect: 'none',
    } as CSSStyleDeclaration);

    const title = document.createElement('div');
    Object.assign(title.style, {
      fontSize: '15px',
      fontWeight: '600',
      marginBottom: '6px',
    } as CSSStyleDeclaration);

    const chipRow = document.createElement('div');
    Object.assign(chipRow.style, {
      flexWrap: 'wrap',
      gap: '6px',
      alignItems: 'center',
    } as CSSStyleDeclaration);

    el.appendChild(title);
    el.appendChild(chipRow);
    this.element = el;
    this.title = title;
    this.chipRow = chipRow;
    this.applyOptions(layout, legend, titleText, accent);
  }

  /** Re-apply layout / legend options at runtime (e.g. a theme flip). */
  applyOptions(layout: LayoutOptions, legend: LegendOptions, titleText: string, accent: string): void {
    this.layout = layout;
    this.chipBorder = legend.chipBorder ?? accent;
    this.chipBackground = legend.chipBackground ?? mixColors(layout.background, accent, 0.4);
    this.element.style.fontFamily = layout.fontFamily;
    this.title.style.color = layout.titleColor;
    this.setTitle(titleText);
    this.chipRow.style.display = legend.visible ? 'flex' : 'none';

    const wantClear = legend.visible && legend.showClearButton;
    if (wantClear && !this.clearButton) {
      const clear = this.makeButton();
      clear.textContent = 'Clear';
      clear.addEventListener('click', () => { this.callbacks.onClear(); });
      this.chipRow.prepend(clear);
      this.clearButton = clear;
    } else if (!wantClear && this.clearButton) {
      this.clearButton.remove();
      this.clearButton = null;
    }
    if (this.clearButton) {
      this.styleButton(this.clearButton);
      this.clearButton.style.color = layout.textColor;
    }
    for (const item of this.items.values()) {
      this.styleButton(item.chip);
      item.valueEl.style.color = layout.textColor;
    }
  }

  private makeButton(): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    Object.assign(b.style, {
      pointerEvents: 'auto',
      cursor: 'pointer',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      padding: '3px 9px',
      borderRadius: '6px',
      fontSize: '12px',
      lineHeight: '1.3',
      transition: 'opacity .12s ease',
    } as CSSStyleDeclaration);
    this.styleButton(b);
    return b;
  }

  private styleButton(b: HTMLButtonElement): void {
    b.style.color = this.layout.titleColor;
    b.style.fontFamily = this.layout.fontFamily;
    b.style.border = `1px solid ${this.chipBorder}`;
    b.style.background = this.chipBackground;
  }

  setTitle(text: string): void {
    this.title.textContent = text;
    this.title.style.display = text ? 'block' : 'none';
  }

  addSeries(id: string, title: string, color: string, visible: boolean): void {
    if (this.items.has(id)) return;
    const chip = this.makeButton();

    const dot = document.createElement('span');
    Object.assign(dot.style, {
      width: '9px',
      height: '9px',
      borderRadius: '50%',
      background: color,
      flex: '0 0 auto',
    } as CSSStyleDeclaration);

    const label = document.createElement('span');
    label.textContent = title;

    const valueEl = document.createElement('span');
    valueEl.style.color = this.layout.textColor;
    valueEl.style.fontVariantNumeric = 'tabular-nums';

    chip.appendChild(dot);
    chip.appendChild(label);
    chip.appendChild(valueEl);
    chip.addEventListener('click', () => { this.callbacks.onToggle(id); });
    this.chipRow.appendChild(chip);

    const item: LegendItem = { chip, dot, label, valueEl, value: '' };
    this.items.set(id, item);
    this.setActive(id, visible);
  }

  /** Sync a chip with its series' current title / colour / visibility. */
  updateSeries(id: string, title: string, color: string, visible: boolean): void {
    const item = this.items.get(id);
    if (!item) return;
    if (item.label.textContent !== title) item.label.textContent = title;
    item.dot.style.background = color;
    this.setActive(id, visible);
  }

  removeSeries(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    item.chip.remove();
    this.items.delete(id);
  }

  setActive(id: string, visible: boolean): void {
    const item = this.items.get(id);
    if (!item) return;
    item.chip.style.opacity = visible ? '1' : '0.42';
    item.chip.setAttribute('aria-pressed', String(visible));
  }

  setValue(id: string, text: string): void {
    const item = this.items.get(id);
    if (!item || item.value === text) return;
    item.value = text;
    item.valueEl.textContent = text;
  }

  destroy(): void {
    this.element.remove();
    this.items.clear();
  }
}
