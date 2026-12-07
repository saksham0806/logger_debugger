import { useEffect, useState } from 'react';
import {
  buildEventDebugSummary,
  buildTraceDebugSummary,
  copyToClipboard,
  formatClockTime,
  formatDuration,
  formatErrorText,
  formatGitRef,
  formatSourceLocation,
  kindLabel,
  statusLabel,
  stripAnsi,
} from './api';
import type { EventRecord, RunRecord, SpanRecord, TraceDetail } from './types';

interface LdbgTensorSummary {
  __ldbg: 'tensor';
  shape?: unknown[];
  dtype?: string;
  min?: unknown;
  max?: unknown;
  sample?: unknown[];
}

interface LdbgVectorSummary {
  __ldbg: 'vector';
  len?: number;
  dtype?: string;
  min?: unknown;
  max?: unknown;
  sample?: unknown[];
}

interface LdbgDataFrameSummary {
  __ldbg: 'dataframe';
  shape?: unknown[];
  columns?: unknown[];
}

interface LdbgBytesSummary {
  __ldbg: 'bytes';
  byteLength?: number;
}

type LdbgSpecial =
  | LdbgTensorSummary
  | LdbgVectorSummary
  | LdbgDataFrameSummary
  | LdbgBytesSummary;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function asLdbgSpecial(val: unknown): LdbgSpecial | null {
  if (!isPlainObject(val) || typeof val.__ldbg !== 'string') return null;
  if (
    val.__ldbg === 'tensor' ||
    val.__ldbg === 'vector' ||
    val.__ldbg === 'dataframe' ||
    val.__ldbg === 'bytes'
  ) {
    return val as unknown as LdbgSpecial;
  }
  return null;
}

const RAG_ARRAY_KEYS = new Set([
  'chunks',
  'documents',
  'docs',
  'passages',
  'contexts',
  'results',
  'matches',
]);

const RAG_TEXT_KEYS = ['text', 'content', 'page_content', 'chunk', 'snippet'];

interface ExtractedChunk {
  index: number;
  text: string;
  meta: Array<[string, string]>;
}

function extractRagChunks(
  keyHint: string | undefined,
  val: unknown,
): ExtractedChunk[] | null {
  if (!Array.isArray(val) || val.length === 0) return null;

  const isRagKey = keyHint ? RAG_ARRAY_KEYS.has(keyHint.toLowerCase()) : false;
  const extracted: ExtractedChunk[] = [];

  for (let i = 0; i < val.length; i++) {
    const item = val[i];
    if (typeof item === 'string') {
      const isOverflowMarker =
        extracted.length > 0 &&
        i === val.length - 1 &&
        /^\.\.\. \(\+\d+ more\)$/.test(item);
      if (!isRagKey && !isOverflowMarker && item.length < 100 && !item.includes('\n')) {
        return null;
      }
      extracted.push({ index: i + 1, text: item, meta: [] });
      continue;
    }

    if (isPlainObject(item) && !asLdbgSpecial(item)) {
      const textKey = RAG_TEXT_KEYS.find((k) => typeof item[k] === 'string');
      if (!textKey) return null;

      const meta: Array<[string, string]> = [];
      for (const [k, v] of Object.entries(item)) {
        if (k === textKey || v === undefined || v === null) continue;
        if (
          typeof v === 'string' ||
          typeof v === 'number' ||
          typeof v === 'boolean'
        ) {
          meta.push([k, String(v)]);
        } else if (isPlainObject(v) && !asLdbgSpecial(v)) {
          meta.push([k, JSON.stringify(v)]);
        }
      }
      extracted.push({
        index: i + 1,
        text: item[textKey] as string,
        meta,
      });
      continue;
    }

    return null;
  }

  return extracted.length > 0 ? extracted : null;
}

function LdbgChip({ item }: { item: LdbgSpecial }) {
  if (item.__ldbg === 'tensor') {
    const shape = Array.isArray(item.shape) ? `[${item.shape.join(', ')}]` : '[]';
    const sample = Array.isArray(item.sample)
      ? item.sample.map(String).join(', ')
      : '';
    return (
      <div className="ldbg-chip mono">
        <span className="ldbg-chip-tag">tensor</span>
        <span>shape={shape}</span>
        {item.dtype ? <span>dtype={item.dtype}</span> : null}
        {item.min !== undefined && item.min !== null ? (
          <span>
            range=[{String(item.min)}, {String(item.max)}]
          </span>
        ) : null}
        {sample ? <span className="ldbg-chip-sample">[{sample}, …]</span> : null}
      </div>
    );
  }

  if (item.__ldbg === 'vector') {
    const sample = Array.isArray(item.sample)
      ? item.sample.map(String).join(', ')
      : '';
    return (
      <div className="ldbg-chip mono">
        <span className="ldbg-chip-tag">vector</span>
        <span>len={item.len ?? '?'}</span>
        {item.dtype ? <span>{item.dtype}</span> : null}
        {item.min !== undefined && item.min !== null ? (
          <span>
            range=[{String(item.min)}, {String(item.max)}]
          </span>
        ) : null}
        {sample ? <span className="ldbg-chip-sample">[{sample}, …]</span> : null}
      </div>
    );
  }

  if (item.__ldbg === 'dataframe') {
    const shape = Array.isArray(item.shape) ? item.shape.join('×') : '?';
    const cols = Array.isArray(item.columns)
      ? item.columns.map(String).join(', ')
      : '';
    return (
      <div className="ldbg-chip mono">
        <span className="ldbg-chip-tag">dataframe</span>
        <span>shape={shape}</span>
        {cols ? <span className="ldbg-chip-sample">cols=[{cols}]</span> : null}
      </div>
    );
  }

  return (
    <div className="ldbg-chip mono">
      <span className="ldbg-chip-tag">bytes</span>
      <span>{item.byteLength ?? 0} B</span>
    </div>
  );
}

function CollapsibleText({ text }: { text: string }) {
  const clean = stripAnsi(text);
  const isLong = clean.length > 260 || clean.split('\n').length > 5;
  const [expanded, setExpanded] = useState(!isLong);

  if (!isLong) {
    return <span className="payload-string mono">{clean}</span>;
  }

  const preview =
    clean.length > 260 ? `${clean.slice(0, 260)}…` : clean.split('\n').slice(0, 4).join('\n') + '…';

  return (
    <div className="collapsible-text">
      <pre className="rag-chunk-body mono">{expanded ? clean : preview}</pre>
      <button
        type="button"
        className="btn-link"
        onClick={() => setExpanded((v) => !v)}
      >
        {expanded ? 'Collapse text' : `Expand (${clean.length} chars)`}
      </button>
    </div>
  );
}

function RagChunksViewer({ chunks }: { chunks: ExtractedChunk[] }) {
  const [openChunks, setOpenChunks] = useState<Record<number, boolean>>(() => {
    const initial: Record<number, boolean> = {};
    for (let i = 0; i < Math.min(3, chunks.length); i++) {
      initial[chunks[i].index] = true;
    }
    return initial;
  });

  const toggle = (idx: number): void => {
    setOpenChunks((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  return (
    <div className="rag-chunks">
      {chunks.map((chunk) => {
        const isOpen = Boolean(openChunks[chunk.index]);
        const cleanText = stripAnsi(chunk.text);
        const firstLine = cleanText.split('\n')[0].slice(0, 110);
        return (
          <div key={chunk.index} className="rag-chunk-card">
            <button
              type="button"
              className="rag-chunk-header"
              onClick={() => toggle(chunk.index)}
            >
              <span className="rag-chunk-idx mono">#{chunk.index}</span>
              <span className="rag-chunk-meta">
                {chunk.meta.map(([k, v]) => (
                  <span key={k} className="rag-meta-pill mono">
                    {k}={v}
                  </span>
                ))}
                {!isOpen ? (
                  <span className="rag-chunk-preview">{firstLine}</span>
                ) : null}
              </span>
              <span className="rag-chunk-toggle mono">
                {isOpen ? '▾' : '▸'} {cleanText.length}c
              </span>
            </button>
            {isOpen ? (
              <pre className="rag-chunk-body mono">{cleanText}</pre>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function FormattedValue({
  value,
  keyHint,
  depth = 0,
}: {
  value: unknown;
  keyHint?: string;
  depth?: number;
}) {
  if (value === null) return <span className="json-null mono">null</span>;
  if (value === undefined) return <span className="json-null mono">undefined</span>;
  if (typeof value === 'boolean') {
    return <span className="json-bool mono">{String(value)}</span>;
  }
  if (typeof value === 'number') {
    return <span className="json-num mono">{String(value)}</span>;
  }
  if (typeof value === 'string') {
    return <CollapsibleText text={value} />;
  }

  const special = asLdbgSpecial(value);
  if (special) {
    return <LdbgChip item={special} />;
  }

  const ragChunks = extractRagChunks(keyHint, value);
  if (ragChunks) {
    return <RagChunksViewer chunks={ragChunks} />;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="json-null mono">[]</span>;
    return (
      <div className="payload-kv-list">
        {value.map((item, idx) => (
          <div key={idx} className="payload-kv-row">
            <span className="payload-key mono">[{idx}]</span>
            <div className="payload-val">
              <FormattedValue value={item} depth={depth + 1} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return <span className="json-null mono">{'{}'}</span>;
    }
    if (depth >= 4) {
      return (
        <pre className="payload-raw mono">{JSON.stringify(value, null, 2)}</pre>
      );
    }
    return (
      <div className="payload-kv-list">
        {entries.map(([k, v]) => (
          <div key={k} className="payload-kv-row">
            <span className="payload-key mono">{k}</span>
            <div className="payload-val">
              <FormattedValue value={v} keyHint={k} depth={depth + 1} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return <span className="mono">{String(value)}</span>;
}

function isExternalStackLine(line: string): boolean {
  return /(?:node_modules|site-packages|dist-packages|node:internal|<anonymous>|\/lib\/python\d)/.test(
    line,
  );
}

function StackTraceBlock({ text }: { text: string }) {
  const lines = stripAnsi(text).split('\n');
  return (
    <pre className="stack-block mono">
      {lines.map((line, i) => (
        <span
          key={i}
          className={`stack-line ${isExternalStackLine(line) ? 'is-external' : 'is-project'}`}
        >
          {line}
          {i < lines.length - 1 ? '\n' : ''}
        </span>
      ))}
    </pre>
  );
}

function PayloadSection({
  title,
  value,
  defaultRaw = false,
}: {
  title: string;
  value: unknown;
  defaultRaw?: boolean;
}) {
  const [rawMode, setRawMode] = useState(defaultRaw);
  const [copied, setCopied] = useState(false);

  if (value === undefined) return null;

  const jsonText =
    typeof value === 'string' ? value : JSON.stringify(value, null, 2);

  const handleCopy = async (): Promise<void> => {
    const ok = await copyToClipboard(jsonText);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <section className="inspector-section">
      <div className="section-header">
        <span className="section-title">{title}</span>
        <div className="section-actions">
          <button
            type="button"
            className="btn-ghost-xs"
            onClick={() => setRawMode((r) => !r)}
          >
            {rawMode ? 'Formatted' : 'Raw JSON'}
          </button>
          <button type="button" className="btn-ghost-xs" onClick={handleCopy}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      <div className="section-body">
        {rawMode ? (
          <pre className="payload-raw mono">{jsonText}</pre>
        ) : (
          <FormattedValue value={value} />
        )}
      </div>
    </section>
  );
}

export interface PayloadInspectorProps {
  traceDetail: TraceDetail | null;
  selectedSpan: SpanRecord | null;
  standaloneEvent: EventRecord | null;
  runsById: Map<string, RunRecord>;
}

export function PayloadInspector({
  traceDetail,
  selectedSpan,
  standaloneEvent,
  runsById,
}: PayloadInspectorProps) {
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [locCopied, setLocCopied] = useState(false);
  const [showAllTraceEvents, setShowAllTraceEvents] = useState(false);

  useEffect(() => {
    setSummaryCopied(false);
    setLocCopied(false);
  }, [selectedSpan?.spanId, standaloneEvent?.id, traceDetail?.trace.traceId]);

  const handleCopyLoc = async (loc: string): Promise<void> => {
    const ok = await copyToClipboard(loc);
    if (ok) {
      setLocCopied(true);
      setTimeout(() => setLocCopied(false), 1500);
    }
  };

  if (standaloneEvent) {
    const loc = formatSourceLocation(
      standaloneEvent.sourceFile,
      standaloneEvent.sourceLine,
    );
    const run = runsById.get(standaloneEvent.runId);
    const gitRef = run
      ? formatGitRef(run.gitBranch, run.gitCommit, run.gitDirty)
      : null;

    const handleCopySummary = async (): Promise<void> => {
      const ok = await copyToClipboard(
        buildEventDebugSummary(standaloneEvent, run),
      );
      if (ok) {
        setSummaryCopied(true);
        setTimeout(() => setSummaryCopied(false), 1800);
      }
    };

    return (
      <div className="inspector-pane">
        <div className="inspector-header">
          <div className="inspector-title-row">
            <span className="pill status-pill status-error">[ERR]</span>
            <span className="pill source-pill">[{standaloneEvent.source}]</span>
            {standaloneEvent.burstCount && standaloneEvent.burstCount > 1 ? (
              <span className="pill burst-pill">
                [BURST x{standaloneEvent.burstCount}]
              </span>
            ) : null}
            <h2 className="inspector-title">Standalone Error Event</h2>
          </div>
          <div className="inspector-meta-row">
            <span className="mono">{standaloneEvent.project}</span>
            <span className="mono">
              {formatClockTime(standaloneEvent.createdAt)}
            </span>
            {gitRef ? <span className="git-chip mono">{gitRef}</span> : null}
            {loc ? (
              <button
                type="button"
                className="source-loc-btn mono"
                title="Copy file:line"
                onClick={() => void handleCopyLoc(loc)}
              >
                {locCopied ? 'Copied!' : loc}
              </button>
            ) : null}
            <button
              type="button"
              className="btn-primary-sm"
              onClick={() => void handleCopySummary()}
            >
              {summaryCopied ? 'Copied Summary' : 'Copy Debug Summary'}
            </button>
          </div>
        </div>

        <div className="inspector-scroll">
          <section className="inspector-section is-error-box">
            <div className="section-header">
              <span className="section-title">Error / Traceback</span>
            </div>
            <div className="section-body">
              <StackTraceBlock text={standaloneEvent.message} />
            </div>
          </section>

          <PayloadSection title="Event Data" value={standaloneEvent.data} />
        </div>
      </div>
    );
  }

  if (!traceDetail) {
    return (
      <div className="inspector-empty">
        Select a trace or error on the left to inspect its waterfall and
        payloads.
      </div>
    );
  }

  if (!selectedSpan) {
    const handleCopyEmptyTrace = async (): Promise<void> => {
      const ok = await copyToClipboard(buildTraceDebugSummary(traceDetail, null));
      if (ok) {
        setSummaryCopied(true);
        setTimeout(() => setSummaryCopied(false), 1800);
      }
    };
    return (
      <div className="inspector-pane">
        <div className="inspector-header">
          <div className="inspector-title-row">
            <span className={`pill status-pill status-${traceDetail.trace.status}`}>
              {statusLabel(traceDetail.trace.status)}
            </span>
            <h3 className="inspector-title">{traceDetail.trace.name}</h3>
          </div>
          <div className="inspector-meta-row">
            <button
              type="button"
              className="btn-primary-sm"
              onClick={() => void handleCopyEmptyTrace()}
            >
              {summaryCopied ? 'Copied Summary' : 'Copy Debug Summary'}
            </button>
          </div>
        </div>
        <div className="inspector-scroll">
          <div className="muted">No spans attached to this trace.</div>
        </div>
      </div>
    );
  }

  const loc = formatSourceLocation(
    selectedSpan.sourceFile,
    selectedSpan.sourceLine,
  );
  const errInfo =
    selectedSpan.error !== undefined && selectedSpan.error !== null
      ? formatErrorText(selectedSpan.error)
      : null;

  const spanEvents = traceDetail.events.filter(
    (e) => e.spanId === selectedSpan.spanId,
  );
  const displayedEvents = showAllTraceEvents ? traceDetail.events : spanEvents;

  const handleCopyTraceSummary = async (): Promise<void> => {
    const ok = await copyToClipboard(
      buildTraceDebugSummary(traceDetail, selectedSpan),
    );
    if (ok) {
      setSummaryCopied(true);
      setTimeout(() => setSummaryCopied(false), 1800);
    }
  };

  return (
    <div className="inspector-pane">
      <div className="inspector-header">
        <div className="inspector-title-row">
          <span className={`pill kind-pill kind-${selectedSpan.kind}`}>
            {kindLabel(selectedSpan.kind)}
          </span>
          <span className={`pill status-pill status-${selectedSpan.status}`}>
            {statusLabel(selectedSpan.status)}
          </span>
          <h3 className="inspector-title">{selectedSpan.name}</h3>
          <span className="inspector-dur mono">
            {formatDuration(selectedSpan.durationMs)}
          </span>
        </div>

        <div className="inspector-meta-row">
          <span className="mono muted">span {selectedSpan.spanId}</span>
          {loc ? (
            <button
              type="button"
              className="source-loc-btn mono"
              title="Copy source file:line"
              onClick={() => void handleCopyLoc(loc)}
            >
              {locCopied ? 'Copied!' : loc}
            </button>
          ) : null}
          <button
            type="button"
            className="btn-primary-sm"
            onClick={() => void handleCopyTraceSummary()}
          >
            {summaryCopied ? 'Copied Summary' : 'Copy Debug Summary'}
          </button>
        </div>
      </div>

      <div className="inspector-scroll">
        {errInfo ? (
          <section className="inspector-section is-error-box">
            <div className="section-header">
              <span className="section-title">Error</span>
            </div>
            <div className="section-body">
              <div className="error-headline mono">{errInfo.headline}</div>
              {errInfo.stack ? <StackTraceBlock text={errInfo.stack} /> : null}
              {errInfo.raw !== undefined ? (
                <details className="raw-error-details">
                  <summary className="btn-link">Raw error object</summary>
                  <FormattedValue value={errInfo.raw} />
                </details>
              ) : null}
            </div>
          </section>
        ) : null}

        {selectedSpan.meta && Object.keys(selectedSpan.meta).length > 0 ? (
          <section className="inspector-section">
            <div className="section-header">
              <span className="section-title">Metadata</span>
            </div>
            <div className="section-body">
              <div className="meta-chips">
                {Object.entries(selectedSpan.meta).map(([k, v]) => (
                  <span key={k} className="meta-kv-chip mono">
                    <span className="meta-kv-key">{k}:</span>{' '}
                    <span>
                      {typeof v === 'object' && v !== null
                        ? JSON.stringify(v)
                        : String(v)}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          </section>
        ) : null}

        <PayloadSection title="Input" value={selectedSpan.input} />
        <PayloadSection title="Output" value={selectedSpan.output} />

        {traceDetail.events.length > 0 ? (
          <section className="inspector-section">
            <div className="section-header">
              <span className="section-title">
                Attached Events ({displayedEvents.length}
                {!showAllTraceEvents && traceDetail.events.length > spanEvents.length
                  ? ` of ${traceDetail.events.length}`
                  : ''}
                )
              </span>
              {traceDetail.events.length !== spanEvents.length ? (
                <button
                  type="button"
                  className="btn-ghost-xs"
                  onClick={() => setShowAllTraceEvents((v) => !v)}
                >
                  {showAllTraceEvents
                    ? `Span only (${spanEvents.length})`
                    : `All trace events (${traceDetail.events.length})`}
                </button>
              ) : null}
            </div>
            <div className="section-body">
              {displayedEvents.length === 0 ? (
                <div className="muted">
                  No events on this span. Switch to “All trace events” to view
                  sibling logs.
                </div>
              ) : (
                <div className="attached-events">
                  {displayedEvents.map((ev, idx) => {
                    const evLoc = formatSourceLocation(
                      ev.sourceFile,
                      ev.sourceLine,
                    );
                    return (
                      <div
                        key={ev.id ?? `${ev.createdAt}-${idx}`}
                        className={`attached-event level-${ev.level}`}
                      >
                        <div className="attached-event-top">
                          <span className={`pill level-pill level-${ev.level}`}>
                            {ev.level.toUpperCase()}
                          </span>
                          <span className="pill source-pill">[{ev.source}]</span>
                          <span className="mono muted">
                            {formatClockTime(ev.createdAt)}
                          </span>
                          {evLoc ? (
                            <span className="source-loc mono">{evLoc}</span>
                          ) : null}
                        </div>
                        <pre className="attached-event-msg mono">
                          {stripAnsi(ev.message)}
                        </pre>
                        {ev.data !== undefined ? (
                          <div className="attached-event-data">
                            <FormattedValue value={ev.data} />
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
