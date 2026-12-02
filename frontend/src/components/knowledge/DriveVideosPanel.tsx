"use client";

/**
 * Videos per product (2026-12-02, Omer, first customer The Amazonas): the business picks ONE Google Drive folder whose
 * video files are named as its products are named on the site. When a customer asks about one of those products, the
 * AI employee sends the video. This panel picks the folder (folders only, read-only browsing through the existing
 * Drive connection) and shows each file as matched to its product, or not, with the closest product name so the owner
 * can rename the file. Matching is exact on purpose: no guess ever sends the wrong animal's video.
 */

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { useI18n } from "@/context/I18nContext";
import { getDriveFiles, getDriveVideos, setDriveVideosFolder, refreshDriveVideos, type DriveVideosView } from "@/lib/api";

const FOLDER = "application/vnd.google-apps.folder";

export function DriveVideosPanel({ token, integrationId }: { token: string; integrationId: string }) {
  const { locale } = useI18n();
  const he = locale === "he";
  const [view, setView] = useState<DriveVideosView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [trail, setTrail] = useState<Array<{ id: string | undefined; name: string }>>([]);
  const [folders, setFolders] = useState<Array<{ id: string; name: string }>>([]);

  const load = useCallback(async () => {
    try { setView((await getDriveVideos(token, integrationId)).data); } catch { setError(he ? "לא הצלחנו לטעון את תיקיית הסרטונים" : "Could not load the videos folder"); }
  }, [token, integrationId, he]);
  useEffect(() => { void load(); }, [load]);

  const open = useCallback(async (id: string | undefined, name: string, next: typeof trail) => {
    setBusy(true);
    try {
      const files = (await getDriveFiles(token, integrationId, id)).data ?? [];
      setFolders(files.filter((f: any) => f.mimeType === FOLDER).map((f: any) => ({ id: String(f.id), name: String(f.name) })));
      setTrail([...next, { id, name }]);
    } catch { setError(he ? "לא הצלחנו לפתוח את התיקייה" : "Could not open the folder"); }
    finally { setBusy(false); }
  }, [token, integrationId, he]);

  const choose = async (id: string | null, name: string | null) => {
    setBusy(true); setError(null);
    try { setView((await setDriveVideosFolder(token, integrationId, id, name)).data); setPicking(false); }
    catch { setError(he ? "השמירה נכשלה, נסו שוב" : "Saving failed, please try again"); }
    finally { setBusy(false); }
  };
  const refresh = async () => {
    setBusy(true); setError(null);
    try { setView((await refreshDriveVideos(token, integrationId)).data); }
    catch { setError(he ? "הרענון נכשל, נסו שוב" : "Refresh failed, please try again"); }
    finally { setBusy(false); }
  };

  const files = view?.files ?? [];
  const matched = files.filter((f) => f.productId);
  const current = trail[trail.length - 1];

  return (
    <div className="border-t border-gray-100 px-4 py-3" dir={he ? "rtl" : "ltr"} data-testid="drive-videos-panel">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h6 className="text-sm font-medium text-gray-900">{he ? "סרטוני מוצרים" : "Product videos"}</h6>
          <p className="text-xs text-gray-500">
            {he
              ? "תיקייה אחת ב Google Drive, וכל סרטון בה נקרא בדיוק כמו המוצר באתר. כשלקוח שואל על המוצר, הבוט שולח את הסרטון."
              : "One Google Drive folder, each video named exactly as the product is named on your site. When a customer asks about that product, the bot sends the video."}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {view?.folderId && (
            <button onClick={refresh} disabled={busy} className="px-2.5 py-1.5 rounded-xl text-xs font-medium border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-50">
              {he ? "רענון" : "Refresh"}
            </button>
          )}
          <button
            onClick={() => { setPicking(true); void open(undefined, he ? "הדרייב שלי" : "My Drive", []); }}
            disabled={busy}
            className="bg-violet-50 text-violet-700 hover:bg-violet-100 px-3 py-1.5 rounded-xl text-xs font-medium disabled:opacity-50"
          >
            {view?.folderId ? (he ? "החלפת תיקייה" : "Change folder") : (he ? "בחירת תיקייה" : "Choose folder")}
          </button>
        </div>
      </div>

      {error && <p className="mt-2 text-xs text-red-600">{error}</p>}

      {picking && (
        <div className="mt-3 rounded-xl border border-gray-200 p-3">
          <div className="flex flex-wrap items-center gap-1 text-xs text-gray-500">
            {trail.map((c, i) => (
              <button key={`${c.id ?? "root"}-${i}`} className="hover:underline" onClick={() => void open(c.id, c.name, trail.slice(0, i))}>
                {c.name}{i < trail.length - 1 ? " ›" : ""}
              </button>
            ))}
          </div>
          <ul className="mt-2 max-h-56 overflow-auto divide-y divide-gray-50">
            {folders.length === 0 && !busy && <li className="py-2 text-xs text-gray-400">{he ? "אין כאן תיקיות" : "No folders here"}</li>}
            {folders.map((f) => (
              <li key={f.id}>
                <button className="w-full text-start py-1.5 text-sm text-gray-800 hover:bg-gray-50 rounded" onClick={() => void open(f.id, f.name, trail)}>📁 {f.name}</button>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center justify-end gap-2">
            <button onClick={() => setPicking(false)} className="px-2.5 py-1.5 rounded-xl text-xs text-gray-500 hover:bg-gray-50">{he ? "ביטול" : "Cancel"}</button>
            <button
              onClick={() => current?.id && void choose(current.id, current.name)}
              disabled={busy || !current?.id}
              className="px-3 py-1.5 rounded-xl text-xs font-medium bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-40"
            >
              {he ? "שימוש בתיקייה הזו" : "Use this folder"}
            </button>
          </div>
        </div>
      )}

      {view?.folderId && !picking && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500">
            <span>📁 {view.folderName || view.folderId}</span>
            <span>{he ? `${matched.length} מתוך ${files.length} סרטונים תואמים למוצר` : `${matched.length} of ${files.length} videos match a product`}</span>
            {view.syncedAt && <span>{he ? "עודכן" : "Updated"} {new Date(view.syncedAt).toLocaleString(he ? "he-IL" : "en-GB")}</span>}
            <button onClick={() => void choose(null, null)} disabled={busy} className="text-red-500 hover:underline">{he ? "הסרת התיקייה" : "Remove folder"}</button>
          </div>
          {view.error && <p className="mt-1 text-xs text-amber-700">{he ? "לא הצלחנו לקרוא את התיקייה בפעם האחרונה. הרשימה למטה היא האחרונה שנקראה." : "The last read of the folder failed. The list below is the last one read."}</p>}
          <ul className="mt-2 max-h-72 overflow-auto divide-y divide-gray-50">
            {files.map((f) => (
              <li key={f.fileId} className="py-1.5 text-xs">
                <div className="flex items-start gap-2">
                  <span className={clsx("shrink-0", f.productId ? "text-green-600" : "text-amber-600")}>{f.productId ? "✓" : "!"}</span>
                  <div className="min-w-0">
                    <bdi className="font-medium text-gray-800 break-all">{f.name}</bdi>
                    {f.productId ? (
                      <p className="text-gray-500">{he ? "נשלח כשלקוח שואל על: " : "Sent when a customer asks about: "}<bdi>{f.productTitle}</bdi></p>
                    ) : f.why === "several" ? (
                      <p className="text-amber-700">{he ? "יותר ממוצר אחד נקרא כך. כדאי לשנות את שם הקובץ לשם המלא של המוצר." : "More than one product has this name. Rename the file to the product's full name."}</p>
                    ) : (
                      <p className="text-amber-700">
                        {he ? "לא נמצא מוצר בשם הזה." : "No product has this name."}
                        {f.suggestion && <>{" "}{he ? "השם הקרוב באתר: " : "Closest name on the site: "}<bdi className="font-medium">{f.suggestion}</bdi></>}
                      </p>
                    )}
                    {f.size != null && f.size > 16 * 1024 * 1024 && f.productId && (
                      <p className="text-gray-400">{he ? "גדול מ 16MB: בוואטסאפ יישלח כקישור." : "Over 16MB: sent as a link on WhatsApp."}</p>
                    )}
                  </div>
                </div>
              </li>
            ))}
            {files.length === 0 && <li className="py-2 text-xs text-gray-400">{he ? "אין סרטונים בתיקייה הזו" : "No videos in this folder"}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
