import { CSSProperties, ReactNode, useEffect, useId, useState, useLayoutEffect, useRef } from "react";
import { ArrowsPointingOutIcon, CheckIcon, InformationCircleIcon } from "@heroicons/react/24/outline";
import {
  genusOf,
  globalImportance,
  groupExplanationByGenus,
  orderFeatures,
  parseExplanation,
} from "shap-svg";
import type { Explanation, PlotLabels, RowSort, ValuePrecision } from "shap-svg";
import { Plots } from "shap-svg/react";
import { modelOutputOf, useExplanation, sampleIndexOf } from "@/lib/useExplanation";
import { useElementWidth } from "@/lib/useElementWidth";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Toggle } from "@/components/ui/toggle";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ChartSection } from "@/components/shap/ChartSection";
import {
  LOCAL_CHART_COPY,
  RESEARCH_LABELS,
  formatTaxonName,
} from "@/components/shap/chartCopy";
import { cn } from "@/lib/utils";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PredictionReadout } from "@/components/prediction/PredictionReadout";

const MIN_DISPLAY = 5;
const MAX_DISPLAY = 50;
const DEFAULT_DISPLAY = 15;
const PRECISIONS: { value: ValuePrecision; label: string; hint: string }[] = [
  { value: 2, label: "2", hint: "Two decimal places" },
  { value: 3, label: "3", hint: "Three decimal places" },
  { value: 4, label: "4", hint: "Four decimal places" },
  {
    value: "percent",
    label: "%",
    hint: "As a percentage — reaches values too small to show as decimals",
  },
];
const DEFAULT_PRECISION: ValuePrecision = 2;
const ROW_SORTS: { value: RowSort; label: string }[] = [
  { value: "importance", label: "Importance" },
  { value: "name", label: "Name" },
  { value: "featureValue", label: "Feature value" },
];




/** Inline width before the chart's box has been measured. */
const INLINE_WIDTH = 720;
/**
 * The narrowest an inline chart is drawn. shap-svg keeps a fixed 260px column
 * for taxon names, so below this the bars get too little room; the box
 * scrolls sideways instead.
 */
const MIN_INLINE_WIDTH = 560;
/** Room for the expanded view's own padding, so the chart does not sit under its edge. */
const EXPANDED_CHROME = 96;
/** Below this, expanding is no more readable than the inline view. */
const MIN_EXPANDED_WIDTH = 900;
/** Rows get taller when expanded — reading them is the point of expanding. */
const EXPANDED_ROW_SCALE = 1.35;

/** Everything a chart needs to draw itself at the size the frame decided on. */
type ChartView = {
  explanation: Explanation;
  maxDisplay: number;
  decimals: ValuePrecision;
  groupByGenus: boolean;
  rowSort: RowSort;
  width: number;
  rowHeight: number;
};

/** Viewport width, tracked only while something needs it. */
/**
 * shap-svg right-aligns taxon names in a fixed 260px column, so a long name
 * runs out past the chart's left edge and the drawer cuts it off. This measures
 * the overhang, gives it back as padding, and draws the chart that much
 * narrower. It also carries the `shap-bold` label style.
 */
function ShapBold({
  width,
  children,
}: {
  width: number;
  children: (width: number) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [overhang, setOverhang] = useState(0);
  const measure = () => {
    let left = 0;
    ref.current
      ?.querySelectorAll<SVGTextElement>("text[font-style]")
      .forEach((text) => (left = Math.min(left, text.getBBox().x)));
    setOverhang(left < 0 ? Math.ceil(-left) + 4 : 0);
  };
  // After every render: the names change with the slider, sorting and grouping.
  useLayoutEffect(measure);
  // And once the web font arrives, which changes how wide the names are.
  useEffect(() => {
    document.fonts.ready.then(measure);
  }, []);

  return (
    <div ref={ref} className="shap-bold" style={{ paddingLeft: overhang }}>
      {children(width - overhang)}
    </div>
  );
}

function useViewportWidth(active: boolean) {
  const [width, setWidth] = useState(1280);

  useEffect(() => {
    if (!active) return;
    const update = () => setWidth(window.innerWidth);
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [active]);

  return width;
}

/**
 * Shared shell: fetch state, the controls, and the expanded view.
 *
 * The controls change only what is drawn from a payload already in memory,
 * which is the point of shipping values instead of a rendered image — there is
 * no request behind any of them, expanding included.
 */
function ChartFrame({
  predictionId,
  title,
  children,
  emptyLabel,
  rowHeight,
  extraControls,
  overlay,
  showMaxDisplay = true,
  showPrecision = false,
  showRowSort = false,
}: {
  predictionId?: string;
  /** Names the chart in the expanded view. */
  title: string;
  emptyLabel: string;
  rowHeight: number;
  /**
   * A chart's own switches, rendered in the shared control row so they sit
   * beside the ones every chart has rather than in a second row below.
   */
  extraControls?: ReactNode;
  /**
   * A chart's own overlays, such as the dialog a clicked point opens.
   *
   * Rendered once, outside `children`, which this frame invokes twice — once
   * inline and once inside the expanded dialog. An overlay returned from
   * `children` therefore mounts twice whenever the expanded view is open.
   */
  overlay?: (view: ChartView) => ReactNode;
  /**
   * Offer the row-count slider. The scatter draws one Feature and the
   * embedding projects all of them, so for those two it controls nothing and
   * inviting a reader to drag it is a lie.
   */
  showMaxDisplay?: boolean;
  /** Offer the decimal-places control. Only the waterfall labels each bar. */
  showPrecision?: boolean;
  /** Offer the row-order control. Only beeswarm and heatmap have rows to reorder freely. */
  showRowSort?: boolean;
  children: (view: ChartView) => ReactNode;
}) {
  const { explanation, error, loading, progress } = useExplanation(predictionId);
  const [maxDisplay, setMaxDisplay] = useState(DEFAULT_DISPLAY);
  const [decimals, setDecimals] = useState<ValuePrecision>(DEFAULT_PRECISION);
  const [groupByGenus, setGroupByGenus] = useState(false);
  const [rowSort, setRowSort] = useState<RowSort>("importance");
  const [expanded, setExpanded] = useState(false);

  // Three frames can share a drawer, and the expanded view repeats the
  // controls, so the controls' ids cannot come from the prediction alone.
  const controlId = useId();
  const viewportWidth = useViewportWidth(expanded);
  // Inline, the chart fills whatever holds it, a drawer or a page, rather
  // than a fixed width that left the rest of a wide drawer empty.
  const [chartBoxRef, chartBoxWidth] = useElementWidth<HTMLDivElement>();

  // Only while there is nothing to show: a revalidation keeps the chart up.
  if (loading && !explanation) {
    return (
      <div role="status" className="py-4 text-sm text-muted-foreground">
        Loading explanation…
      </div>
    );
  }
  if (error || !explanation) {
    return (
      <div role="status" className="py-4 text-sm text-muted-foreground">
        {/* The job reports its progress over SSE, and takes about a minute for
            a few hundred Samples — long enough that "not computed yet" on its
            own reads as a failure rather than as a wait. */}
        {progress
          ? `Computing explanation… ${progress.done} / ${progress.total} samples`
          : error ?? emptyLabel}
      </div>
    );
  }

  // Grouped, the slider counts genera — the rows the chart actually has.
  const featureCount = groupByGenus
    ? new Set(explanation.feature_names.map(genusOf)).size
    : explanation.feature_names.length;
  const sliderMax = Math.min(MAX_DISPLAY, featureCount);
  const shown = Math.min(maxDisplay, sliderMax);

  // One bar for every chart. Each control is a 32px block of its own, so when
  // the bar wraps in a narrow drawer nothing is left with a stray divider.
  const controls = (placement: "inline" | "expanded") => {
    const sliderMin = Math.min(MIN_DISPLAY, sliderMax);
    const filled =
      sliderMax > sliderMin ? ((shown - sliderMin) / (sliderMax - sliderMin)) * 100 : 100;
    return (
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg border bg-muted/50 p-1.5 text-sm text-muted-foreground">
        {showMaxDisplay && (
          <div className="flex h-8 min-w-[16rem] max-w-sm flex-1 items-center gap-2.5 pl-2">
            <label htmlFor={`${controlId}-${placement}-shown`}>{groupByGenus ? "Genera" : "Taxa"}</label>
            <input
              id={`${controlId}-${placement}-shown`}
              type="range"
              // A chart with fewer rows than the usual minimum still gets a slider
              // whose range is valid.
              min={sliderMin}
              max={sliderMax}
              value={shown}
              onChange={(event) => setMaxDisplay(Number(event.target.value))}
              className="chart-range min-w-0 flex-1"
              style={{ "--filled": `${filled}%` } as CSSProperties}
            />
            <span className="whitespace-nowrap tabular-nums">
              <span className="font-medium text-foreground">{shown}</span> / {featureCount}
            </span>
          </div>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Toggle
            variant="outline"
            size="sm"
            pressed={groupByGenus}
            onPressedChange={setGroupByGenus}
            className="h-8 gap-1.5 bg-background px-2.5 font-normal data-[state=on]:border-primary data-[state=on]:bg-primary/10 data-[state=on]:text-primary"
          >
            {/* A box, so that off does not read as a faint tick. */}
            <span
              aria-hidden="true"
              className={cn(
                "flex h-3.5 w-3.5 items-center justify-center rounded-sm border",
                groupByGenus && "border-primary bg-primary text-primary-foreground",
              )}
            >
              {groupByGenus && <CheckIcon className="h-3 w-3" />}
            </span>
            Group by genus
          </Toggle>
          {extraControls}
          {showRowSort && (
            <Select value={rowSort} onValueChange={(value) => setRowSort(value as RowSort)}>
              <SelectTrigger
                aria-label="Sort rows by"
                className="h-8 w-auto gap-1.5 bg-background px-2.5"
              >
                <span className="text-muted-foreground">Sort</span>
                <span className="text-foreground">
                  <SelectValue />
                </span>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {ROW_SORTS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          )}
          {showPrecision && (
            <ToggleGroup
              type="single"
              size="sm"
              aria-label="Decimal places"
              value={String(decimals)}
              onValueChange={(value) => {
                const option = PRECISIONS.find((item) => String(item.value) === value);
                if (option) setDecimals(option.value);
              }}
              className="h-8 gap-0.5 rounded-md border bg-background p-0.5"
            >
              {PRECISIONS.map((option) => (
                <ToggleGroupItem
                  key={option.value}
                  value={String(option.value)}
                  title={option.hint}
                  aria-label={option.hint}
                  className="h-6 min-w-7 rounded-sm px-1.5 tabular-nums data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
                >
                  {option.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
          {placement === "inline" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(true)}
              aria-label={`Expand ${title} to full screen`}
              title="Expand to full screen"
              className="h-8 w-8 p-0"
            >
              <ArrowsPointingOutIcon aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div>
      <div className="mb-3">{controls("inline")}</div>

      <div ref={chartBoxRef} className="overflow-x-auto">
        {children({
          explanation,
          maxDisplay: shown,
          decimals,
          groupByGenus,
          rowSort,
          width: Math.max(MIN_INLINE_WIDTH, chartBoxWidth ?? INLINE_WIDTH),
          rowHeight,
        })}
      </div>

      {/* A Radix Dialog rather than an overlay portalled by hand: these charts
          sit inside a modal Sheet, which makes everything outside it inert,
          and only a nested Radix layer is let through. Radix also brings the
          focus trap, Escape and scroll lock the hand-built overlay had to. */}
      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent
          className="flex h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] flex-col gap-0 p-0"
          // Centred on the py-3 header's text-base title rather than a p-6 one.
          closeClassName="top-3"
        >
          <DialogHeader className="border-b px-4 py-3 pr-12 text-left">
            <DialogTitle className="text-base">{title}</DialogTitle>
            <DialogDescription className="sr-only">
              The {title} chart at full size, with the same controls.
            </DialogDescription>
          </DialogHeader>
          <div className="border-b px-4 py-3">{controls("expanded")}</div>
          <div className="flex-1 overflow-auto overscroll-contain p-4">
            {children({
              explanation,
              maxDisplay: shown,
              decimals,
              groupByGenus,
              rowSort,
              width: Math.max(MIN_EXPANDED_WIDTH, viewportWidth - EXPANDED_CHROME),
              rowHeight: Math.round(rowHeight * EXPANDED_ROW_SCALE),
            })}
          </div>
        </DialogContent>
      </Dialog>

      {overlay?.({
        explanation,
        maxDisplay: shown,
        decimals,
        groupByGenus,
        rowSort,
        width: Math.max(MIN_INLINE_WIDTH, chartBoxWidth ?? INLINE_WIDTH),
        rowHeight,
      })}
    </div>
  );
}

/** Mean absolute SHAP value per feature, across every sample in the prediction. */
export function GlobalImportanceChart({ predictionId }: { predictionId?: string }) {
  return (
    <ChartFrame
      predictionId={predictionId}
      title="Feature importance"
      emptyLabel="No explanation available."
      rowHeight={26}
    >
      {({ explanation, maxDisplay, groupByGenus, width, rowHeight }) => (
        <ShapBold width={width}>
          {(width) => (
            <Plots.bar
              explanation={explanation}
              labels={RESEARCH_LABELS}
              groupByGenus={groupByGenus}
              maxDisplay={maxDisplay}
              width={width}
              rowHeight={rowHeight}
            />
          )}
        </ShapBold>
      )}
    </ChartFrame>
  );
}

/** One dot per sample per feature, coloured by that sample's abundance. */
export function GlobalBeeswarmChart({ predictionId }: { predictionId?: string }) {
  return (
    <ChartFrame
      predictionId={predictionId}
      title="Beeswarm"
      showRowSort
      emptyLabel="No explanation available."
      rowHeight={28}
    >
      {({ explanation, maxDisplay, groupByGenus, rowSort, width, rowHeight }) => (
        <ShapBold width={width}>
          {(width) => (
            <Plots.beeswarm
              explanation={explanation}
              labels={RESEARCH_LABELS}
              groupByGenus={groupByGenus}
              rowSort={rowSort}
              maxDisplay={maxDisplay}
              width={width}
              rowHeight={rowHeight}
            />
          )}
        </ShapBold>
      )}
    </ChartFrame>
  );
}

/**
 * One cell per sample per feature, coloured by the SHAP value.
 *
 * Clicking a column hands back the sample id so the caller can open that
 * sample's breakdown — the data is already in memory, so it costs no request.
 * The original PNG labelled its x axis "Instances" and nothing more, which made
 * the substructure it exists to show impossible to read.
 */
export function GlobalHeatmapChart({ predictionId }: { predictionId?: string }) {
  const peek = useSamplePeek(predictionId);

  return (
    <ChartFrame
      predictionId={predictionId}
      title="Heatmap"
      overlay={({ explanation }) => peek.overlay(explanation)}
      showRowSort
      emptyLabel="No explanation available."
      rowHeight={26}
    >
      {({ explanation, maxDisplay, groupByGenus, rowSort, width, rowHeight }) => (
        <ShapBold width={width}>
          {(width) => (
            <Plots.heatmap
              explanation={explanation}
              labels={RESEARCH_LABELS}
              groupByGenus={groupByGenus}
              rowSort={rowSort}
              maxDisplay={maxDisplay}
              width={width}
              rowHeight={rowHeight}
              onSampleClick={(sampleId) =>
                peek.onSampleClick(sampleIndexOf(explanation, sampleId))
              }
            />
          )}
        </ShapBold>
      )}
    </ChartFrame>
  );
}

/**
 * One sample's contributions, from the model output back to the base value.
 *
 * Sliced out of the prediction's payload rather than fetched per record — the
 * SHAP values were computed once for the whole batch.
 */
export function LocalWaterfallChart({
  predictionId,
  recordId,
}: {
  predictionId?: string;
  recordId?: string;
}) {
  return (
    <ChartFrame
      predictionId={predictionId}
      title="Contribution breakdown"
      emptyLabel="No explanation available for this prediction."
      rowHeight={30}
      showPrecision
    >
      {({ explanation, maxDisplay, decimals, groupByGenus, width, rowHeight }) => (
        <LocalChart explanation={explanation} recordId={recordId}>
          {(sampleIndex) => (
            <ShapBold width={width}>
              {(width) => (
                <Plots.waterfall
                  explanation={explanation}
                  labels={RESEARCH_LABELS}
                  groupByGenus={groupByGenus}
                  sampleIndex={sampleIndex}
                  maxDisplay={maxDisplay}
                  decimals={decimals}
                  width={width}
                  rowHeight={rowHeight}
                />
              )}
            </ShapBold>
          )}
        </LocalChart>
      )}
    </ChartFrame>
  );
}

/**
 * The Sample a reader clicked on a global chart, and the dialog showing it.
 *
 * Three charts each had the same state, the same reset and the same dialog
 * element; this keeps them in step and gives `ChartFrame` one thing to render.
 */
function useSamplePeek(predictionId?: string) {
  const [selectedSampleIndex, setSelectedSampleIndex] = useState<number | null>(null);
  return {
    onSampleClick: setSelectedSampleIndex,
    /** Pass to `ChartFrame`'s `overlay`, which renders it exactly once. */
    overlay: (explanation: Explanation) => (
      <SampleDialog
        predictionId={predictionId}
        explanation={explanation}
        sampleIndex={selectedSampleIndex}
        onOpenChange={(open) => !open && setSelectedSampleIndex(null)}
      />
    ),
  };
}

/**
 * One Sample's own breakdown, opened by clicking its point on a global chart.
 *
 * The global charts answer "which taxa, across everyone"; a point on them is a
 * person, and until now clicking one did nothing. This keeps the reader where
 * they were — the cohort view stays behind the dialog — rather than navigating
 * away and losing the position they clicked from.
 */
/**
 * A Sample's model output, read straight off the payload.
 *
 * `f(x)` is the Base value plus that Sample's contributions — an invariant of
 * the explanation contract, not an approximation — so a breakdown opened from a
 * cohort chart can show the probability without fetching the record.
 */
function SampleDialog({
  predictionId,
  explanation,
  sampleIndex,
  onOpenChange,
}: {
  predictionId?: string;
  explanation: Explanation;
  /** null while closed. */
  sampleIndex: number | null;
  onOpenChange: (open: boolean) => void;
}) {
  const dialogId = useId();
  const open = sampleIndex !== null;
  const recordId = sampleIndex === null ? undefined : explanation.sample_ids?.[sampleIndex];
  const name =
    sampleIndex === null
      ? ""
      : explanation.sample_labels?.[sampleIndex] ?? `Sample ${sampleIndex + 1}`;
  const modelOutput = modelOutputOf(explanation, sampleIndex);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[calc(100vh-4rem)] max-w-6xl flex-col gap-0 p-0">
        <DialogHeader className="border-b px-6 py-4 pr-12 text-left">
          <DialogTitle className="text-base">{name}</DialogTitle>
          <DialogDescription>
            {/* The model output is the Base value plus every contribution, which
                is the definition the payload guarantees — so the probability is
                already here and needs no second request. */}
            <PredictionReadout probability={modelOutput} />
          </DialogDescription>
        </DialogHeader>
        <div className="flex-1 overflow-auto overscroll-contain p-4">
          {recordId ? (
            <div className="flex flex-col gap-8">
              {/* The same headings and wording the sample's own page uses, so a
                  reader who arrives here by clicking a point and a reader who
                  arrives from the table are reading the same thing. */}
              <ChartSection
                id={`${dialogId}-glance`}
                title={LOCAL_CHART_COPY.glance.title}
                description={LOCAL_CHART_COPY.glance.description}
              >
                <LocalForceChart predictionId={predictionId} recordId={recordId} />
              </ChartSection>
              <Separator />
              <ChartSection
                id={`${dialogId}-breakdown`}
                title={LOCAL_CHART_COPY.breakdown.title}
                description={LOCAL_CHART_COPY.breakdown.description}
              >
                <LocalWaterfallChart predictionId={predictionId} recordId={recordId} />
              </ChartSection>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              This prediction&apos;s explanation does not carry sample identifiers, so the
              individual breakdown cannot be looked up.
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A per-Sample chart, or a line saying why it cannot be drawn.
 *
 * Both per-Sample charts resolve a record id to a Sample index and refuse the
 * same way when the payload does not carry it; the refusal wording lived twice.
 */
function LocalChart({
  explanation,
  recordId,
  children,
}: {
  explanation: Explanation;
  recordId?: string;
  children: (sampleIndex: number) => ReactNode;
}) {
  const sampleIndex = sampleIndexOf(explanation, recordId);
  if (sampleIndex < 0) {
    return (
      <div className="py-2 text-sm text-muted-foreground">
        This record is not in the prediction&apos;s explanation.
      </div>
    );
  }
  return <>{children(sampleIndex)}</>;
}

/**
 * One taxon's abundance against its contribution, one dot per sample.
 *
 * The question this answers and the others cannot: is more of this taxon always
 * worse, or is there a level below which it does not matter? Samples where the
 * taxon was not detected sit in their own band at the left, because a zero is a
 * real absence rather than a small number, and the rest are on a log axis.
 */
export function GlobalDependenceChart({ predictionId }: { predictionId?: string }) {
  const [feature, setFeature] = useState<string | null>(null);
  const peek = useSamplePeek(predictionId);
  // Off by default. SHAP colours these dots by a second taxon — whichever one
  // interacts most with the plotted one — which answers a real question but
  // introduces a variable the reader did not ask for, and reads as a mystery
  // until someone explains it.
  const [colorByInteraction, setColorByInteraction] = useState(false);
  const selectId = useId();

  return (
    <ChartFrame
      predictionId={predictionId}
      title="Abundance and contribution"
      overlay={({ explanation }) => peek.overlay(explanation)}
      emptyLabel="No explanation available."
      rowHeight={26}
      showMaxDisplay={false}
      extraControls={
        // The switch's name is two words, so what it does lives behind an
        // info icon beside it. The icon is the trigger, not the label, so
        // clicking the words still toggles the box. The app's own Tooltip
        // rather than a title attribute: that one waits a second, cannot be
        // styled, and never appears on a touch screen. The provider is local
        // because the sidebar's does not reach this far.
        <span className="flex items-center gap-1.5 whitespace-nowrap border-l pl-3 text-sm text-muted-foreground">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={colorByInteraction}
              onChange={(event) => setColorByInteraction(event.target.checked)}
              className="accent-primary"
            />
            Interaction mode
          </label>
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="What interaction mode does"
                  className="size-5 rounded-full text-muted-foreground"
                >
                  <InformationCircleIcon aria-hidden="true" className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent className="max-w-xs [text-wrap:pretty]">
                Colours each dot by how much of the taxon that interacts most with the selected
                one a sample had, instead of by the sample&apos;s predicted probability.
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </span>
      }
    >
      {({ explanation, groupByGenus, width }) => {
        // Rank the taxa the chart will actually draw. Grouping by genus
        // replaces the species columns with genus ones, so ranking the
        // ungrouped names would offer a name the chart cannot find.
        const raw = parseExplanation(explanation);
        const parsed = groupByGenus ? groupExplanationByGenus(raw) : raw;
        const ranked = orderFeatures(globalImportance(parsed)).map(
          (index) => parsed.featureNames[index],
        );
        const selected = feature && ranked.includes(feature) ? feature : ranked[0];

        return (
          <div className="flex flex-col gap-3">
            {/* The design system's Select rather than a native one: an
                `<option>` cannot be italicised, and a scientific name is
                italic everywhere in this project without exception. */}
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <span id={selectId}>Taxon</span>
              <Select value={selected} onValueChange={setFeature}>
                <SelectTrigger aria-labelledby={selectId} className="max-w-[28rem] flex-1">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {ranked.map((name) => (
                      <SelectItem key={name} value={name}>
                        <em>{formatTaxonName(name)}</em>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <Plots.scatter
              explanation={explanation}
              labels={RESEARCH_LABELS}
              feature={selected}
              colorFeature={colorByInteraction ? "auto" : "output"}
              groupByGenus={groupByGenus}
              width={width}
              height={Math.round(width * 0.55)}
              onSampleClick={peek.onSampleClick}
            />
          </div>
        );
      }}
    </ChartFrame>
  );
}

/**
 * Every sample placed by *why* the model decided about it.
 *
 * The axes are a two-component PCA of the contributions themselves, not of the
 * abundances, so samples the model judged for the same reasons sit together.
 */
export function GlobalEmbeddingChart({ predictionId }: { predictionId?: string }) {
  const peek = useSamplePeek(predictionId);

  return (
    <ChartFrame
      predictionId={predictionId}
      title="Explanation map"
      overlay={({ explanation }) => peek.overlay(explanation)}
      emptyLabel="No explanation available."
      rowHeight={26}
      showMaxDisplay={false}
    >
      {({ explanation, groupByGenus, width }) => (
        <Plots.embedding
          explanation={explanation}
          labels={RESEARCH_LABELS}
          groupByGenus={groupByGenus}
          width={width}
          height={Math.round(width * 0.6)}
          onSampleClick={peek.onSampleClick}
        />
      )}
    </ChartFrame>
  );
}

/** The waterfall compressed onto one line: what raised this sample's prediction and what lowered it. */
export function LocalForceChart({
  predictionId,
  recordId,
}: {
  predictionId?: string;
  recordId?: string;
}) {
  return (
    <ChartFrame
      predictionId={predictionId}
      title="Contributions at a glance"
      emptyLabel="No explanation available for this prediction."
      rowHeight={26}
    >
      {({ explanation, maxDisplay, groupByGenus, width }) => (
        <LocalChart explanation={explanation} recordId={recordId}>
          {(sampleIndex) => (
            <Plots.force
              explanation={explanation}
              labels={RESEARCH_LABELS}
              groupByGenus={groupByGenus}
              sampleIndex={sampleIndex}
              maxDisplay={maxDisplay}
              width={width}
              height={110}
            />
          )}
        </LocalChart>
      )}
    </ChartFrame>
  );
}
