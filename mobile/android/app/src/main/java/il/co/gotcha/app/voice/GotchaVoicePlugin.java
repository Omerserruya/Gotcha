package il.co.gotcha.app.voice;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.firebase.messaging.FirebaseMessaging;
import com.twilio.voice.RegistrationException;
import com.twilio.voice.RegistrationListener;
import com.twilio.voice.UnregistrationListener;
import com.twilio.voice.Voice;

/**
 * GotchaVoice: the page's door to the app's incoming calls. Local plugin (not
 * an npm package); its iOS twin is ios/App/App/GotchaVoicePlugin.swift and
 * the two answer the same calls with the same shapes.
 *
 *   register({ accessToken })   Twilio push registration for this install's FCM
 *                               token, with a token minted for platform "android"
 *                               (POST /api/voice-copilot/token). → { deviceId }
 *                               The page then POSTs /mobile/devices with it.
 *   unregister({ accessToken }) before sign-out (after DELETE /mobile/devices).
 *   deviceId()                  → { deviceId }, stable per install.
 *   state()                     → { ringing: Invite[], call?: Live }
 *   accept/reject({ callSid }), hangup(), setMuted({ muted }), setSpeaker({ on })
 *   call({ accessToken, to, params, name? })   an outgoing call, dialed natively (13.12):
 *                               params are the browser's (tenantId, agentId,
 *                               conversationId); → { placed } (false: busy).
 *   sendDigits({ digits })      keypad tones into the live call → { ok }
 *   requestMicrophone()         the OS prompt, before the first answer.
 *   fullScreenAllowed() / openFullScreenSettings()   Android 14's ring-over-lock-screen grant.
 *
 * Events: callInvite, callCancelled, callAccepted, callRejected, callRinging
 * (an outgoing call rings at the customer), callConnected,
 * callEnded { reason: ended | failed | busy | answeredElsewhere, duration? }.
 */
@CapacitorPlugin(
    name = "GotchaVoice",
    permissions = { @Permission(alias = "microphone", strings = { Manifest.permission.RECORD_AUDIO }) }
)
public class GotchaVoicePlugin extends Plugin {

    @Override
    public void load() {
        VoiceCalls.setSink((event, data) -> notifyListeners(event, data, "callInvite".equals(event)));
    }

    @Override
    protected void handleOnDestroy() {
        VoiceCalls.setSink(null);
    }

    @PluginMethod
    public void register(PluginCall call) {
        String accessToken = call.getString("accessToken");
        if (accessToken == null || accessToken.isEmpty()) {
            call.reject("accessToken is required", "invalid_token");
            return;
        }
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
            if (!task.isSuccessful() || task.getResult() == null) {
                call.reject("No FCM token", "no_push_token");
                return;
            }
            Voice.register(accessToken, Voice.RegistrationChannel.FCM, task.getResult(), new RegistrationListener() {
                @Override
                public void onRegistered(String token, String fcmToken) {
                    JSObject out = new JSObject();
                    out.put("deviceId", VoiceCalls.deviceId(getContext()));
                    call.resolve(out);
                }

                @Override
                public void onError(RegistrationException error, String token, String fcmToken) {
                    call.reject(error.getMessage(), String.valueOf(error.getErrorCode()));
                }
            });
        });
    }

    @PluginMethod
    public void unregister(PluginCall call) {
        String accessToken = call.getString("accessToken");
        if (accessToken == null || accessToken.isEmpty()) {
            call.reject("accessToken is required", "invalid_token");
            return;
        }
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
            if (!task.isSuccessful() || task.getResult() == null) {
                call.resolve(); // nothing registered under no token
                return;
            }
            Voice.unregister(accessToken, Voice.RegistrationChannel.FCM, task.getResult(), new UnregistrationListener() {
                @Override
                public void onUnregistered(String token, String fcmToken) {
                    call.resolve();
                }

                @Override
                public void onError(RegistrationException error, String token, String fcmToken) {
                    call.reject(error.getMessage(), String.valueOf(error.getErrorCode()));
                }
            });
        });
    }

    @PluginMethod
    public void deviceId(PluginCall call) {
        JSObject out = new JSObject();
        out.put("deviceId", VoiceCalls.deviceId(getContext()));
        call.resolve(out);
    }

    @PluginMethod
    public void state(PluginCall call) {
        call.resolve(VoiceCalls.state());
    }

    @PluginMethod
    public void accept(PluginCall call) {
        String sid = call.getString("callSid");
        if (sid == null) {
            call.reject("callSid is required");
            return;
        }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            // Answering without the microphone connects a call nobody can hear.
            requestPermissionForAlias("microphone", call, "acceptAfterMicrophone");
            return;
        }
        resolveAccepted(call, sid);
    }

    @PermissionCallback
    private void acceptAfterMicrophone(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Microphone not allowed", "microphone");
            return;
        }
        resolveAccepted(call, call.getString("callSid"));
    }

    private void resolveAccepted(PluginCall call, String sid) {
        JSObject out = new JSObject();
        out.put("accepted", VoiceCalls.accept(getContext(), sid));
        call.resolve(out);
    }

    @PluginMethod
    public void reject(PluginCall call) {
        String sid = call.getString("callSid");
        if (sid != null) VoiceCalls.reject(getContext(), sid);
        call.resolve();
    }

    @PluginMethod
    public void hangup(PluginCall call) {
        VoiceCalls.hangup();
        call.resolve();
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        JSObject out = new JSObject();
        out.put("ok", VoiceCalls.setMuted(Boolean.TRUE.equals(call.getBoolean("muted", false))));
        call.resolve(out);
    }

    @PluginMethod
    public void setSpeaker(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        JSObject out = new JSObject();
        out.put("ok", (VoiceCalls.telecomAvailable() && GotchaConnectionService.setSpeaker(on)) || VoiceCalls.speakerDirect(getContext(), on));
        call.resolve(out);
    }

    @PluginMethod
    public void call(PluginCall call) {
        String accessToken = call.getString("accessToken");
        String to = call.getString("to");
        if (accessToken == null || accessToken.isEmpty() || to == null || !to.matches("\\+?[0-9]{3,20}")) {
            call.reject("accessToken and an E.164 number are required", "invalid");
            return;
        }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            // Dialing without the microphone connects a call the customer cannot hear.
            requestPermissionForAlias("microphone", call, "callAfterMicrophone");
            return;
        }
        resolvePlaced(call);
    }

    @PermissionCallback
    private void callAfterMicrophone(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("Microphone not allowed", "microphone");
            return;
        }
        resolvePlaced(call);
    }

    private void resolvePlaced(PluginCall call) {
        java.util.Map<String, String> params = new java.util.HashMap<>();
        JSObject given = call.getObject("params", new JSObject());
        java.util.Iterator<String> keys = given.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            String value = given.optString(key, null);
            // To is the call's own; the rest pass through to /twiml/outbound as the browser's do.
            if (value != null && !"To".equals(key)) params.put(key, value);
        }
        JSObject out = new JSObject();
        out.put("placed", VoiceCalls.place(getContext(), call.getString("accessToken"), call.getString("to"), params, call.getString("name")));
        call.resolve(out);
    }

    @PluginMethod
    public void sendDigits(PluginCall call) {
        JSObject out = new JSObject();
        out.put("ok", VoiceCalls.sendDigits(call.getString("digits")));
        call.resolve(out);
    }

    @PluginMethod
    public void requestMicrophone(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            resolveMicrophone(call);
            return;
        }
        requestPermissionForAlias("microphone", call, "resolveMicrophone");
    }

    @PermissionCallback
    private void resolveMicrophone(PluginCall call) {
        JSObject out = new JSObject();
        out.put("microphone", getPermissionState("microphone").toString());
        call.resolve(out);
    }

    @PluginMethod
    public void fullScreenAllowed(PluginCall call) {
        boolean allowed = true;
        if (Build.VERSION.SDK_INT >= 34) {
            allowed = getContext().getSystemService(NotificationManager.class).canUseFullScreenIntent();
        }
        JSObject out = new JSObject();
        out.put("allowed", allowed);
        call.resolve(out);
    }

    @PluginMethod
    public void openFullScreenSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 34) {
            Intent intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
        }
        call.resolve();
    }

    /** MainActivity hands over a notification's Answer, or the full-screen ring. */
    public static void handleIntent(android.content.Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;
        String sid = intent.getStringExtra(Ringer.EXTRA_CALL_SID);
        if (sid == null || sid.isEmpty()) return;
        // Without the microphone the call would connect silent: the app opens on
        // the ring instead, and the page's Answer asks for it (accept above).
        boolean microphone =
            androidx.core.content.ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED;
        if (Ringer.ACTION_ANSWER.equals(intent.getAction()) && microphone) VoiceCalls.accept(context, sid);
        // ACTION_RINGING only opens the app: the page shows Answer and Decline (state()).
    }

    /** True for the intents that open the app for a call: it then shows over the lock screen. */
    public static boolean isCallIntent(Intent intent) {
        if (intent == null || intent.getAction() == null) return false;
        return Ringer.ACTION_RINGING.equals(intent.getAction()) || Ringer.ACTION_ANSWER.equals(intent.getAction());
    }
}
