package il.co.gotcha.app.voice;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.telecom.PhoneAccount;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import com.getcapacitor.Logger;
import com.twilio.voice.CallInvite;
import il.co.gotcha.app.MainActivity;
import il.co.gotcha.app.R;

/**
 * Rings: through Android's Telecom as a self-managed call (Android 8+), whose
 * "show your incoming UI" is the full-screen call notification below; below
 * Android 8, the notification alone.
 *
 * The notification is a CallStyle ring: the caller, Answer and Decline, and a
 * full-screen intent that opens the app over the lock screen. Answer opens the
 * app (an activity PendingIntent - Android 12 forbids starting one from a
 * receiver), Decline is a broadcast: it needs no screen.
 */
final class Ringer {

    static final String CHANNEL = "gotcha_calls_v1";
    static final String EXTRA_CALL_SID = "gotcha.callSid";
    static final String ACTION_RINGING = "il.co.gotcha.app.call.RINGING";
    static final String ACTION_ANSWER = "il.co.gotcha.app.call.ANSWER";
    static final String ACTION_DECLINE = "il.co.gotcha.app.call.DECLINE";
    static final String ACCOUNT_ID = "gotcha";

    private Ringer() {}

    static void ring(Context context, CallInvite invite) {
        String sid = invite.getCallSid();
        if (VoiceCalls.telecomAvailable()) {
            try {
                TelecomManager telecom = context.getSystemService(TelecomManager.class);
                PhoneAccountHandle handle = registerAccount(context);
                Bundle extras = new Bundle();
                extras.putString(EXTRA_CALL_SID, sid);
                extras.putParcelable(TelecomManager.EXTRA_INCOMING_CALL_ADDRESS, Uri.fromParts("tel", invite.getFrom() == null ? "" : invite.getFrom(), null));
                telecom.addNewIncomingCall(handle, extras);
                return; // GotchaConnection.onShowIncomingCallUi shows the notification.
            } catch (RuntimeException e) {
                Logger.warn("GotchaVoice", "Telecom refused the ring; notification only: " + e.getMessage());
            }
        }
        show(context, invite);
    }

    /** The app's self-managed phone account, registered (idempotent) and returned. */
    static PhoneAccountHandle registerAccount(Context context) {
        PhoneAccountHandle handle = account(context);
        context.getSystemService(TelecomManager.class).registerPhoneAccount(
            PhoneAccount.builder(handle, context.getString(R.string.app_name))
                .setCapabilities(PhoneAccount.CAPABILITY_SELF_MANAGED)
                .build()
        );
        return handle;
    }

    static PhoneAccountHandle account(Context context) {
        return new PhoneAccountHandle(new ComponentName(context, GotchaConnectionService.class), ACCOUNT_ID);
    }

    /** The ringing notification (also Telecom's onShowIncomingCallUi). */
    static void show(Context context, CallInvite invite) {
        String sid = invite.getCallSid();
        channel(context);
        int id = notificationId(sid);
        PendingIntent full = PendingIntent.getActivity(context, id, activity(context, ACTION_RINGING, sid), flags());
        PendingIntent answer = PendingIntent.getActivity(context, id + 1, activity(context, ACTION_ANSWER, sid), flags());
        Intent declineIntent = new Intent(context, CallActionReceiver.class).setAction(ACTION_DECLINE).putExtra(EXTRA_CALL_SID, sid);
        PendingIntent decline = PendingIntent.getBroadcast(context, id + 2, declineIntent, flags());

        String label = VoiceCalls.callerLabel(invite);
        String line = invite.getCustomParameters().get("lineName");
        Person caller = new Person.Builder().setName(label).setImportant(true).build();
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(context.getResources().getIdentifier("ic_stat_gotcha", "drawable", context.getPackageName()))
            .setContentTitle(label)
            .setContentText(line != null ? context.getString(R.string.calls_incoming_on, line) : context.getString(R.string.calls_incoming))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(65_000) // the server's ring cap is 60s
            .setFullScreenIntent(full, true)
            .setContentIntent(full)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer));
        try {
            NotificationManagerCompat.from(context).notify(id, builder.build());
        } catch (SecurityException e) {
            // No POST_NOTIFICATIONS: the page still hears the invite when it is open.
            Logger.warn("GotchaVoice", "No notification permission for the ring");
        }
    }

    static void stop(Context context, String sid) {
        NotificationManagerCompat.from(context).cancel(notificationId(sid));
        GotchaConnectionService.finish(sid, android.telecom.DisconnectCause.REMOTE);
    }

    static void answered(Context context, String sid) {
        NotificationManagerCompat.from(context).cancel(notificationId(sid));
        GotchaConnectionService.answered(sid);
    }

    static void connected(Context context) {
        GotchaConnectionService.activeConnected();
    }

    static void ended(Context context) {
        GotchaConnectionService.endActive();
    }

    static Intent activity(Context context, String action, String sid) {
        return new Intent(context, MainActivity.class)
            .setAction(action)
            .putExtra(EXTRA_CALL_SID, sid)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
    }

    static int flags() {
        return PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
    }

    static int notificationId(String sid) {
        return 0x6A000000 | (sid.hashCode() & 0x00FFFFF0);
    }

    static void channel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager.getNotificationChannel(CHANNEL) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL, context.getString(R.string.calls_channel), NotificationManager.IMPORTANCE_HIGH);
        channel.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
        );
        channel.enableVibration(true);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        manager.createNotificationChannel(channel);
    }
}
