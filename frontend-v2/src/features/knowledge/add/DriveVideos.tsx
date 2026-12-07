'use client';

import { useTranslations } from 'next-intl';
import { Folder } from 'lucide-react';
import { useEffect, useState, useTransition } from 'react';

import {
  FOLDER,
  readDriveFiles,
  readDriveVideos,
  refreshDriveVideos,
  saveDriveVideosFolder,
  type DriveFile,
  type DriveVideos as Videos,
} from './sources';
import styles from './AddKnowledge.module.css';
import { VideoCards } from './VideoCards';
import { SkeletonRows } from '@/design-system/primitives/skeleton/Skeleton';

/** WhatsApp's own limit: a bigger video goes as a link (ai 63cfd734b). */
const WHATSAPP_VIDEO_BYTES = 16 * 1024 * 1024;

/**
 * Video v2 (06.12, ai 6ab4785d4): when the server sends `cards`, each video is a card the business fills
 * (VideoCards); a server before v2 sends none and the v1 list below is drawn as it was.
 *
 * Product videos (2026-12-02, Omer, first customer The Amazonas): ONE folder in this Drive whose videos are named
 * exactly as the products are named on the site. When a customer asks about one of them, the AI employee sends the
 * video. Picking browses folders only; each video then shows the product it is sent for, or that none (with the
 * closest name on the site, to rename it to) or several products share its name. Matching is exact on purpose.
 */
export function DriveVideos({ intId }: { readonly intId: string }) {
  const t = useTranslations('knowledge.addSheet.sources.videos');
  const [view, setView] = useState<Videos | 'absent' | null | 'loading'>('loading');
  const [picking, setPicking] = useState(false);
  const [path, setPath] = useState<readonly DriveFile[]>([]);
  const [folders, setFolders] = useState<readonly DriveFile[] | null | 'loading'>('loading');
  const [problem, setProblem] = useState<'save' | 'refresh' | null>(null);
  const [isPending, startTransition] = useTransition();
  const here = path.at(-1);

  useEffect(() => {
    let live = true;
    void readDriveVideos(intId).then((v) => {
      if (live) setView(v);
    });
    return () => {
      live = false;
    };
  }, [intId]);

  useEffect(() => {
    if (!picking) return;
    let live = true;
    void readDriveFiles(intId, here?.id).then((f) => {
      if (live) setFolders(f === null ? null : f.filter((x) => x.mimeType === FOLDER));
    });
    return () => {
      live = false;
    };
  }, [picking, intId, here?.id]);

  const save = (folder: { id: string; name: string } | null) =>
    startTransition(async () => {
      setProblem(null);
      const next = await saveDriveVideosFolder(intId, folder);
      if (next) {
        setView(next);
        setPicking(false);
        setPath([]);
      } else setProblem('save');
    });
  const refresh = () =>
    startTransition(async () => {
      setProblem(null);
      const next = await refreshDriveVideos(intId);
      if (next) setView(next);
      else setProblem('refresh');
    });

  // The server has no videos route yet: offer nothing that cannot work.
  if (view === 'loading' || view === 'absent') return null;
  if (view === null) {
    return (
      <div data-testid={`drive-videos-${intId}`}>
        <p className={styles.sourceSection}>{t('title')}</p>
        <p className={styles.problem} data-testid="drive-videos-unread">
          {t('unread')}
        </p>
      </div>
    );
  }
  const files = view?.files ?? [];
  // v2's cards; `null` (or absent) from a server before v2: the v1 list.
  const cards = view.cards ?? null;
  const matched = files.filter((f) => f.productId !== null).length;

  return (
    <div data-testid={`drive-videos-${intId}`}>
      <p className={styles.sourceSection}>{t('title')}</p>
      <p className={styles.sourceMeta}>{cards === null ? t('explain') : t('cards.explain')}</p>
      {problem ? (
        <p className={styles.problem} role="alert" data-testid="drive-videos-problem">
          {t(`problem.${problem}`)}
        </p>
      ) : null}

      {view?.folderId && !picking ? (
        <>
          <p className={styles.sourceMeta} data-testid="drive-videos-folder">
            <Folder size={14} aria-hidden="true" className={styles.folderMark} />
            {view.folderName ?? view.folderId}
            {cards === null ? (
              <>
                {' · '}
                {t('matched', { matched, total: files.length })}
              </>
            ) : null}
          </p>
          {view.error ? <p className={styles.problem}>{t('readFailed')}</p> : null}
          {cards !== null ? (
            cards.length === 0 ? (
              <p className={styles.sourceMeta}>{t('empty')}</p>
            ) : (
              <VideoCards intId={intId} cards={cards} />
            )
          ) : files.length === 0 ? (
            <p className={styles.sourceMeta}>{t('empty')}</p>
          ) : (
            <ul className={styles.sourceList} data-testid="drive-videos-files">
              {files.map((f) => (
                <li
                  key={f.fileId}
                  data-testid={`drive-video-${f.fileId}`}
                  data-matched={f.productId ? '1' : '0'}
                >
                  <bdi>{f.name}</bdi>
                  <span className={styles.sourceMeta}>
                    {f.productId ? (
                      <>
                        {t('sentFor')} <bdi>{f.productTitle}</bdi>
                        {f.size !== null && f.size > WHATSAPP_VIDEO_BYTES
                          ? ` ${t('bigLink')}`
                          : null}
                      </>
                    ) : f.why === 'several' ? (
                      t('several')
                    ) : (
                      <>
                        {t('none')}
                        {f.suggestion ? (
                          <>
                            {' '}
                            {t('closest')} <bdi>{f.suggestion}</bdi>
                          </>
                        ) : null}
                      </>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}

      {picking ? (
        <>
          <p className={styles.sourceSection} data-testid="drive-videos-browsing">
            {here?.name ?? t('root')}
          </p>
          {path.length > 0 ? (
            <button
              type="button"
              className={styles.sourceBack}
              onClick={() => {
                setFolders('loading');
                setPath(path.slice(0, -1));
              }}
            >
              ‹ {path.length > 1 ? path.at(-2)!.name : t('root')}
            </button>
          ) : null}
          {folders === 'loading' ? (
            <SkeletonRows
              label={t('loading')}
              rows={3}
              height={36}
              testid="drive-videos-skeleton"
            />
          ) : folders === null ? (
            <p className={styles.problem}>{t('foldersUnread')}</p>
          ) : folders.length === 0 ? (
            <p className={styles.sourceMeta}>{t('noFolders')}</p>
          ) : (
            <ul className={styles.sourceList} data-testid="drive-videos-folders">
              {folders.map((f) => (
                <li key={f.id}>
                  <button
                    type="button"
                    className={styles.sourceOpen}
                    data-testid={`drive-videos-open-${f.id}`}
                    onClick={() => {
                      setFolders('loading');
                      setPath([...path, f]);
                    }}
                  >
                    <Folder size={14} aria-hidden="true" className={styles.folderMark} />
                    {f.name}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className={styles.sourceActions}>
            <button
              type="button"
              className={styles.sourceBtnPrimary}
              disabled={isPending || !here}
              data-testid="drive-videos-use"
              onClick={() => here && save({ id: here.id, name: here.name })}
            >
              {t('use')}
            </button>
            <button
              type="button"
              className={styles.sourceBtn}
              disabled={isPending}
              onClick={() => setPicking(false)}
            >
              {t('cancel')}
            </button>
          </div>
        </>
      ) : (
        <div className={styles.sourceActions}>
          <button
            type="button"
            className={styles.sourceBtn}
            disabled={isPending}
            data-testid="drive-videos-choose"
            onClick={() => {
              setFolders('loading');
              setPath([]);
              setPicking(true);
            }}
          >
            {view?.folderId ? t('change') : t('choose')}
          </button>
          {view?.folderId ? (
            <>
              <button
                type="button"
                className={styles.sourceBtn}
                disabled={isPending}
                data-testid="drive-videos-refresh"
                onClick={refresh}
              >
                {t('refresh')}
              </button>
              <button
                type="button"
                className={styles.sourceBtn}
                disabled={isPending}
                data-testid="drive-videos-remove"
                onClick={() => save(null)}
              >
                {t('remove')}
              </button>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
