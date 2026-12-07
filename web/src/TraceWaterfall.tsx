import { useMemo } from 'react';
import {
  compactSourceLocation,
  formatDuration,
  formatGitRef,
  formatRelativeTime,
  kindLabel,
  statusLabel,
  stripAnsi,
} from './api';
import type { EventRecord, FeedItem, SpanRecord, TraceRecord } from './types';

export interface TraceFeedProps {
  items: FeedItem[];
  selectedKey: string | null;
  loading: boolean;
  onSelectTrace: (trace: TraceRecord) => void;
  onSelectEvent: (event: EventRecord) => void;
}

export function feedItemKey(item: FeedItem): string {
  return item.kind === 'trace'
    ? `trace:${item.trace.traceId}`
    : `event:${item.event.id ?? `${item.event.runId}-${item.event.createdAt}`}`;
}

export function TraceFeed({
  items,
  selectedKey,
  loading,
  onSelectTrace,
  onSelectEvent,
}: TraceFeedProps) {
  if (loading && items.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-title">Loading traces…</div>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="empty-state">
        <div className="empty-title">No traces or errors yet</div>
        <p className="empty-desc">
          Run any command with <code>ldbg run -- &lt;cmd&gt;</code> or instrument
          steps with <code>ldbg.py</code> / <code>ldbg.ts</code>.
        </p>
      </div>
    );
  }

  return (
    <div className="feed-list" role="list" aria-label="Traces and errors">
      {items.map((item) => {
        const key = feedItemKey(item);
        const isSelected = key === selectedKey;

        if (item.kind === 'trace') {
          const t = item.trace;
          const gitRef = formatGitRef(t.gitBranch, t.gitCommit, t.gitDirty);
          return (
            <button
              key={key}
              type="button"
              role="listitem"
              className={`feed-item ${isSelected ? 'is-selected' : ''} ${t.status === 'error' ? 'is-error' : ''}`}
              onClick={() => onSelectTrace(t)}
            >
              <div className="feed-item-top">
                <span className={`pill status-pill status-${t.status}`}>
                  {statusLabel(t.status)}
                </span>
                {t.burstCount && t.burstCount > 1 ? (
                  <span
                    className="pill burst-pill"
                    title={
                      t.loopDetected
                        ? 'Repeated loop collapsed'
                        : 'Collapsed burst count'
                    }
                  >
                    [BURST x{t.burstCount}]
                  </span>
                ) : null}
                <span className="feed-item-title" title={t.name}>
                  {t.name}
                </span>
                <span className="feed-item-duration mono">
                  {formatDuration(t.durationMs)}
                </span>
              </div>
              <div className="feed-item-meta">
                <span className="meta-project">{t.project}</span>
                <span className="mono">
                  {t.spanCount} {t.spanCount === 1 ? 'span' : 'spans'}
                </span>
                {t.errorCount > 0 ? (
                  <span className="meta-err-count mono">
                    {t.errorCount} err
                  </span>
                ) : null}
                {gitRef ? (
                  <span className="git-chip mono" title={gitRef}>
                    {gitRef}
                  </span>
                ) : null}
                <span className="meta-time">
                  {formatRelativeTime(t.startedAt)}
                </span>
              </div>
            </button>
          );
        }

        const ev = item.event;
        const firstLine = stripAnsi(ev.message).split('\n')[0] || ev.message;
        const loc = compactSourceLocation(ev.sourceFile, ev.sourceLine);
        return (
          <button
            key={key}
            type="button"
            role="listitem"
            className={`feed-item is-error ${isSelected ? 'is-selected' : ''}`}
            onClick={() => onSelectEvent(ev)}
          >
            <div className="feed-item-top">
              <span className="pill status-pill status-error">[ERR]</span>
              <span className="pill source-pill">[{ev.source}]</span>
              {ev.burstCount && ev.burstCount > 1 ? (
                <span className="pill burst-pill">
                  [BURST x{ev.burstCount}]
                </span>
              ) : null}
              <span className="feed-item-title" title={firstLine}>
                {firstLine}
              </span>
            </div>
            <div className="feed-item-meta">
              <span className="meta-project">{ev.project}</span>
              {loc ? (
                <span
                  className="source-loc mono"
                  title={`${ev.sourceFile}${ev.sourceLine ? `:${ev.sourceLine}` : ''}`}
                >
                  {loc}
                </span>
              ) : null}
              <span className="meta-time">
                {formatRelativeTime(ev.createdAt)}
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

interface SpanTreeNode {
  span: SpanRecord;
  children: SpanTreeNode[];
}

interface FlatSpanRow {
  span: SpanRecord;
  depth: number;
  offsetPct: number;
  widthPct: number;
}

function buildFlatWaterfall(
  trace: TraceRecord,
  spans: SpanRecord[],
): FlatSpanRow[] {
  if (spans.length === 0) return [];

  const nodeMap = new Map<string, SpanTreeNode>();
  for (const span of spans) {
    nodeMap.set(span.spanId, { span, children: [] });
  }

  const roots: SpanTreeNode[] = [];
  for (const span of spans) {
    const node = nodeMap.get(span.spanId)!;
    const parentId = span.parentSpanId;
    if (parentId && parentId !== span.spanId && nodeMap.has(parentId)) {
      nodeMap.get(parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (nodes: SpanTreeNode[]): void => {
    nodes.sort((a, b) => a.span.startedAt - b.span.startedAt);
    for (const n of nodes) {
      if (n.children.length > 0) {
        sortNodes(n.children);
      }
    }
  };
  sortNodes(roots);

  let minStart = trace.startedAt;
  let maxEnd = trace.startedAt + (trace.durationMs ?? 0);
  for (const s of spans) {
    if (s.startedAt < minStart) minStart = s.startedAt;
    const end = s.startedAt + (s.durationMs ?? 0);
    if (end > maxEnd) maxEnd = end;
  }
  const totalRange = Math.max(1, maxEnd - minStart);

  const flat: FlatSpanRow[] = [];
  const visited = new Set<string>();

  const walk = (node: SpanTreeNode, depth: number): void => {
    if (visited.has(node.span.spanId)) return;
    visited.add(node.span.spanId);

    const rawLeft = ((node.span.startedAt - minStart) / totalRange) * 100;
    const rawWidth = ((node.span.durationMs ?? 0) / totalRange) * 100;
    const offsetPct = Math.max(0, Math.min(98, rawLeft));
    const widthPct = Math.max(1.5, Math.min(100 - offsetPct, rawWidth));

    flat.push({
      span: node.span,
      depth,
      offsetPct,
      widthPct,
    });

    for (const child of node.children) {
      walk(child, depth + 1);
    }
  };

  for (const root of roots) {
    walk(root, 0);
  }

  return flat;
}

export interface TraceWaterfallProps {
  trace: TraceRecord;
  spans: SpanRecord[];
  selectedSpanId: string | null;
  onSelectSpan: (spanId: string) => void;
}

export function TraceWaterfall({
  trace,
  spans,
  selectedSpanId,
  onSelectSpan,
}: TraceWaterfallProps) {
  const rows = useMemo(
    () => buildFlatWaterfall(trace, spans),
    [trace, spans],
  );

  if (rows.length === 0) {
    return (
      <div className="waterfall-empty">
        No spans recorded for trace <code className="mono">{trace.traceId}</code>
      </div>
    );
  }

  return (
    <div className="waterfall-table" role="tree" aria-label="Span waterfall">
      <div className="waterfall-head">
        <span>Span Tree</span>
        <span>Timeline</span>
        <span className="waterfall-head-dur">Duration</span>
      </div>
      <div className="waterfall-rows">
        {rows.map(({ span, depth, offsetPct, widthPct }) => {
          const isSelected = span.spanId === selectedSpanId;
          const loc = compactSourceLocation(span.sourceFile, span.sourceLine);
          const statusCode =
            span.meta && typeof span.meta.statusCode === 'number'
              ? span.meta.statusCode
              : null;

          return (
            <button
              key={span.spanId}
              type="button"
              role="treeitem"
              aria-selected={isSelected}
              className={`waterfall-row ${isSelected ? 'is-selected' : ''} ${span.status === 'error' ? 'is-error' : ''}`}
              onClick={() => onSelectSpan(span.spanId)}
            >
              <div
                className="waterfall-label"
                style={{ paddingLeft: `${8 + depth * 18}px` }}
              >
                {depth > 0 ? (
                  <span className="tree-branch" aria-hidden="true">
                    └─
                  </span>
                ) : null}
                <span className={`pill kind-pill kind-${span.kind}`}>
                  {kindLabel(span.kind)}
                </span>
                <span className="span-name" title={span.name}>
                  {span.name}
                </span>
                {statusCode !== null ? (
                  <span
                    className={`http-status mono ${statusCode >= 400 ? 'is-err' : ''}`}
                  >
                    [{statusCode}]
                  </span>
                ) : null}
                {loc ? (
                  <span
                    className="source-loc mono"
                    title={`${span.sourceFile}${span.sourceLine ? `:${span.sourceLine}` : ''}`}
                  >
                    {loc}
                  </span>
                ) : null}
                {span.status === 'error' ? (
                  <span className="pill status-pill status-error">[ERR]</span>
                ) : span.status === 'running' ? (
                  <span className="pill status-pill status-running">[RUN]</span>
                ) : null}
              </div>

              <div className="waterfall-track">
                <div
                  className={`waterfall-bar status-${span.status} kind-${span.kind}`}
                  style={{
                    left: `${offsetPct}%`,
                    width: `${widthPct}%`,
                  }}
                />
              </div>

              <div className="waterfall-dur mono">
                {formatDuration(span.durationMs)}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
