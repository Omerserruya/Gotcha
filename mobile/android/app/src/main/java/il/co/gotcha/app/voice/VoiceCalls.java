package il.co.gotcha.app.voice;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.net.Uri;
import android.telecom.TelecomManager;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.twilio.voice.Call;
import com.twilio.voice.CallException;
import com.twilio.voice.CallInvite;
import com.twilio.voice.CancelledCallInvite;
import com.twilio.voice.ConnectOptions;
import com.twilio.voice.Voice;
import java.util.HashMap;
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
 *
 * ★ And the app's outgoing calls (13.12, the call screen round): the page
 *   dials through {@link #place} instead of the WebView's WebRTC, so a call
 *   lives on with the screen locked, as a Telecom call with the foreground
 *   service, the proximity sensor and the speaker. It is the same TwiML app
 *   and the same params the browser sends (To, tenantId, agentId,
 *   conversationId); the token is the app's (platform "android").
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
    /** The outgoing call, described for the page; null while the live call (if any) is incoming. */
    @Nullable private static JSObject outgoing;
    @Nullable private static String outgoingToken;
    @Nullable private static Map<String, String> outgoingParams;
    private static boolean remoteRinging;
    @Nullable private static Context app;
    @Nullable private static PowerManager.WakeLock proximity;
    private static boolean speakerOn;

    /** The Telecom connection key of the outgoing call (incoming ones are keyed by CallSid). */
    static final String OUTGOING_KEY = "outgoing";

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
        CallService.start(context, VoiceCalls.callerLabel(invite));
        app = context.getApplicationContext();
        speakerOn = false;
        holdProximity(true);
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
        boolean pending;
        Context context;
        synchronized (VoiceCalls.class) {
            live = call;
            pending = call == null && outgoing != null;
            context = app;
        }
        if (live != null) live.disconnect();
        else if (pending && context != null) end(context, "ended", null);
    }

    // ── Outgoing ─────────────────────────────────────────────────────────

    /**
     * Dial `to` through the line's TwiML app. False when a call is already
     * ringing or live (the page says "busy"). The Telecom route first, so the
     * system knows a call is on; Telecom refusing falls back to dialing direct.
     */
    public static boolean place(Context context, String accessToken, String to, Map<String, String> params, @Nullable String name) {
        Context ctx = context.getApplicationContext();
        synchronized (VoiceCalls.class) {
            if (call != null || outgoing != null || !ringing.isEmpty()) return false;
            JSObject out = new JSObject();
            out.put("direction", "outgoing");
            out.put("to", to);
            if (name != null && !name.trim().isEmpty()) out.put("name", name.trim());
            JSObject p = new JSObject();
            for (Map.Entry<String, String> e : params.entrySet()) p.put(e.getKey(), e.getValue());
            out.put("params", p);
            outgoing = out;
            outgoingToken = accessToken;
            outgoingParams = new HashMap<>(params);
            outgoingParams.put("To", to);
            remoteRinging = false;
            connected = false;
            connectedAt = 0;
            speakerOn = false;
            app = ctx;
        }
        if (telecomAvailable()) {
            try {
                TelecomManager telecom = ctx.getSystemService(TelecomManager.class);
                android.os.Bundle extras = new android.os.Bundle();
                extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, Ringer.registerAccount(ctx));
                telecom.placeCall(Uri.fromParts("tel", to, null), extras);
                return true; // GotchaConnectionService.onCreateOutgoingConnection dials.
            } catch (RuntimeException e) {
                Logger.warn("GotchaVoice", "Telecom refused the outgoing call; dialing direct: " + e.getMessage());
            }
        }
        connectOutgoing(ctx);
        return true;
    }

    /** Telecom made the connection (or there is no Telecom): dial now. */
    static void connectOutgoing(Context context) {
        String token;
        Map<String, String> params;
        String label;
        synchronized (VoiceCalls.class) {
            if (outgoing == null || outgoingToken == null || call != null) return;
            token = outgoingToken;
            params = outgoingParams;
            outgoingToken = null;
            label = outgoingLabel();
        }
        CallService.start(context, label);
        holdProximity(true);
        ConnectOptions options = new ConnectOptions.Builder(token).params(params).build();
        Call next = Voice.connect(context, options, listener(context));
        synchronized (VoiceCalls.class) {
            call = next;
        }
    }

    /** Telecom would not place it (e.g. a cellular call is on). */
    static void outgoingRefused(Context context) {
        end(context, "busy", null);
    }

    @Nullable
    static synchronized String outgoingLabel() {
        if (outgoing == null) return null;
        String name = outgoing.getString("name");
        return name != null ? name : outgoing.getString("to");
    }

    /** Keypad tones into the live call (a customer's phone menu). */
    public static boolean sendDigits(String digits) {
        Call live;
        synchronized (VoiceCalls.class) {
            live = call;
        }
        if (live == null || digits == null || !digits.matches("[0-9*#wW]+")) return false;
        live.sendDigits(digits);
        return true;
    }

    /** Speaker without Telecom (Android 7, or Telecom refused): the audio manager's own switch. */
    @SuppressWarnings("deprecation")
    static boolean speakerDirect(Context context, boolean on) {
        synchronized (VoiceCalls.class) {
            if (call == null) return false;
        }
        android.media.AudioManager audio = context.getSystemService(android.media.AudioManager.class);
        if (audio == null) return false;
        audio.setMode(android.media.AudioManager.MODE_IN_COMMUNICATION);
        audio.setSpeakerphoneOn(on);
        speakerChanged(on);
        return true;
    }

    /** Speaker on: the screen must not go dark at the ear sensor, so the sensor lets go. */
    static void speakerChanged(boolean on) {
        synchronized (VoiceCalls.class) {
            speakerOn = on;
        }
        holdProximity(!on);
    }

    /**
     * The ear sensor turns the screen off while the phone is at the ear, so a
     * cheek does not press Hang up or Mute. Held for a live call, not on speaker.
     */
    private static synchronized void holdProximity(boolean hold) {
        try {
            if (hold && !speakerOn && (call != null || outgoing != null || callInvite != null)) {
                if (proximity == null && app != null) {
                    PowerManager power = app.getSystemService(PowerManager.class);
                    if (power != null && power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
                        proximity = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "gotcha:call-proximity");
                    }
                }
                if (proximity != null && !proximity.isHeld()) proximity.acquire(4 * 60 * 60 * 1000L);
            } else if (proximity != null && proximity.isHeld()) {
                proximity.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY);
            }
        } catch (RuntimeException e) {
            Logger.warn("GotchaVoice", "Proximity sensor: " + e.getMessage());
        }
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
        if ((call != null && callInvite != null) || outgoing != null) {
            JSObject live = describeLive();
            live.put("state", connected ? "connected" : remoteRinging ? "ringing" : "connecting");
            live.put("muted", call != null && call.isMuted());
            live.put("speaker", speakerOn);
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
            public void onRinging(Call ringingCall) {
                synchronized (VoiceCalls.class) {
                    remoteRinging = true;
                }
                emit("callRinging", describeLive());
            }

            @Override
            public void onConnected(Call live) {
                synchronized (VoiceCalls.class) {
                    connected = true;
                    connectedAt = System.currentTimeMillis();
                }
                Ringer.connected(context);
                JSObject data = describeLive();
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
                    // Only an answered ring can have been taken elsewhere, never a call we placed.
                    elsewhere = outgoing == null && connected && System.currentTimeMillis() - connectedAt < ANSWERED_ELSEWHERE_MS;
                }
                end(context, elsewhere ? "answeredElsewhere" : error != null ? "failed" : "ended", error);
            }

            @Override
            public void onCallQualityWarningsChanged(Call live, java.util.Set<Call.CallQualityWarning> current, java.util.Set<Call.CallQualityWarning> previous) {}
        };
    }

    private static void end(Context context, String reason, @Nullable CallException error) {
        JSObject data;
        synchronized (VoiceCalls.class) {
            data = describeLive();
            if (connected) data.put("duration", System.currentTimeMillis() - connectedAt);
            call = null;
            callInvite = null;
            outgoing = null;
            outgoingToken = null;
            outgoingParams = null;
            remoteRinging = false;
            connected = false;
            speakerOn = false;
        }
        holdProximity(false);
        CallService.stop(context);
        Ringer.ended(context);
        data.put("reason", reason);
        if (error != null) data.put("code", error.getErrorCode());
        emit("callEnded", data);
    }

    // ── Helpers ──────────────────────────────────────────────────────────

    /** The live call for the page: the answered invite, or the outgoing call with its sid once known. */
    private static synchronized JSObject describeLive() {
        if (callInvite != null) {
            JSObject out = describe(callInvite);
            out.put("direction", "incoming");
            return out;
        }
        JSObject out = new JSObject();
        if (outgoing != null) {
            java.util.Iterator<String> keys = outgoing.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                out.put(key, outgoing.opt(key));
            }
        }
        String sid = call != null ? call.getSid() : null;
        if (sid != null) out.put("callSid", sid);
        return out;
    }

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
