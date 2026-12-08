import { PERSONA_LABELS } from './overlay.js';
import { buildAgentRepairPrompt } from './prompt.js';
import { buildReplayCommand } from './scorecard.js';
import { formatSourceLocation } from './source-map.js';
import type { Finding, RattleReport } from './types.js';

function sanitizeBase64Png(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return undefined;
  return cleaned;
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function severityColor(sev: Finding['severity']): string {
  if (sev === 'P0') return '#fb7185';
  if (sev === 'P1') return '#fbbf24';
  return '#38bdf8';
}

function renderFindingCard(f: Finding, idx: number): string {
  const loc = formatSourceLocation(f.source) || f.selector || 'document';
  const color = severityColor(f.severity);
  const safeShot = sanitizeBase64Png(f.screenshotBase64);
  const screenshotHtml = safeShot
    ? `<div class="shot-wrap">
        <img class="shot" src="data:image/png;base64,${safeShot}" alt="Cropped evidence for ${escapeHtml(f.title)}" decoding="sync" data-zoom="1" />
      </div>`
    : '';

  const causalHtml =
    Array.isArray(f.causalChain) && f.causalChain.length > 0
      ? `<div class="causal-box">
          <div class="section-label">Causal CSS / Stacking-Context Chain</div>
          <ol class="causal-list">
            ${f.causalChain.map((step) => `<li>${escapeHtml(step)}</li>`).join('')}
          </ol>
        </div>`
      : '';

  const evidenceEntries = Object.entries(f.evidence || {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  const evidenceHtml =
    evidenceEntries.length > 0
      ? `<div class="evidence-grid">
          ${evidenceEntries
            .slice(0, 8)
            .map(([k, v]) => {
              const formatted = typeof v === 'string' ? v : (JSON.stringify(v) ?? String(v));
              return `<div class="ev-item"><span class="ev-k">${escapeHtml(k)}</span><code class="ev-v">${escapeHtml(formatted.slice(0, 180))}</code></div>`;
            })
            .join('')}
        </div>`
      : '';

  return `<article class="card" data-severity="${escapeHtml(f.severity)}" data-kind="${escapeHtml(f.kind)}"${f.route ? ` data-route="${escapeHtml(f.route)}"` : ''}>
    <details ${idx < 6 ? 'open' : ''}>
      <summary class="card-head">
        <span class="sev-pill" style="--sev:${color}">${escapeHtml(f.severity)}</span>
        <span class="kind-pill">${escapeHtml(f.kind)}</span>
        ${f.route ? `<span class="route-pill">${escapeHtml(f.route)}</span>` : ''}
        <span class="card-title">${escapeHtml(f.title)}</span>
        <span class="vp-pill">${escapeHtml(f.viewport)}</span>
      </summary>
      <div class="card-body">
        <p class="summary">${escapeHtml(f.summary)}</p>
        <div class="meta-row">
          <span class="meta-chip"><b>Target</b> <code>${escapeHtml(loc)}</code></span>
          ${f.selector && f.selector !== loc ? `<span class="meta-chip"><b>Selector</b> <code>${escapeHtml(f.selector)}</code></span>` : ''}
          ${f.elementText ? `<span class="meta-chip"><b>Text</b> "${escapeHtml(f.elementText)}"</span>` : ''}
        </div>
        <div class="repro"><b>Repro:</b> ${escapeHtml(f.reproStep)}</div>
        ${causalHtml}
        ${evidenceHtml}
        ${screenshotHtml}
      </div>
    </details>
  </article>`;
}

/**
 * Generates a gorgeous, 100% self-contained single-file offline HTML Damage Report.
 */
export function renderHtmlReport(report: RattleReport): string {
  const promptText = buildAgentRepairPrompt(report);
  const persona = PERSONA_LABELS[report.persona] ?? PERSONA_LABELS.raccoon;
  const { scorecard, stats } = report;
  const incomplete = report.coverage.status === 'incomplete';
  const scoreColor =
    incomplete ? '#fbbf24' : scorecard.score !== null && scorecard.score >= 85 ? '#34d399' : scorecard.score !== null && scorecard.score >= 60 ? '#fbbf24' : '#fb7185';
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = incomplete ? circumference : circumference * (1 - scorecard.score! / 100);

  const sortedFindings = [...report.findings].sort((a, b) => {
    const o = { P0: 0, P1: 1, P2: 2 };
    return o[a.severity] - o[b.severity];
  });

  const findingsHtml =
    sortedFindings.length > 0
      ? sortedFindings.map((f, i) => renderFindingCard(f, i)).join('\n')
      : incomplete
        ? `<div class="empty-pass"><div class="empty-badge">COVERAGE INCOMPLETE · 0 FINDINGS</div>
          <p>${
            report.coverage.incompleteReason === 'no-controls-tested'
              ? 'No interactive controls or forms were discovered or tested on this page. Cannot certify a clean verdict.'
              : report.coverage.incompleteReason === 'unverified-controls'
                ? `All ${report.coverage.counts.unsure ?? 0} exercised control(s) produced zero observable state change. Cannot certify a clean verdict.`
                : `${report.coverage.blockedControls.length} control(s) were not tested. Clear obstructions or allow enough run time, then rerun before drawing a clean verdict.`
          }</p></div>`
      : `<div class="empty-pass">
          <div class="empty-badge">RATTLE CERTIFIED · 0 FINDINGS</div>
          <p>Your app survived ${escapeHtml((stats.elapsedMs / 1000).toFixed(1))}s of ${escapeHtml(persona.label.toLowerCase())} chaos across ${stats.viewportsAudited.length} viewports without a single crash, Potemkin stub, or layout trap.</p>
        </div>`;

  const skippedHtml =
    report.skippedSafe.length > 0
      ? `<table class="audit-table">
          <thead><tr><th>Control</th><th>Selector</th><th>Category</th><th>Guard Rule</th></tr></thead>
          <tbody>
            ${report.skippedSafe
              .map(
                (s) =>
                  `<tr><td>${escapeHtml(s.text || '(icon)')}</td><td><code>${escapeHtml(s.selector)}</code></td><td><span class="safe-tag">${escapeHtml(s.category)}</span></td><td>${escapeHtml(s.reason)}</td></tr>`,
              )
              .join('')}
          </tbody>
        </table>`
      : `<p class="muted">No destructive, write-held, or external-origin controls required interception on this page.</p>`;

  const unsureDispositions = report.coverage.dispositions.filter((d) => d.status === 'unsure');
  const unsureHtml =
    unsureDispositions.length > 0
      ? `<section class="audit-section"><h2>Unsure Controls (${unsureDispositions.length} · 0 score penalty)</h2>
          <p class="muted">A verified click handler ran without throwing, but produced no observable change in the current page state (e.g. already at top or already expanded).</p>
          <table class="audit-table"><thead><tr><th>Control</th><th>Selector</th><th>Note</th></tr></thead><tbody>
            ${unsureDispositions.map((u) => `<tr><td>${escapeHtml(u.text)}</td><td><code>${escapeHtml(u.selector)}</code></td><td>${escapeHtml(u.reason)}</td></tr>`).join('')}
          </tbody></table></section>`
      : '';

  const browserMatrixHtml =
    report.browserMatrix && report.browserMatrix.length > 0
      ? `<section class="audit-section"><h2>Cross-Browser Matrix (${report.browserMatrix.length} engines)</h2>
          <table class="audit-table"><thead><tr><th>Browser</th><th>Status</th><th>Score</th><th>Findings</th><th>Isolation</th><th>JS Coverage</th><th>Time</th></tr></thead><tbody>
            ${report.browserMatrix
              .map(
                (m) =>
                  `<tr><td><strong>${escapeHtml(m.browserName)}</strong></td><td>${escapeHtml(m.status)}</td><td>${
                    m.score === null ? escapeHtml(m.status.toUpperCase()) : `${m.score}/100 (${escapeHtml(m.grade ?? '')})`
                  }</td><td>P0: ${m.p0} · P1: ${m.p1} · P2: ${m.p2}</td><td><code>${escapeHtml(m.isolationMode ?? '—')}</code></td><td>${
                    m.jsCoverageSupported
                      ? `${(m.jsCoveragePct ?? 0).toFixed(1)}% (V8)`
                      : 'N/A (Chromium V8 only)'
                  }</td><td>${m.status === 'unavailable' ? escapeHtml(m.error ?? 'unavailable') : `${(m.elapsedMs / 1000).toFixed(1)}s`}</td></tr>`,
              )
              .join('')}
          </tbody></table></section>`
      : '';

  const blockedHtml = incomplete
    ? report.coverage.incompleteReason === 'no-controls-tested'
      ? `<section class="audit-section"><h2>Coverage incomplete (0 interactive controls tested)</h2>
          <p class="muted">Vodr Rattle found 0 interactive controls and 0 forms on this page, so no survival score was awarded.</p></section>`
      : report.coverage.incompleteReason === 'unverified-controls'
        ? `<section class="audit-section"><h2>Coverage incomplete (all ${report.coverage.counts.unsure ?? 0} control(s) unverified)</h2>
            <p class="muted">Every exercised control produced zero observable state change in the current page state, so no survival score was awarded.</p></section>`
        : `<section class="audit-section"><h2>Coverage incomplete (${report.coverage.blockedControls.length} untested control(s))</h2>
        <p class="muted">Phase B: ${report.coverage.counts.clicked} clicked, ${report.coverage.counts.unsure ?? 0} unsure, ${report.coverage.counts.deferred} deferred, ${report.coverage.counts['intentional-skip']} intentional skips, ${report.coverage.counts.blocked} occluded, ${report.coverage.counts.unavailable} unavailable, ${report.coverage.counts.unattempted} unattempted at deadline. Untested controls are coverage gaps, not product findings.</p>
        <table class="audit-table"><thead><tr><th>Control</th><th>Selector</th><th>Reason</th><th>Blocked by</th></tr></thead><tbody>
          ${report.coverage.blockedControls.map((b) => `<tr><td>${escapeHtml(b.text)}</td><td><code>${escapeHtml(b.selector)}</code></td><td>${escapeHtml(b.reason)}</td><td><code>${escapeHtml(b.blockedBy ?? '—')}</code></td></tr>`).join('')}
        </tbody></table></section>`
    : '';

  const recheckHtml = report.recheckSummary
    ? (() => {
        const rc = report.recheckSummary;
        const unverifiedCount = rc.unverifiedCount ?? 0;
        const unverifiedItems = rc.unverified ?? [];
        const fixedListHtml =
          rc.fixed.length > 0
            ? `<ul class="recheck-fixed-list">
                ${rc.fixed
                  .map(
                    (item) =>
                      `<li><span class="kind-pill">${escapeHtml(item.kind)}</span>${
                        item.route ? ` <span class="route-pill">${escapeHtml(item.route)}</span>` : ''
                      } <span class="recheck-item-title">${escapeHtml(item.title)}</span>${
                        item.selector ? ` <code>${escapeHtml(item.selector)}</code>` : ''
                      }</li>`,
                  )
                  .join('')}
              </ul>`
            : '';
        const unverifiedBadgeHtml =
          unverifiedCount > 0
            ? `\n            <span class="recheck-badge recheck-unverified">Unverified: ${unverifiedCount}</span>`
            : '';
        const unverifiedListHtml =
          unverifiedCount > 0 && unverifiedItems.length > 0
            ? `<div class="recheck-subhead">Unverified Prior Findings</div>
              <ul class="recheck-unverified-list">
                ${unverifiedItems
                  .map(
                    (item) =>
                      `<li><span class="kind-pill">${escapeHtml(item.kind)}</span>${
                        item.route ? ` <span class="route-pill">${escapeHtml(item.route)}</span>` : ''
                      } <span class="recheck-item-title">${escapeHtml(item.title)}</span>${
                        item.selector ? ` <code>${escapeHtml(item.selector)}</code>` : ''
                      } <span class="muted">— ${escapeHtml(item.reason)}</span></li>`,
                  )
                  .join('')}
              </ul>`
            : '';
        return `<section class="recheck-banner" aria-label="Recheck diff summary">
          <div class="recheck-head">
            <h2>Recheck Diff</h2>
            <span class="muted">vs <code>${escapeHtml(rc.sourceReportPath)}</code> (${rc.previousFindingsCount} prior)</span>
          </div>
          <div class="recheck-badges">
            <span class="recheck-badge recheck-fixed">Fixed: ${rc.fixedCount}</span>
            <span class="recheck-badge ${rc.stillFailingCount > 0 ? 'recheck-fail' : 'recheck-neutral'}">Still Failing: ${rc.stillFailingCount}</span>${unverifiedBadgeHtml}
            <span class="recheck-badge ${rc.newFindingsCount > 0 ? 'recheck-new' : 'recheck-neutral'}">New Findings: ${rc.newFindingsCount}</span>
          </div>
          ${fixedListHtml}
          ${unverifiedListHtml}
        </section>`;
      })()
    : '';

  const routesHtml =
    report.routesAudited && report.routesAudited.length > 1
      ? `<section class="audit-section routes-section" aria-label="Crawled routes breakdown">
          <h2>Crawled Routes (${report.routesAudited.length})</h2>
          <table class="audit-table">
            <thead><tr><th>Route</th><th>Score / Grade</th><th>Coverage</th><th>Findings (P0/P1/P2)</th><th>Clicks</th><th>Elapsed</th></tr></thead>
            <tbody>
              ${report.routesAudited
                .map((r) => {
                  const rIncomplete = r.coverageStatus === 'incomplete' || r.score === null;
                  const scoreBadge = rIncomplete
                    ? `<span class="route-badge badge-warn">INCOMPLETE</span>`
                    : `<span class="route-badge ${r.score! >= 85 ? 'badge-ok' : r.score! >= 60 ? 'badge-warn' : 'badge-bad'}">${r.score}/100 · ${escapeHtml(r.grade ?? '—')}</span>`;
                  const covClass = r.coverageStatus === 'complete' ? 'cov-ok' : 'cov-warn';
                  return `<tr>
                    <td><code title="${escapeHtml(r.url)}">${escapeHtml(r.route)}</code></td>
                    <td>${scoreBadge}</td>
                    <td><span class="cov-tag ${covClass}">${escapeHtml(r.coverageStatus)}</span></td>
                    <td>${r.findingsCount} <span class="muted">(${r.p0}/${r.p1}/${r.p2})</span></td>
                    <td>${r.clicksExecuted}</td>
                    <td>${Math.round(r.elapsedMs)}ms <span class="muted">(${(r.elapsedMs / 1000).toFixed(1)}s)</span></td>
                  </tr>`;
                })
                .join('')}
            </tbody>
          </table>
        </section>`
      : '';

  const writeLedgerHtml =
    report.writeAttempts && report.writeAttempts.length > 0
      ? (() => {
          const hasAllowed = report.writeAttempts.some((w) => w.disposition === 'allowed');
          return `<section class="audit-section" aria-label="Network write guard ledger">
            <h2>Network Write Guard Ledger (${report.writeAttempts.length})</h2>
            <p class="muted">${
              hasAllowed
                ? 'Mutating HTTP requests observed during this run (--allow-writes enabled for allowed entries).'
                : 'All mutating same-origin requests were intercepted at the wire — 0 real server mutations occurred.'
            }</p>
            <table class="audit-table">
              <thead><tr><th>Method</th><th>Path</th><th>Count</th><th>Disposition</th></tr></thead>
              <tbody>
                ${report.writeAttempts
                  .map((w) => {
                    const dispClass =
                      w.disposition === 'allowed'
                        ? 'disp-allowed'
                        : w.disposition === 'stubbed-200'
                          ? 'disp-stubbed'
                          : 'disp-held';
                    return `<tr>
                      <td><code>${escapeHtml(String(w.method ?? '').toUpperCase())}</code></td>
                      <td><code title="${escapeHtml(w.url)}">${escapeHtml(w.path)}</code></td>
                      <td>${w.count}</td>
                      <td><span class="disp-tag ${dispClass}">${escapeHtml(w.disposition)}</span></td>
                    </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </section>`;
        })()
      : '';

  const jsCoverageTileHtml = report.jsCoverage?.enabled
    ? `<div class="stat-tile"><div class="stat-k">JS Coverage</div><div class="stat-v" style="color:var(--p2)">${escapeHtml(
        (Number.isFinite(report.jsCoverage.coveragePct) ? report.jsCoverage.coveragePct : 0).toFixed(1),
      )}%</div><div class="stat-sub">${report.jsCoverage.functionsExecuted}/${report.jsCoverage.totalFunctions} fns · ${report.jsCoverage.scriptsTracked} scripts</div></div>`
    : '';

  const isolationNoteHtml = report.isolationMode
    ? `<div class="artifact-bar">Isolation Mode: <code>${escapeHtml(report.isolationMode)}</code></div>`
    : '';

  const traceNoteHtml = report.tracePath
    ? `<div class="artifact-bar">Canonical Trace: <code>${escapeHtml(report.tracePath)}</code></div>`
    : '';

  const apngNoteHtml = report.apngPath
    ? `<div class="gif-bar">APNG Replay: <code>${escapeHtml(report.apngPath)}</code>${
        typeof report.apngFrames === 'number'
          ? ` <span class="muted">(${report.apngFrames} frame${report.apngFrames === 1 ? '' : 's'})</span>`
          : ''
      }</div>`
    : '';

  const gifNoteHtml = report.gifPath
    ? `<div class="gif-bar">Animated Recording: <code>${escapeHtml(report.gifPath)}</code>${
        typeof report.gifFrames === 'number'
          ? ` <span class="muted">(${report.gifFrames} frame${report.gifFrames === 1 ? '' : 's'})</span>`
          : ''
      }</div>`
    : '';

  const replayCmd = buildReplayCommand(report);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;">
<title>Vodr Rattle Damage Report — ${escapeHtml(report.url)} (${incomplete ? 'INCOMPLETE' : `${scorecard.score}/100`})</title>
<style>
  :root {
    --bg: #0b0d12;
    --panel: #131722;
    --panel-2: #181d2b;
    --border: #252c3f;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #f59e0b;
    --p0: #fb7185;
    --p1: #fbbf24;
    --p2: #38bdf8;
    --ok: #34d399;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: radial-gradient(circle at top right, rgba(245, 158, 11, 0.08), transparent 42%), var(--bg);
    color: var(--text);
    font-family: var(--sans);
    line-height: 1.5;
  }
  .shell {
    max-width: 1120px;
    margin: 0 auto;
    padding: 28px 20px 72px;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 24px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .brand-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 8px;
    background: rgba(245, 158, 11, 0.14);
    border: 1px solid rgba(245, 158, 11, 0.35);
    color: var(--accent);
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 800;
    letter-spacing: 0.06em;
  }
  .target-url {
    font-family: var(--mono);
    font-size: 14px;
    color: #f8fafc;
    word-break: break-all;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .btn {
    cursor: pointer;
    border: 1px solid var(--border);
    background: var(--panel-2);
    color: var(--text);
    padding: 9px 14px;
    border-radius: 10px;
    font-size: 13px;
    font-weight: 600;
    transition: transform 120ms ease, border-color 120ms ease, background 120ms ease;
  }
  .btn:hover { border-color: #475569; transform: translateY(-1px); }
  .btn-primary {
    background: linear-gradient(135deg, #f59e0b, #f97316);
    border-color: transparent;
    color: #0b0d12;
    font-weight: 800;
    box-shadow: 0 6px 20px rgba(245, 158, 11, 0.28);
  }
  .btn-primary:hover { filter: brightness(1.06); }
  .hero {
    display: grid;
    grid-template-columns: 180px 1fr;
    gap: 24px;
    padding: 24px;
    border-radius: 16px;
    background: var(--panel);
    border: 1px solid var(--border);
    margin-bottom: 22px;
    align-items: center;
  }
  @media (max-width: 720px) {
    .hero { grid-template-columns: 1fr; text-align: center; justify-items: center; }
  }
  .gauge {
    position: relative;
    width: 140px;
    height: 140px;
  }
  .gauge svg { transform: rotate(-90deg); }
  .gauge-center {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
  }
  .gauge-score {
    font-size: 34px;
    font-weight: 900;
    line-height: 1;
    color: ${scoreColor};
    font-family: var(--mono);
  }
  .gauge-grade {
    margin-top: 4px;
    font-size: 13px;
    font-weight: 800;
    letter-spacing: 0.08em;
    color: var(--muted);
    font-family: var(--mono);
  }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
    gap: 12px;
    width: 100%;
  }
  .stat-tile {
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--panel-2);
    border: 1px solid var(--border);
  }
  .stat-k {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
    font-family: var(--mono);
  }
  .stat-v {
    margin-top: 4px;
    font-size: 22px;
    font-weight: 800;
    font-family: var(--mono);
    color: #f8fafc;
  }
  .stat-sub {
    margin-top: 2px;
    font-size: 11px;
    color: var(--muted);
    font-family: var(--mono);
  }
  .replay-bar {
    margin-top: 14px;
    padding: 8px 12px;
    border-radius: 10px;
    background: #0d1018;
    border: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 12px;
    color: #cbd5e1;
    overflow-x: auto;
  }
  .artifact-bar {
    margin-top: 8px;
    padding: 7px 12px;
    border-radius: 10px;
    background: rgba(148, 163, 184, 0.08);
    border: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 12px;
    color: #cbd5e1;
    overflow-x: auto;
  }
  .artifact-bar code {
    color: #f8fafc;
    font-weight: 700;
  }
  .gif-bar {
    margin-top: 8px;
    padding: 7px 12px;
    border-radius: 10px;
    background: rgba(56, 189, 248, 0.08);
    border: 1px solid rgba(56, 189, 248, 0.3);
    font-family: var(--mono);
    font-size: 12px;
    color: #bae6fd;
    overflow-x: auto;
  }
  .gif-bar code {
    color: #f8fafc;
    font-weight: 700;
  }
  .recheck-banner {
    margin-bottom: 22px;
    padding: 18px 20px;
    border-radius: 14px;
    background: var(--panel);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .recheck-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 10px;
    margin-bottom: 12px;
  }
  .recheck-head h2 {
    margin: 0;
    font-size: 16px;
  }
  .recheck-head code {
    font-family: var(--mono);
    color: #93c5fd;
  }
  .recheck-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .recheck-badge {
    padding: 4px 10px;
    border-radius: 8px;
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 800;
  }
  .recheck-fixed {
    background: rgba(52, 211, 153, 0.16);
    border: 1px solid rgba(52, 211, 153, 0.45);
    color: var(--ok);
  }
  .recheck-fail {
    background: rgba(251, 113, 133, 0.16);
    border: 1px solid rgba(251, 113, 133, 0.45);
    color: var(--p0);
  }
  .recheck-new {
    background: rgba(251, 191, 36, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.45);
    color: var(--p1);
  }
  .recheck-unverified {
    background: rgba(251, 191, 36, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.45);
    color: var(--p1);
  }
  .recheck-subhead {
    margin-top: 12px;
    font-family: var(--mono);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--p1);
    font-weight: 700;
  }
  .recheck-unverified-list {
    margin: 6px 0 0;
    padding-left: 18px;
    font-size: 13px;
    color: #cbd5e1;
  }
  .recheck-unverified-list li {
    margin: 6px 0;
  }
  .recheck-unverified-list code {
    font-family: var(--mono);
    color: #93c5fd;
  }
  .recheck-neutral {
    background: rgba(148, 163, 184, 0.12);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .recheck-fixed-list {
    margin: 12px 0 0;
    padding-left: 18px;
    font-size: 13px;
    color: #cbd5e1;
  }
  .recheck-fixed-list li {
    margin: 6px 0;
  }
  .recheck-fixed-list code {
    font-family: var(--mono);
    color: #93c5fd;
  }
  .recheck-item-title {
    color: #f8fafc;
    font-weight: 600;
  }
  .routes-section {
    margin-top: 0;
    margin-bottom: 22px;
  }
  .route-pill {
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.35);
    color: #7dd3fc;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
  }
  .route-badge, .cov-tag, .disp-tag {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 6px;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
  }
  .badge-ok, .cov-ok, .disp-held {
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.4);
    color: var(--ok);
  }
  .badge-warn, .cov-warn, .disp-allowed {
    background: rgba(251, 191, 36, 0.14);
    border: 1px solid rgba(251, 191, 36, 0.4);
    color: var(--p1);
  }
  .badge-bad {
    background: rgba(251, 113, 133, 0.14);
    border: 1px solid rgba(251, 113, 133, 0.4);
    color: var(--p0);
  }
  .disp-stubbed {
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.4);
    color: var(--p2);
  }
  .prompt-drawer {
    display: none;
    margin-bottom: 22px;
    padding: 16px;
    border-radius: 14px;
    background: #0d1018;
    border: 1px solid rgba(245, 158, 11, 0.4);
  }
  .prompt-drawer.open { display: block; }
  .prompt-drawer pre {
    margin: 8px 0 0;
    white-space: pre-wrap;
    font-family: var(--mono);
    font-size: 12px;
    color: #e2e8f0;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 16px;
  }
  .filter-pill {
    cursor: pointer;
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--panel);
    color: var(--muted);
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 700;
  }
  .filter-pill.active {
    background: rgba(245, 158, 11, 0.16);
    border-color: var(--accent);
    color: #fef3c7;
  }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 14px;
    margin-bottom: 14px;
    overflow: hidden;
  }
  .card.hidden { display: none; }
  .card-head {
    cursor: pointer;
    list-style: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
    padding: 14px 18px;
    background: var(--panel-2);
    user-select: none;
  }
  .card-head::-webkit-details-marker { display: none; }
  .sev-pill {
    padding: 2px 8px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--sev) 18%, transparent);
    border: 1px solid var(--sev);
    color: var(--sev);
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 800;
  }
  .kind-pill {
    padding: 2px 8px;
    border-radius: 6px;
    background: rgba(148, 163, 184, 0.12);
    color: #cbd5e1;
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
  }
  .card-title {
    font-weight: 700;
    font-size: 15px;
    color: #f8fafc;
    flex: 1;
    min-width: 180px;
  }
  .vp-pill {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--muted);
  }
  .card-body {
    padding: 16px 18px 18px;
    border-top: 1px solid var(--border);
  }
  .summary {
    margin: 0 0 12px;
    color: #e2e8f0;
    font-size: 14px;
  }
  .meta-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 10px;
  }
  .meta-chip {
    padding: 4px 9px;
    border-radius: 8px;
    background: #0e121c;
    border: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
  }
  .meta-chip code {
    color: #93c5fd;
    font-family: var(--mono);
  }
  .repro {
    font-size: 13px;
    color: #cbd5e1;
    margin-bottom: 12px;
  }
  .causal-box {
    margin: 12px 0;
    padding: 12px 14px;
    border-radius: 10px;
    background: rgba(251, 113, 133, 0.08);
    border: 1px solid rgba(251, 113, 133, 0.35);
  }
  .section-label {
    font-family: var(--mono);
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: #fda4af;
    font-weight: 800;
    margin-bottom: 6px;
  }
  .causal-list {
    margin: 0;
    padding-left: 18px;
    font-family: var(--mono);
    font-size: 12px;
    color: #ffe4e6;
  }
  .causal-list li { margin: 4px 0; }
  .evidence-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 8px;
    margin: 12px 0;
  }
  .ev-item {
    padding: 8px 10px;
    border-radius: 8px;
    background: #0d1018;
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .ev-k {
    font-family: var(--mono);
    font-size: 10px;
    text-transform: uppercase;
    color: var(--muted);
  }
  .ev-v {
    font-family: var(--mono);
    font-size: 12px;
    color: #e2e8f0;
    word-break: break-word;
  }
  .shot-wrap {
    margin-top: 12px;
    padding: 10px;
    border-radius: 10px;
    background: #07090d;
    border: 1px solid var(--border);
    display: inline-block;
    max-width: 100%;
  }
  .shot {
    display: block;
    max-width: 100%;
    max-height: 360px;
    border-radius: 6px;
    cursor: zoom-in;
  }
  .audit-section {
    margin-top: 32px;
    padding: 20px;
    border-radius: 14px;
    background: var(--panel);
    border: 1px solid var(--border);
  }
  .audit-section h2 {
    margin: 0 0 12px;
    font-size: 16px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .audit-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  .audit-table th, .audit-table td {
    text-align: left;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
  }
  .audit-table th {
    font-family: var(--mono);
    font-size: 11px;
    text-transform: uppercase;
    color: var(--muted);
  }
  .audit-table code {
    font-family: var(--mono);
    color: #93c5fd;
  }
  .safe-tag {
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.4);
    color: var(--ok);
    font-family: var(--mono);
    font-size: 11px;
  }
  .empty-pass {
    padding: 36px 24px;
    text-align: center;
    border-radius: 14px;
    background: rgba(52, 211, 153, 0.08);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .empty-badge {
    display: inline-block;
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(52, 211, 153, 0.2);
    color: var(--ok);
    font-family: var(--mono);
    font-weight: 800;
    font-size: 13px;
    margin-bottom: 10px;
  }
  .muted { color: var(--muted); font-size: 13px; }
  .lightbox {
    position: fixed;
    inset: 0;
    background: rgba(5, 7, 11, 0.88);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 24px;
    z-index: 9999;
    cursor: zoom-out;
  }
  .lightbox.open { display: flex; }
  .lightbox img { max-width: 95vw; max-height: 92vh; border-radius: 10px; box-shadow: 0 20px 60px rgba(0,0,0,0.7); }
  footer {
    margin-top: 36px;
    text-align: center;
    color: var(--muted);
    font-size: 12px;
    font-family: var(--mono);
  }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <span class="brand-badge">VODR RATTLE · ${escapeHtml(persona.label)}</span>
      <span class="target-url">${escapeHtml(report.url)}</span>
    </div>
    <div class="actions">
      <button type="button" class="btn" id="toggle-prompt-btn">View Fix Prompt</button>
      <button type="button" class="btn btn-primary" id="copy-prompt-btn">Copy Agent Fix Prompt</button>
      <span id="copy-prompt-status" role="status" aria-live="polite"></span>
    </div>
  </header>

  <section class="hero">
    <div class="gauge" aria-label="${incomplete ? 'Coverage incomplete; no survival score' : `Survival Score ${scorecard.score} out of 100`}">
      <svg width="140" height="140" viewBox="0 0 140 140">
        <circle cx="70" cy="70" r="${radius}" fill="none" stroke="#1f2738" stroke-width="12" />
        <circle cx="70" cy="70" r="${radius}" fill="none" stroke="${scoreColor}" stroke-width="12"
          stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" />
      </svg>
      <div class="gauge-center">
        <div class="gauge-score">${incomplete ? '—' : scorecard.score}</div>
        <div class="gauge-grade">${incomplete ? 'INCOMPLETE' : `GRADE ${escapeHtml(scorecard.grade!)}`}</div>
      </div>
    </div>
    <div>
      <div class="stats-grid">
        <div class="stat-tile"><div class="stat-k">P0 Critical</div><div class="stat-v" style="color:var(--p0)">${scorecard.counts.p0}</div></div>
        <div class="stat-tile"><div class="stat-k">P1 High</div><div class="stat-v" style="color:var(--p1)">${scorecard.counts.p1}</div></div>
        <div class="stat-tile"><div class="stat-k">P2 Medium</div><div class="stat-v" style="color:var(--p2)">${scorecard.counts.p2}</div></div>
        <div class="stat-tile"><div class="stat-k">Elapsed</div><div class="stat-v">${(stats.elapsedMs / 1000).toFixed(1)}s</div></div>
        <div class="stat-tile"><div class="stat-k">Clicks</div><div class="stat-v">${stats.clicksExecuted}</div></div>
        <div class="stat-tile"><div class="stat-k">Safe-Skipped</div><div class="stat-v" style="color:var(--ok)">${stats.skippedSafeCount}</div></div>
        ${jsCoverageTileHtml}
      </div>
      <div class="replay-bar">Replay: ${escapeHtml(replayCmd)}</div>
      ${isolationNoteHtml}
      ${traceNoteHtml}
      ${apngNoteHtml}
      ${gifNoteHtml}
    </div>
  </section>

  ${recheckHtml}

  <section class="prompt-drawer" id="prompt-drawer">
    <div class="section-label" style="color:#fbbf24">Agent Repair Brief (Ready for Claude Code / Codex / Cursor)</div>
    <pre id="agent-prompt-text">${escapeHtml(promptText)}</pre>
  </section>

  ${routesHtml}

  <nav class="filters" aria-label="Filter findings by severity">
    <button type="button" class="filter-pill active" data-filter="ALL">All (${scorecard.counts.total})</button>
    <button type="button" class="filter-pill" data-filter="P0">P0 Critical (${scorecard.counts.p0})</button>
    <button type="button" class="filter-pill" data-filter="P1">P1 High (${scorecard.counts.p1})</button>
    <button type="button" class="filter-pill" data-filter="P2">P2 Medium (${scorecard.counts.p2})</button>
  </nav>

  <main id="findings-list">
    ${findingsHtml}
  </main>

  ${browserMatrixHtml}

  ${blockedHtml}

  ${unsureHtml}

  ${writeLedgerHtml}

  <section class="audit-section">
    <h2>Destructive-Click Safety Guard Audit (${report.skippedSafe.length})</h2>
    ${skippedHtml}
  </section>

  <footer>
    Generated by Vodr Rattle v${escapeHtml(report.version)} · ${escapeHtml(report.timestamp)} · Seed ${report.seed} · $0 LLM tokens
  </footer>
</div>

<div class="lightbox" id="lightbox"><img id="lightbox-img" alt="Zoomed evidence" /></div>

<script>
(() => {
  const promptText = document.getElementById('agent-prompt-text').textContent || '';
  const copyBtn = document.getElementById('copy-prompt-btn');
  const toggleBtn = document.getElementById('toggle-prompt-btn');
  const drawer = document.getElementById('prompt-drawer');

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let copied = false;
    try { copied = document.execCommand('copy') === true; } catch {}
    ta.remove();
    return copied;
  }

  copyBtn.addEventListener('click', async () => {
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(promptText);
        copied = true;
      } else {
        copied = fallbackCopy(promptText);
      }
    } catch {
      copied = fallbackCopy(promptText);
    }
    const prev = copyBtn.textContent;
    copyBtn.textContent = copied ? 'Copied Fix Prompt!' : 'Copy failed — view prompt';
    document.getElementById('copy-prompt-status').textContent = copied
      ? 'Fix prompt copied to clipboard.'
      : 'Copy failed. The fix prompt is open below for manual selection.';
    if (!copied) {
      drawer.classList.add('open');
      toggleBtn.textContent = 'Hide Fix Prompt';
    }
    setTimeout(() => { copyBtn.textContent = prev; }, 1800);
  });

  toggleBtn.addEventListener('click', () => {
    const open = drawer.classList.toggle('open');
    toggleBtn.textContent = open ? 'Hide Fix Prompt' : 'View Fix Prompt';
  });

  const pills = Array.from(document.querySelectorAll('.filter-pill'));
  const cards = Array.from(document.querySelectorAll('.card'));
  for (const pill of pills) {
    pill.addEventListener('click', () => {
      for (const p of pills) p.classList.remove('active');
      pill.classList.add('active');
      const filter = pill.getAttribute('data-filter');
      for (const card of cards) {
        const show = filter === 'ALL' || card.getAttribute('data-severity') === filter;
        card.classList.toggle('hidden', !show);
      }
    });
  }

  const lightbox = document.getElementById('lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  document.addEventListener('click', (ev) => {
    const target = ev.target;
    if (target && target.matches && target.matches('img[data-zoom]')) {
      lightboxImg.src = target.src;
      lightbox.classList.add('open');
    }
  });
  lightbox.addEventListener('click', () => lightbox.classList.remove('open'));
})();
</script>
</body>
</html>`;
}
