/**
 * A Messenger / Instagram customer's name, handle and profile picture link from the Graph API (moved out of
 * incoming.worker 2026-12-09, so the avatar backfill reads profiles the same way). Never throws.
 */
import axios from "axios";
import { metaGraphBaseUrl } from "@chatcenter/shared";

const FB_API_URL = metaGraphBaseUrl(process.env.FACEBOOK_API_URL);
const IG_API_URL = process.env.INSTAGRAM_API_URL || "https://graph.instagram.com";

export async function fetchMetaProfile(senderId: string, accessToken: string, channel: string, pageId?: string, igLogin?: boolean): Promise<{ name: string | null; username: string | null; avatarUrl: string | null; errorCode?: number | null }> {
  let name: string | null = null;
  // Instagram's handle, kept apart from the name (2026-10-11): it is how the
  // customer is shown when they have no name, and it was being dropped.
  let username: string | null = null;
  let avatarUrl: string | null = null;
  // The direct read's Graph error code, for a caller that paces itself (the avatar backfill backs off on 4/17/32/613).
  let errorCode: number | null = null;

  // Try direct profile lookup first
  try {
    // Both answer "profile_pic" for a scoped id (IGSID, PSID). Messenger's PSID has no "picture" field: asking for it
    // failed the whole read, and no Messenger customer ever had a photo (2026-12-09, prod 0 of 7). The name and the
    // picture need Meta's Business Asset User Profile Access feature.
    const fields = channel === "INSTAGRAM"
      ? "name,username,profile_pic"
      : "first_name,last_name,name,profile_pic";
    // Instagram-Login accounts hold an IG-user token that only works against
    // graph.instagram.com; everything else (Messenger, legacy IG page tokens)
    // uses graph.facebook.com.
    const base = channel === "INSTAGRAM" && igLogin ? IG_API_URL : FB_API_URL;
    const res = await axios.get(`${base}/${senderId}`, {
      params: { fields, access_token: accessToken },
    });
    if (channel === "INSTAGRAM") {
      username = typeof res.data.username === "string" && res.data.username ? res.data.username : null;
      name = res.data.name || (username ? `@${username}` : null);
      avatarUrl = res.data.profile_pic || null;
    } else {
      const { first_name, last_name, name: fullName, profile_pic } = res.data;
      if (first_name || last_name) name = [first_name, last_name].filter(Boolean).join(" ");
      else if (fullName) name = fullName;
      avatarUrl = typeof profile_pic === "string" && profile_pic ? profile_pic : null;
    }
  } catch (err: any) {
    errorCode = typeof err?.response?.data?.error?.code === "number" ? err.response.data.error.code : null;
    // No customer id in the line (2026-12-09).
    console.warn(`[PROFILE] Direct lookup failed (${channel}): code=${errorCode ?? "-"} ${String(err.response?.data?.error?.message || err.message).slice(0, 160)}`);
  }

  // Fallback for Messenger: use Conversations API to get participant name
  if (!name && channel === "MESSENGER" && pageId) {
    try {
      const res = await axios.get(`${FB_API_URL}/${pageId}/conversations`, {
        params: {
          platform: "messenger",
          user_id: senderId,
          fields: "participants",
          access_token: accessToken,
        },
      });
      const participants = res.data?.data?.[0]?.participants?.data || [];
      const sender = participants.find((p: any) => p.id === senderId);
      if (sender?.name) {
        console.log(`[PROFILE] Messenger name via conversations API`);
        name = sender.name;
      }
    } catch (convErr: any) {
      console.warn(`[PROFILE] Conversations API fallback failed:`, convErr.response?.data?.error?.message || convErr.message);
    }
  }

  return { name, username, avatarUrl, errorCode };
}
