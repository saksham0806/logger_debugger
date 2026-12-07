import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearData,
  copyToClipboard,
  fetchEvents,
  fetchProjects,
  fetchRuns,
  fetchTraceDetail,
  fetchTraces,
  formatDuration,
  formatGitRef,
  openStream,
  statusLabel,
  type StreamConnectionState,
} from './api';
import { ConsoleView } from './ConsoleView';
import { PayloadInspector } from './PayloadInspector';
import { TraceFeed, TraceWaterfall, feedItemKey } from './TraceWaterfall';
import type {
  EventRecord,
  FeedItem,
  ProjectSummary,
  RunRecord,
  SpanRecord,
  StreamDelta,
  TraceDetail,
  TraceRecord,
  ViewTab,
} from './types';

function upsertByKey<T>(
  list: T[],
  item: T,
  getKey: (x: T) => string | number | undefined,
  sortFn?: (a: T, b: T) => number,
  maxItems = 250,
): T[] {
  const key = getKey(item);
  const idx =
    key !== undefined ? list.findIndex((x) => getKey(x) === key) : -1;
  const next =
    idx >= 0
      ? list.map((x, i) => (i === idx ? item : x))
      : [item, ...list];
  if (sortFn) {
    next.sort(sortFn);
  }
  return next.length > maxItems ? next.slice(0, maxItems) : next;
}

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [selectedProject, setSelectedProject] = useState<string>('');
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [activeTab, setActiveTab] = useState<ViewTab>('traces');
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [live, setLive] = useState(true);
  const [streamState, setStreamState] =
    useState<StreamConnectionState>('connecting');

  const [traces, setTraces] = useState<TraceRecord[]>([]);
  const [standaloneErrors, setStandaloneErrors] = useState<EventRecord[]>([]);
  const [consoleEvents, setConsoleEvents] = useState<EventRecord[]>([]);
  const [loadingFeed, setLoadingFeed] = useState(true);
  const [loadingConsole, setLoadingConsole] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
  const [traceDetail, setTraceDetail] = useState<TraceDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);
  const [selectedStandaloneEvent, setSelectedStandaloneEvent] =
    useState<EventRecord | null>(null);

  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [traceIdCopied, setTraceIdCopied] = useState(false);

  const selectedTraceIdRef = useRef<string | null>(null);
  selectedTraceIdRef.current = selectedTraceId;

  const detailReqSeqRef = useRef(0);
  const detailRefreshTimerRef = useRef<number | null>(null);
  const metaRefreshTimerRef = useRef<number | null>(null);
  const searchRefreshTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const loadMetadata = useCallback(async () => {
    try {
      const [projList, runList] = await Promise.all([
        fetchProjects(),
        fetchRuns(selectedProject || undefined, 50),
      ]);
      setProjects(projList);
      setRuns(runList);
      if (
        selectedRunId &&
        !runList.some((r) => r.id === selectedRunId)
      ) {
        setSelectedRunId('');
      }
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to load collector data',
      );
    }
  }, [selectedProject, selectedRunId]);

  const loadFeed = useCallback(async () => {
    setLoadingFeed(true);
    try {
      const [traceList, errEventList] = await Promise.all([
        fetchTraces({
          project: selectedProject || undefined,
          runId: selectedRunId || undefined,
          status: errorsOnly ? 'error' : undefined,
          q: debouncedQuery || undefined,
          limit: 150,
        }),
        fetchEvents({
          project: selectedProject || undefined,
          runId: selectedRunId || undefined,
          level: 'error',
          q: debouncedQuery || undefined,
          limit: 150,
        }),
      ]);
      setTraces(traceList);
      setStandaloneErrors(errEventList.filter((e) => !e.traceId));
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to query traces',
      );
    } finally {
      setLoadingFeed(false);
    }
  }, [selectedProject, selectedRunId, errorsOnly, debouncedQuery]);

  const loadConsole = useCallback(async () => {
    setLoadingConsole(true);
    try {
      const eventList = await fetchEvents({
        project: selectedProject || undefined,
        runId: selectedRunId || undefined,
        level: errorsOnly ? 'error' : undefined,
        q: debouncedQuery || undefined,
        limit: 300,
      });
      setConsoleEvents(eventList);
      setErrorBanner(null);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to query console events',
      );
    } finally {
      setLoadingConsole(false);
    }
  }, [selectedProject, selectedRunId, errorsOnly, debouncedQuery]);

  const loadTraceDetail = useCallback(async (traceId: string) => {
    const seq = ++detailReqSeqRef.current;
    setLoadingDetail(true);
    try {
      const detail = await fetchTraceDetail(traceId);
      if (detailReqSeqRef.current !== seq) return;
      setTraceDetail(detail);
      setSelectedSpanId((prev) => {
        if (prev && detail.spans.some((s) => s.spanId === prev)) {
          return prev;
        }
        const errSpan = detail.spans.find((s) => s.status === 'error');
        const rootSpan =
          detail.spans.find((s) => s.parentSpanId == null) ?? detail.spans[0];
        return (errSpan ?? rootSpan)?.spanId ?? null;
      });
    } catch (err) {
      if (detailReqSeqRef.current !== seq) return;
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to load trace details',
      );
    } finally {
      if (detailReqSeqRef.current === seq) {
        setLoadingDetail(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadMetadata();
  }, [loadMetadata]);

  useEffect(() => {
    void loadFeed();
  }, [loadFeed]);

  useEffect(() => {
    if (activeTab === 'console') {
      void loadConsole();
    }
  }, [activeTab, loadConsole]);

  useEffect(() => {
    if (!selectedTraceId) {
      setTraceDetail(null);
      setSelectedSpanId(null);
      return;
    }
    void loadTraceDetail(selectedTraceId);
  }, [selectedTraceId, loadTraceDetail]);

  const scheduleDetailRefresh = useCallback(() => {
    if (detailRefreshTimerRef.current !== null) return;
    detailRefreshTimerRef.current = window.setTimeout(() => {
      detailRefreshTimerRef.current = null;
      const currentId = selectedTraceIdRef.current;
      if (currentId) {
        void loadTraceDetail(currentId);
      }
    }, 120);
  }, [loadTraceDetail]);

  const scheduleMetaRefresh = useCallback(() => {
    if (metaRefreshTimerRef.current !== null) return;
    metaRefreshTimerRef.current = window.setTimeout(() => {
      metaRefreshTimerRef.current = null;
      void loadMetadata();
    }, 500);
  }, [loadMetadata]);

  const scheduleSearchRefresh = useCallback(() => {
    if (searchRefreshTimerRef.current !== null) return;
    searchRefreshTimerRef.current = window.setTimeout(() => {
      searchRefreshTimerRef.current = null;
      void loadFeed();
      if (activeTab === 'console') {
        void loadConsole();
      }
    }, 250);
  }, [loadFeed, loadConsole, activeTab]);

  useEffect(() => {
    return () => {
      if (detailRefreshTimerRef.current !== null) {
        window.clearTimeout(detailRefreshTimerRef.current);
      }
      if (metaRefreshTimerRef.current !== null) {
        window.clearTimeout(metaRefreshTimerRef.current);
      }
      if (searchRefreshTimerRef.current !== null) {
        window.clearTimeout(searchRefreshTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!live) {
      return;
    }

    const close = openStream({
      project: selectedProject || undefined,
      runId: selectedRunId || undefined,
      onStateChange: setStreamState,
      onDelta: (delta: StreamDelta) => {
        scheduleMetaRefresh();

        if (debouncedQuery) {
          scheduleSearchRefresh();
          if (delta.traceId && delta.traceId === selectedTraceIdRef.current) {
            scheduleDetailRefresh();
          }
          return;
        }

        if (delta.kind === 'run') {
          const run = delta.record as RunRecord;
          setRuns((prev) =>
            upsertByKey(
              prev,
              run,
              (r) => r.id,
              (a, b) => b.startedAt - a.startedAt,
              50,
            ),
          );
          return;
        }

        if (delta.kind === 'trace') {
          const tr = delta.record as TraceRecord;
          setTraces((prev) => {
            if (errorsOnly && tr.status !== 'error') {
              return prev.filter((x) => x.traceId !== tr.traceId);
            }
            return upsertByKey(
              prev,
              tr,
              (x) => x.traceId,
              (a, b) => b.startedAt - a.startedAt,
              150,
            );
          });
          if (tr.traceId === selectedTraceIdRef.current) {
            scheduleDetailRefresh();
          }
          return;
        }

        if (delta.kind === 'span') {
          const sp = delta.record as SpanRecord;
          if (sp.traceId === selectedTraceIdRef.current) {
            scheduleDetailRefresh();
          }
          return;
        }

        if (delta.kind === 'event') {
          const ev = delta.record as EventRecord;
          if (ev.level === 'error' && !ev.traceId) {
            setStandaloneErrors((prev) =>
              upsertByKey(
                prev,
                ev,
                (x) => x.id,
                (a, b) => b.createdAt - a.createdAt,
                150,
              ),
            );
          }
          if (!errorsOnly || ev.level === 'error') {
            setConsoleEvents((prev) =>
              upsertByKey(
                prev,
                ev,
                (x) => x.id,
                (a, b) => b.createdAt - a.createdAt,
                300,
              ),
            );
          }
          if (ev.traceId && ev.traceId === selectedTraceIdRef.current) {
            scheduleDetailRefresh();
          }
        }
      },
    });

    return close;
  }, [
    live,
    selectedProject,
    selectedRunId,
    errorsOnly,
    debouncedQuery,
    scheduleMetaRefresh,
    scheduleDetailRefresh,
    scheduleSearchRefresh,
  ]);

  const feedItems = useMemo<FeedItem[]>(() => {
    const combined: FeedItem[] = [
      ...traces.map(
        (trace): FeedItem => ({
          kind: 'trace',
          timestamp: trace.startedAt,
          trace,
        }),
      ),
      ...standaloneErrors
        .filter((e) => !e.traceId)
        .map(
          (event): FeedItem => ({
            kind: 'error_event',
            timestamp: event.createdAt,
            event,
          }),
        ),
    ];
    combined.sort((a, b) => b.timestamp - a.timestamp);
    return combined;
  }, [traces, standaloneErrors]);

  // Auto-select the newest item when nothing is currently selected.
  useEffect(() => {
    if (loadingFeed) return;
    if (selectedTraceId !== null || selectedStandaloneEvent !== null) return;
    if (feedItems.length === 0) return;
    const first = feedItems[0];
    if (first.kind === 'trace') {
      setSelectedTraceId(first.trace.traceId);
    } else {
      setSelectedStandaloneEvent(first.event);
    }
  }, [loadingFeed, feedItems, selectedTraceId, selectedStandaloneEvent]);

  const selectedKey = useMemo(() => {
    if (selectedTraceId) return `trace:${selectedTraceId}`;
    if (selectedStandaloneEvent) {
      return feedItemKey({
        kind: 'error_event',
        timestamp: selectedStandaloneEvent.createdAt,
        event: selectedStandaloneEvent,
      });
    }
    return null;
  }, [selectedTraceId, selectedStandaloneEvent]);

  const selectedSpan = useMemo(() => {
    if (!traceDetail) return null;
    if (selectedSpanId) {
      const found = traceDetail.spans.find((s) => s.spanId === selectedSpanId);
      if (found) return found;
    }
    return traceDetail.spans[0] ?? null;
  }, [traceDetail, selectedSpanId]);

  const runsById = useMemo(() => {
    return new Map(runs.map((r) => [r.id, r]));
  }, [runs]);

  const handleSelectTrace = (trace: TraceRecord): void => {
    setSelectedStandaloneEvent(null);
    setSelectedSpanId(null);
    setSelectedTraceId(trace.traceId);
  };

  const handleSelectEvent = (event: EventRecord): void => {
    setSelectedTraceId(null);
    setTraceDetail(null);
    setSelectedSpanId(null);
    setSelectedStandaloneEvent(event);
  };

  const handleProjectChange = (nextProject: string): void => {
    setSelectedProject(nextProject);
    setSelectedRunId('');
    setSelectedTraceId(null);
    setTraceDetail(null);
    setSelectedSpanId(null);
    setSelectedStandaloneEvent(null);
    setTraces([]);
    setStandaloneErrors([]);
    setConfirmClear(false);
  };

  const handleRunChange = (nextRunId: string): void => {
    setSelectedRunId(nextRunId);
    setSelectedTraceId(null);
    setTraceDetail(null);
    setSelectedSpanId(null);
    setSelectedStandaloneEvent(null);
    setTraces([]);
    setStandaloneErrors([]);
    setConfirmClear(false);
  };

  const handleToggleLive = (): void => {
    setLive((prev) => {
      const next = !prev;
      if (next) {
        void loadMetadata();
        void loadFeed();
        if (activeTab === 'console') void loadConsole();
        if (selectedTraceIdRef.current) {
          void loadTraceDetail(selectedTraceIdRef.current);
        }
      }
      return next;
    });
  };

  const clearScopeLabel = selectedRunId
    ? 'run'
    : selectedProject
      ? selectedProject
      : 'all data';

  const handleConfirmClear = async (): Promise<void> => {
    setClearing(true);
    try {
      if (selectedRunId) {
        await clearData({ runId: selectedRunId });
      } else if (selectedProject) {
        await clearData({ project: selectedProject });
      } else {
        await clearData({ all: true });
      }
      setConfirmClear(false);
      setSelectedTraceId(null);
      setTraceDetail(null);
      setSelectedSpanId(null);
      setSelectedStandaloneEvent(null);
      setTraces([]);
      setStandaloneErrors([]);
      setConsoleEvents([]);
      await Promise.all([loadMetadata(), loadFeed(), loadConsole()]);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to clear collector data',
      );
    } finally {
      setClearing(false);
    }
  };

  const handleCopyTraceId = async (traceId: string): Promise<void> => {
    const ok = await copyToClipboard(traceId);
    if (ok) {
      setTraceIdCopied(true);
      window.setTimeout(() => setTraceIdCopied(false), 1500);
    }
  };

  const traceGitRef = traceDetail
    ? formatGitRef(
        traceDetail.trace.gitBranch,
        traceDetail.trace.gitCommit,
        traceDetail.trace.gitDirty,
      )
    : null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand" title="Local personal debugger assistant">
            <span className="brand-mark">ldbg</span>
          </div>

          <label className="select-wrap">
            <span className="sr-only">Project</span>
            <select
              aria-label="Project filter"
              className="control-select"
              value={selectedProject}
              onChange={(e) => handleProjectChange(e.target.value)}
            >
              <option value="">All projects ({projects.length})</option>
              {projects.map((p) => (
                <option key={p.project} value={p.project}>
                  {p.project} ({p.traceCount}t / {p.errorCount}e)
                </option>
              ))}
            </select>
          </label>

          <label className="select-wrap">
            <span className="sr-only">Run</span>
            <select
              aria-label="Run filter"
              className="control-select control-select-run"
              value={selectedRunId}
              onChange={(e) => handleRunChange(e.target.value)}
            >
              <option value="">All runs</option>
              {runs.map((r) => {
                const gitRef = formatGitRef(
                  r.gitBranch,
                  r.gitCommit,
                  r.gitDirty,
                );
                const shortId = r.id.slice(0, 8);
                return (
                  <option key={r.id} value={r.id}>
                    {r.runtime}:{shortId}
                    {gitRef ? ` • ${gitRef}` : ''}
                  </option>
                );
              })}
            </select>
          </label>

          <div className="segmented" role="tablist" aria-label="Debugger views">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'traces'}
              className={`seg-btn ${activeTab === 'traces' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('traces')}
            >
              Traces &amp; Errors
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'console'}
              className={`seg-btn ${activeTab === 'console' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('console')}
            >
              Console
            </button>
          </div>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            aria-pressed={errorsOnly}
            className={`toggle-btn ${errorsOnly ? 'is-active-err' : ''}`}
            onClick={() => setErrorsOnly((v) => !v)}
          >
            Errors only
          </button>

          <div className="search-wrap">
            <input
              type="search"
              aria-label="Search traces, payloads, and logs"
              className="search-input"
              placeholder="Search traces, payloads, source…"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            {searchInput ? (
              <button
                type="button"
                className="search-clear"
                aria-label="Clear search"
                onClick={() => setSearchInput('')}
              >
                ×
              </button>
            ) : null}
          </div>

          <button
            type="button"
            className={`live-btn ${live ? `is-live state-${streamState}` : 'is-paused'}`}
            onClick={handleToggleLive}
            title={
              live
                ? `SSE stream ${streamState} — click to pause`
                : 'Stream paused — click to resume'
            }
          >
            <span className="live-dot" aria-hidden="true" />
            <span>{live ? 'Live' : 'Paused'}</span>
          </button>

          {confirmClear ? (
            <div className="clear-confirm">
              <span className="clear-confirm-label">
                Clear {clearScopeLabel}?
              </span>
              <button
                type="button"
                className="btn-danger-xs"
                disabled={clearing}
                onClick={() => void handleConfirmClear()}
              >
                {clearing ? 'Clearing…' : 'Confirm'}
              </button>
              <button
                type="button"
                className="btn-ghost-xs"
                disabled={clearing}
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn-secondary-sm"
              onClick={() => setConfirmClear(true)}
            >
              Clear
            </button>
          )}
        </div>
      </header>

      {errorBanner ? (
        <div className="error-banner" role="alert">
          <span>Collector error: {errorBanner}</span>
          <button
            type="button"
            className="btn-ghost-xs"
            onClick={() => setErrorBanner(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      <main className="workspace">
        {activeTab === 'traces' ? (
          <div className="split-view">
            <aside className="left-pane">
              <div className="pane-header">
                <span className="pane-title">
                  Traces &amp; Errors ({feedItems.length})
                </span>
                {errorsOnly ? (
                  <span className="pill status-pill status-error">
                    errors only
                  </span>
                ) : null}
              </div>
              <TraceFeed
                items={feedItems}
                selectedKey={selectedKey}
                loading={loadingFeed}
                onSelectTrace={handleSelectTrace}
                onSelectEvent={handleSelectEvent}
              />
            </aside>

            <section className="right-pane">
              {selectedStandaloneEvent ? (
                <PayloadInspector
                  key={`ev:${selectedStandaloneEvent.id ?? selectedStandaloneEvent.createdAt}`}
                  traceDetail={null}
                  selectedSpan={null}
                  standaloneEvent={selectedStandaloneEvent}
                  runsById={runsById}
                />
              ) : traceDetail ? (
                <div className="detail-split">
                  <div className="trace-header">
                    <div className="trace-header-main">
                      <span
                        className={`pill status-pill status-${traceDetail.trace.status}`}
                      >
                        {statusLabel(traceDetail.trace.status)}
                      </span>
                      {traceDetail.trace.burstCount &&
                      traceDetail.trace.burstCount > 1 ? (
                        <span className="pill burst-pill">
                          [BURST x{traceDetail.trace.burstCount}]
                        </span>
                      ) : null}
                      <h1 className="trace-title">{traceDetail.trace.name}</h1>
                      <span className="trace-dur mono">
                        {formatDuration(traceDetail.trace.durationMs)}
                      </span>
                    </div>
                    <div className="trace-header-meta">
                      <button
                        type="button"
                        className="trace-id-btn mono"
                        title="Copy trace ID"
                        onClick={() =>
                          void handleCopyTraceId(traceDetail.trace.traceId)
                        }
                      >
                        {traceIdCopied
                          ? 'Copied trace ID'
                          : `#${traceDetail.trace.traceId.slice(0, 12)}`}
                      </button>
                      {traceGitRef ? (
                        <span className="git-chip mono">{traceGitRef}</span>
                      ) : null}
                      <span className="mono muted">
                        {traceDetail.spans.length}{' '}
                        {traceDetail.spans.length === 1 ? 'span' : 'spans'}
                      </span>
                    </div>
                  </div>

                  <div className="waterfall-pane">
                    <TraceWaterfall
                      trace={traceDetail.trace}
                      spans={traceDetail.spans}
                      selectedSpanId={selectedSpan?.spanId ?? null}
                      onSelectSpan={setSelectedSpanId}
                    />
                  </div>

                  <div className="inspector-container">
                    <PayloadInspector
                      key={`${traceDetail.trace.traceId}:${selectedSpan?.spanId ?? 'none'}`}
                      traceDetail={traceDetail}
                      selectedSpan={selectedSpan}
                      standaloneEvent={null}
                      runsById={runsById}
                    />
                  </div>
                </div>
              ) : (
                <div className="empty-state">
                  <div className="empty-title">
                    {loadingDetail
                      ? 'Loading trace detail…'
                      : 'Select a trace or error'}
                  </div>
                  <p className="empty-desc">
                    Click any trace on the left to inspect its parent-child
                    waterfall, ML tensors, RAG chunks, and source locations.
                  </p>
                </div>
              )}
            </section>
          </div>
        ) : (
          <ConsoleView
            events={consoleEvents}
            loading={loadingConsole}
            live={live}
          />
        )}
      </main>
    </div>
  );
}
