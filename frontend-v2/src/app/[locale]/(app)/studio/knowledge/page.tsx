import { getTranslations } from 'next-intl/server';

import { webAddress, type KnowledgeSource } from '@/api/contracts/knowledge';
import {
  ADD_KNOWLEDGE_OPENER,
  isAddWay,
  KNOWLEDGE_CONNECT_FAILURES,
  type KnowledgeBaseRef,
  type KnowledgeLanding,
} from '@/features/knowledge/add/add-way';
import { AddKnowledge } from '@/features/knowledge/add/AddKnowledge';
import { DocumentActions } from '@/features/knowledge/DocumentActions';
import { editableOf } from '@/features/knowledge/document-edit';
import { DocumentDrawer, DocumentTypeLead } from '@/features/knowledge/DocumentDrawer';
import { CannedReplies } from '@/features/canned-replies/CannedReplies';
import { listCannedReplies } from '@/features/canned-replies/actions';
import { FocusSection } from '@/features/knowledge/FocusSection';
import { KnowledgeScreen } from '@/features/knowledge/KnowledgeScreen';
import { isKnowledgeKind } from '@/features/knowledge/knowledge-type';
import { searchKnowledge } from '@/features/knowledge/search-knowledge';
import { loadKnowledge } from '@/features/knowledge/load-knowledge';
import { loadKnowledgeDocument } from '@/features/knowledge/load-document';
import { LearningInKnowledge } from '@/features/learning/LearningInKnowledge';
import { loadLearningEnabled } from '@/features/learning/load-learning';
import styles from '@/features/knowledge/Knowledge.module.css';
import { ScanPanel } from '@/features/knowledge/ScanPanel';
import { loadScanRun } from '@/features/knowledge/load-scan-run';
import { loadWorkspaceFacts } from '@/features/workspace/load-workspace';
import { Link } from '@/i18n/navigation';
import { GAP_FIELDS, type JobGap } from '@/api/contracts/onboarding-v2';
import { FillMissingOnKnowledge } from '@/features/onboarding/FillMissingOnKnowledge';
import { readScan } from '@/features/onboarding/scan-actions';
import { Drawer } from '@/shell/Drawer';
import { PageContainer } from '@/shell/PageContainer';
import { NotPermitted } from '@/shell/NotPermitted';
import { pageMetadata } from '@/shell/page-metadata';

/**
 * Studio · Knowledge - screen 08.
 *
 * ── WHAT IS ABSENT, AND WHY ──
 * **No "Fresh" or "Out of date" labels, and no count of either.** `updatedAt`
 * is real, but there is **no staleness policy anywhere in the platform** - no
 * threshold, no field, no job. The screen states when each source was last
 * refreshed and leaves the verdict to the reader, who knows whether two
 * months is fine for their business.
 *
 * **No topic strength.** *"Answers confidently · 34 topics"* and *"Thin -
 * guesses sometimes · 6"* have no source at all.
 *
 * **No conflict panel yet.** The mechanism is real - `IntelligenceReview`,
 * with both values and a resolve action - and this tenant has zero rows, so
 * there is nothing to show and nothing is invented.
 *
 * ── AND WHAT IS REAL ──
 * The questions GOTCHA could not answer, with `timesAsked` and
 * `distinctAskers` kept apart - which is better than the design's single
 * *"asked 23 times"*, because one person asking twenty times and twenty
 * people asking once need different fixes.
 */
export default async function Page({
  searchParams,
}: {
  readonly searchParams?: Promise<{
    /** 08b: the Add knowledge dialog, and the way in it opens on. */
    readonly add?: string;
    readonly way?: string;
    /** The way back from Google or Atlassian (backend df9ee4cd). */
    readonly connected?: string;
    readonly error?: string;
    /** `gaps`: open on the questions GOTCHA could not answer (the assistant links here). */
    readonly section?: string;
    /** K6: one knowledge item's drawer - a document id from "Where it learns from". */
    readonly doc?: string;
    /** K1: only the items of one kind (where they came from). Anything else: all. */
    readonly kind?: string;
    /** K1: a search over titles and text. */
    readonly q?: string;
    /** "Add this page" from a gap: the page way, opened with this address. */
    readonly url?: string;
    /** `business`: Home's complete_business_details - what a PARTIAL scan could not read. */
    readonly fill?: string;
  }>;
} = {}) {
  const params = (await searchParams) ?? {};
  const kind = isKnowledgeKind(params.kind) ? params.kind : null;
  const search = params.q !== undefined ? await searchKnowledge(params.q) : null;
  const t = await getTranslations('knowledge');
  const [
    { sources, forbidden, unanswered, conflicts, everImported, importReview },
    workspace,
    scanRun,
    learningEnabled,
    canned,
  ] = await Promise.all([
    loadKnowledge(),
    loadWorkspaceFacts(),
    loadScanRun(),
    loadLearningEnabled(),
    listCannedReplies(),
  ]);
  /*
    "Scan again" (11b), moved here from Settings · Workspace (Omer,
    2026-10-11). Drawn only when the workspace read answers - the gate it had
    there - and it names the website that read gives.
  */
  const rescan = workspace ? (
    <ScanPanel
      domain={workspace.websiteDomain ?? null}
      // A rescan still running is followed from where it is (2026-10-14).
      running={scanRun?.status === 'running' ? scanRun : null}
    />
  ) : null;
  /*
    K6: the item's drawer. Its base comes from the list just read - the route
    is scoped by base AND tenant - so an id in no listed source is "not
    found" without a request. Never over the Add sheet.
  */
  const docId = params.add === '1' ? undefined : params.doc?.trim() || undefined;
  /*
    Home's to-do after a PARTIAL scan: the scan's own gaps, with their
    reasons. A job that is not PARTIAL (or no read) asks for both, never nothing.
  */
  const fillGaps: readonly JobGap[] | null = params.fill === 'business' ? await gapsToFill() : null;
  const tHome = fillGaps ? await getTranslations('home') : null;
  const docRead = docId ? await loadKnowledgeDocument(sources, docId) : null;

  /*
    08, measured: 02's header with "Add knowledge" on the right, and no
    split - the body is 02's screen body (`24px 40px 30px`, gap 16), filling
    the frame and scrolling inside it.
  */
  return (
    <PageContainer
      layout="screen"
      headerPadEnd={22}
      fill
      title={t('title')}
      // K2 (Omer, 2026-10-11): one fixed line under the title.
      description={t('subtitle')}
      actions={
        // 08b: the Add knowledge dialog over this screen.
        <Link
          href={{ pathname: '/studio/knowledge', query: { add: '1' } }}
          id={ADD_KNOWLEDGE_OPENER}
          className={styles.add}
          data-testid="add-knowledge"
          data-tour="knowledge-add"
          scroll={false}
        >
          {t('add')}
        </Link>
      }
    >
      {/*
        Both halves failed: that is a read failure, not a knowledge base with
        nothing in it, and the two must never look the same.
      */}
      {fillGaps && tHome ? (
        <section className={styles.fillBusiness} data-testid="knowledge-fill">
          <h2 className={styles.fillBusinessTitle}>
            {tHome('firstSteps.step.complete_business_details.title')}
          </h2>
          <FillMissingOnKnowledge gaps={fillGaps} />
        </section>
      ) : null}
      {/* `?section=gaps`: the unanswered questions, brought into view and focused. */}
      {params.section === 'gaps' ? <FocusSection testid="gaps-section" /> : null}
      {/* `?section=canned`: the composer's "Manage prepared replies". */}
      {params.section === 'canned' ? <FocusSection testid="canned-section" /> : null}
      {/* 13f by topic: what an import learned, waiting for a person (Omer, 2026-11-18). */}
      {importReview ? (
        <Link
          href={{
            pathname: '/settings/channels',
            query: { panel: 'whatsapp', import: importReview.importId, view: 'report' },
          }}
          prefetch={false}
          className={styles.importReview}
          data-testid="knowledge-import-review"
        >
          {t('importReview', { count: importReview.pending })}
        </Link>
      ) : null}
      {forbidden ? (
        <NotPermitted />
      ) : sources === null && unanswered === null ? (
        <p data-testid="knowledge-unavailable">{t('unavailable')}</p>
      ) : (
        <>
          {/* Daily learning is a row here, not an area of Studio (Omer 08.12). */}
          <LearningInKnowledge enabled={learningEnabled} />
          <KnowledgeScreen
            sources={sources}
            unanswered={unanswered}
            conflicts={conflicts}
            everImported={everImported}
            rescan={rescan}
            kind={kind}
            search={search}
            importReviewId={importReview?.importId ?? null}
          />
          {/* Prepared replies (night item 4): what "/" offers in a chat's composer. */}
          <CannedReplies read={canned} />
        </>
      )}
      {docRead ? (
        <Drawer
          title={
            docRead.state === 'ok' && docRead.document.title
              ? docRead.document.title
              : t('doc.title')
          }
          userTitle={docRead.state === 'ok' && docRead.document.title !== ''}
          // K8: the item's kind, by the icon its card and its row draw.
          lead={
            docRead.state === 'ok' ? <DocumentTypeLead type={docRead.document.type} /> : undefined
          }
          // Back to the list as it was filtered.
          closeHref={
            search
              ? `/studio/knowledge?q=${encodeURIComponent(search.q)}`
              : kind
                ? `/studio/knowledge?kind=${kind}`
                : '/studio/knowledge'
          }
          width={600}
          testId="knowledge-doc-drawer"
        >
          {/*
            K11: an item that was read can be edited and deleted - the foot
            under its body, and the editor in its place (DocumentActions).
          */}
          {docRead.state === 'ok' ? (
            <DocumentActions document={editableOf(docRead.document)}>
              <DocumentDrawer read={docRead} />
            </DocumentActions>
          ) : (
            <DocumentDrawer read={docRead} />
          )}
        </Drawer>
      ) : null}
      {params.add === '1' ? (
        <AddKnowledge
          initialWay={
            params.way === 'confluence' ? 'drive' : isAddWay(params.way) ? params.way : undefined
          }
          base={baseOf(sources)}
          landing={landingOf(params)}
          initialUrl={params.way === 'page' ? (webAddress(params.url) ?? undefined) : undefined}
        />
      ) : null}
    </PageContainer>
  );
}

export const generateMetadata = pageMetadata('primary.studio');

/** The newest active base (the route lists newest first); none; or unread. */
function baseOf(sources: readonly KnowledgeSource[] | null): KnowledgeBaseRef {
  if (sources === null) return 'unknown';
  const active = sources.find((source) => source.isActive);
  return active ? { id: active.id } : 'none';
}

/**
 * The way back from a Drive or Confluence connect: which, and how it ended.
 * Confluence has no card of its own - it lives on the Drive card.
 */
function landingOf(params: {
  readonly way?: string;
  readonly connected?: string;
  readonly error?: string;
}): KnowledgeLanding | null {
  const connector =
    params.way === 'drive' ? 'google_drive' : params.way === 'confluence' ? 'confluence' : null;
  if (!connector) return null;
  if (params.connected === '1') return { connector, outcome: 'connected' };
  if (!params.error) return null;
  return {
    connector,
    outcome: (KNOWLEDGE_CONNECT_FAILURES as readonly string[]).includes(params.error)
      ? (params.error as KnowledgeLanding['outcome'])
      : 'other',
  };
}

/** The latest scan's gaps when it is PARTIAL; otherwise both fields, as not found. */
async function gapsToFill(): Promise<readonly JobGap[]> {
  const read = await readScan(0);
  if (read.ok && read.job.status === 'PARTIAL' && read.job.gaps.length > 0) return read.job.gaps;
  return GAP_FIELDS.map((field) => ({ field, reason: 'not_found' as const }));
}
