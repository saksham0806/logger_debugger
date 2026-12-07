import { useEffect, useMemo, useRef, useState } from 'react';
import {
  compactSourceLocation,
  formatClockTime,
  stripAnsi,
} from './api';
import type { EventRecord } from './types';

type SourceGroup = 'all' | 'stdio' | 'sdk';

export interface ConsoleViewProps {
  events: EventRecord[];
  loading: boolean;
  live: boolean;
}

export function ConsoleView({ events, loading, live }: ConsoleViewProps) {
  const [sourceGroup, setSourceGroup] = useState<SourceGroup>('all');
  const [autoScroll, setAutoScroll] = useState(true);
  const [expandedDataId, setExpandedDataId] = useState<Record<string, boolean>>(
    {},
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const chronologicalEvents = useMemo(() => {
    const filtered = events.filter((ev) => {
      if (sourceGroup === 'stdio') {
        return ev.source === 'stdout' || ev.source === 'stderr';
      }
      if (sourceGroup === 'sdk') {
        return (
          ev.source === 'sdk' ||
          ev.source === 'browser_console' ||
          ev.source === 'unhandled_error'
        );
      }
      return true;
    });
    return [...filtered].reverse();
  }, [events, sourceGroup]);

  useEffect(() => {
    if (!autoScroll || !live) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chronologicalEvents.length, autoScroll, live]);

  const toggleData = (key: string): void => {
    setExpandedDataId((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="console-view">
      <div className="console-subbar">
        <div className="segmented" role="group" aria-label="Console source filter">
          <button
            type="button"
            className={`seg-btn ${sourceGroup === 'all' ? 'is-active' : ''}`}
            onClick={() => setSourceGroup('all')}
          >
            All ({events.length})
          </button>
          <button
            type="button"
            className={`seg-btn ${sourceGroup === 'stdio' ? 'is-active' : ''}`}
            onClick={() => setSourceGroup('stdio')}
          >
            stdout / stderr
          </button>
          <button
            type="button"
            className={`seg-btn ${sourceGroup === 'sdk' ? 'is-active' : ''}`}
            onClick={() => setSourceGroup('sdk')}
          >
            SDK &amp; Browser
          </button>
        </div>

        <label className="checkbox-pill">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
          />
          <span>Auto-scroll</span>
        </label>
      </div>

      <div className="console-scroll" ref={scrollRef}>
        {loading && chronologicalEvents.length === 0 ? (
          <div className="empty-state">
            <div className="empty-title">Loading console output…</div>
          </div>
        ) : chronologicalEvents.length === 0 ? (
          <div className="empty-state">
            <div className="empty-title">No console events matching filter</div>
            <p className="empty-desc">
              Wrap a script or dev server with{' '}
              <code>ldbg run -- uvicorn app:app --reload</code> to stream live
              output here.
            </p>
          </div>
        ) : (
          <div className="console-lines" role="log">
            {chronologicalEvents.map((ev, idx) => {
              const rowKey = String(ev.id ?? `${ev.runId}-${ev.createdAt}-${idx}`);
              const loc = compactSourceLocation(ev.sourceFile, ev.sourceLine);
              const hasData = ev.data !== undefined;
              const isDataOpen = Boolean(expandedDataId[rowKey]);

              return (
                <div
                  key={rowKey}
                  className={`console-line level-${ev.level}`}
                >
                  <div className="console-line-main">
                    <span className="console-ts mono">
                      {formatClockTime(ev.createdAt)}
                    </span>
                    <span className={`pill level-pill level-${ev.level}`}>
                      {ev.level.toUpperCase()}
                    </span>
                    <span className="pill source-pill">{ev.source}</span>
                    {ev.burstCount && ev.burstCount > 1 ? (
                      <span className="pill burst-pill">
                        [BURST x{ev.burstCount}]
                      </span>
                    ) : null}
                    <pre className="console-msg mono">
                      {stripAnsi(ev.message)}
                    </pre>
                    {loc ? (
                      <span
                        className="source-loc mono"
                        title={`${ev.sourceFile}${ev.sourceLine ? `:${ev.sourceLine}` : ''}`}
                      >
                        {loc}
                      </span>
                    ) : null}
                    {hasData ? (
                      <button
                        type="button"
                        className="btn-ghost-xs"
                        onClick={() => toggleData(rowKey)}
                      >
                        {isDataOpen ? 'Hide data' : 'Data'}
                      </button>
                    ) : null}
                  </div>
                  {hasData && isDataOpen ? (
                    <pre className="console-data mono">
                      {JSON.stringify(ev.data, null, 2)}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
