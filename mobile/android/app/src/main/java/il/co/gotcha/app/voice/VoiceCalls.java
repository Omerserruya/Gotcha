package il.co.gotcha.app.voice;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import com.twilio.voice.Call;
import com.twilio.voice.CallException;
import com.twilio.voice.CallInvite;
import com.twilio.voice.CancelledCallInvite;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/**
 * ★ The app's incoming calls (Omer, 13.12: "פלואו מלא כולל ההתראות שיחת טלפון").
 *
 * One place holds what is ringing (Twilio CallInvites, by CallSid) and the one
 * call that is live. Everything else reports here: the FCM service when a push
 * brings an invite or cancels one, the ConnectionService and the notification
 * when the person answers or declines, the plugin when the page asks. The page
 * hears it all through {@link Sink} (GotchaVoicePlugin), when it is up.
 *
 * Contract (Backend-Team, voice-copilot, dev/1211 96be52866):
 *   - the ring is client:mobile_<userId>, with customParameters sessionId,
 *     conversationId, customerName (may be absent), lineName;
 *   - answering is invite.accept() only; the server claims the call when the
 *     leg connects, and hangs the leg up at once if someone else had it;
 *   - declining is invite.reject(): only this ring stops;
 *   - another answer, a hang-up or the 60s cap arrive as a cancelled invite.
 */
public final class VoiceCalls {

    /** What the page is told. Null while no page listens (the app was closed). */
    public interface Sink {
        void emit(String event, JSObject data);
    }

    /** A leg that drops within this long of connecting was taken by someone else. */
    static final long ANSWERED_ELSEWHERE_MS = 3000;

    private static final String PREFS = "gotcha_voice";
    private static final String DEVICE_ID = "device_id";

    private static final Map<String, CallInvite> ringing = new LinkedHashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());
    @Nullable private static Sink sink;
    @Nullable private static Call call;
    @Nullable private static CallInvite callInvite;
    private static long connectedAt;
    private static boolean connected;

    private VoiceCalls() {}

    public static synchronized void setSink(@Nullable Sink next) {
        sink = next;
    }

    /** A stable id for this install (the devices route's deviceId), never the push token. */
    public static synchronized String deviceId(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String id = prefs.getString(DEVICE_ID, null);
        if (id == null) {
            id = "android:" + UUID.randomUUID();
            prefs.edit().putString(DEVICE_ID, id).apply();
        }
        return id;
    }

    // ── From the push ────────────────────────────────────────────────────

    static void onInvite(Context context, CallInvite invite) {
        synchronized (VoiceCalls.class) {
            if (call != null) {
                // One call at a time: a second ring while on a call is declined for this phone only.
                invite.reject(context);
                return;
            }
            ringing.put(invite.getCallSid(), invite);
        }
        emit("callInvite", describe(invite));
        Ringer.ring(context, invite);
    }

    static void onCancelled(Context context, CancelledCallInvite cancelled) {
        String sid = cancelled.getCallSid();
        synchronized (VoiceCalls.class) {
            ringing.remove(sid);
        }
        Ringer.stop(context, sid);
        JSObject data = new JSObject();
        data.put("callSid", sid);
        emit("callCancelled", data);
    }

    // ── From the person (notification, Telecom, or the page) ─────────────

    /** Answer. False when there is nothing ringing under that sid any more. */
    public static boolean accept(Context context, String callSid) {
        CallInvite invite;
        synchronized (VoiceCalls.class) {
            invite = ringing.remove(callSid);
            if (invite == null || call != null) return false;
            callInvite = invite;
            connected = false;
            connectedAt = 0;
        }
        Ringer.answered(context, callSid);
        CallService.start(context, invite);
        Call next = invite.accept(context.getApplicationContext(), listener(context.getApplicationContext()));
        synchronized (VoiceCalls.class) {
            call = next;
        }
        emit("callAccepted", describe(invite));
        return true;
    }

    public static void reject(Context context, String callSid) {
        CallInvite invite;
        synchronized (VoiceCalls.class) {
            invite = ringing.remove(callSid);
        }
        Ringer.stop(context, callSid);
        if (invite != null) invite.reject(context.getApplicationContext());
        JSObject data = new JSObject();
        data.put("callSid", callSid);
        emit("callRejected", data);
    }

    public static void hangup() {
        Call live;
        synchronized (VoiceCalls.class) {
            live = call;
        }
        if (live != null) live.disconnect();
    }

    public static boolean setMuted(boolean muted) {
        Call live;
        synchronized (VoiceCalls.class) {
            live = call;
        }
        if (live == null) return false;
        live.mute(muted);
        return true;
    }

    /** What is ringing and what is live, for a page that opens mid-ring or mid-call. */
    public static synchronized JSObject state() {
        JSObject out = new JSObject();
        com.getcapacitor.JSArray invites = new com.getcapacitor.JSArray();
        for (CallInvite invite : ringing.values()) invites.put(describe(invite));
        out.put("ringing", invites);
        if (call != null && callInvite != null) {
            JSObject live = describe(callInvite);
            live.put("state", connected ? "connected" : "connecting");
            live.put("muted", call.isMuted());
            live.put("connectedAt", connected ? connectedAt : null);
            out.put("call", live);
        }
        return out;
    }

    @Nullable
    static synchronized CallInvite invite(String callSid) {
        return ringing.get(callSid);
    }

    // ── The live leg ─────────────────────────────────────────────────────

    private static Call.Listener listener(Context context) {
        return new Call.Listener() {
            @Override
            public void onConnectFailure(Call failed, CallException error) {
                end(context, "failed", error);
            }

            @Override
            public void onRinging(Call ringingCall) {}

            @Override
            public void onConnected(Call live) {
                synchronized (VoiceCalls.class) {
                    connected = true;
                    connectedAt = System.currentTimeMillis();
                }
                Ringer.connected(context);
                JSObject data = describe(callInvite);
                data.put("connectedAt", connectedAt);
                emit("callConnected", data);
            }

            @Override
            public void onReconnecting(Call live, CallException error) {}

            @Override
            public void onReconnected(Call live) {}

            @Override
            public void onDisconnected(Call ended, @Nullable CallException error) {
                boolean elsewhere;
                synchronized (VoiceCalls.class) {
                    elsewhere = connected && System.currentTimeMillis() - connectedAt < ANSWERED_ELSEWHERE_MS;
                }
                end(context, elsewhere ? "answeredElsewhere" : error != null ? "failed" : "ended", error);
            }

            @Override
            public void onCallQualityWarningsChanged(Call live, java.util.Set<Call.CallQualityWarning> current, java.util.Set<Call.CallQualityWarning> previous) {}
        };
    }

    private static void end(Context context, String reason, @Nullable CallException error) {
        CallInvite ended;
        synchronized (VoiceCalls.class) {
            ended = callInvite;
            call = null;
            callInvite = null;
            connected = false;
        }
        CallService.stop(context);
        Ringer.ended(context);
        JSObject data = ended != null ? describe(ended) : new JSObject();
        data.put("reason", reason);
        if (error != null) data.put("code", error.getErrorCode());
        emit("callEnded", data);
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    static JSObject describe(@Nullable CallInvite invite) {
        JSObject out = new JSObject();
        if (invite == null) return out;
        out.put("callSid", invite.getCallSid());
        out.put("from", invite.getFrom());
        Map<String, String> params = invite.getCustomParameters();
        JSObject p = new JSObject();
        for (Map.Entry<String, String> e : params.entrySet()) p.put(e.getKey(), e.getValue());
        out.put("params", p);
        return out;
    }

    /** The name the ring shows: the customer's, else the number, else the line. */
    static String callerLabel(CallInvite invite) {
        Map<String, String> params = invite.getCustomParameters();
        String name = params.get("customerName");
        if (name != null && !name.trim().isEmpty()) return name.trim();
        String from = invite.getFrom();
        if (from != null && !from.isEmpty()) return from.replaceFirst("^client:", "");
        String line = params.get("lineName");
        return line != null ? line : "GOTCHA";
    }

    private static void emit(String event, JSObject data) {
        main.post(() -> {
            Sink target;
            synchronized (VoiceCalls.class) {
                target = sink;
            }
            if (target != null) target.emit(event, data);
        });
    }

    static boolean telecomAvailable() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O;
    }
}
