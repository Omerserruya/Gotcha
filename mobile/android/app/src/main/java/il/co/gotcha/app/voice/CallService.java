package il.co.gotcha.app.voice;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import com.twilio.voice.CallInvite;
import il.co.gotcha.app.R;

/**
 * The live call as a foreground service (types phoneCall and microphone):
 * Android 14 cuts the microphone of an app that leaves the screen otherwise,
 * so a call must outlive the person switching apps or locking the phone.
 * Its notification is the ongoing call with Hang up.
 */
public class CallService extends Service {

    static final String CHANNEL = "gotcha_call_ongoing_v1";
    static final int NOTIFICATION_ID = 0x6B000001;
    private static final String EXTRA_LABEL = "label";

    static void start(Context context, CallInvite invite) {
        Intent intent = new Intent(context, CallService.class).putExtra(EXTRA_LABEL, VoiceCalls.callerLabel(invite));
        ContextCompat.startForegroundService(context, intent);
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, CallService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String label = intent != null ? intent.getStringExtra(EXTRA_LABEL) : null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager.getNotificationChannel(CHANNEL) == null) {
                NotificationChannel channel = new NotificationChannel(CHANNEL, getString(R.string.calls_channel_ongoing), NotificationManager.IMPORTANCE_LOW);
                manager.createNotificationChannel(channel);
            }
        }
        PendingIntent open = PendingIntent.getActivity(this, 1, Ringer.activity(this, Intent.ACTION_MAIN, ""), Ringer.flags());
        PendingIntent hangup = PendingIntent.getBroadcast(
            this,
            2,
            new Intent(this, CallActionReceiver.class).setAction(CallActionReceiver.ACTION_HANGUP),
            Ringer.flags()
        );
        Person caller = new Person.Builder().setName(label != null ? label : getString(R.string.calls_ongoing)).build();
        Notification notification = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(getResources().getIdentifier("ic_stat_gotcha", "drawable", getPackageName()))
            .setContentTitle(label)
            .setContentText(getString(R.string.calls_ongoing))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setContentIntent(open)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(caller, hangup))
            .build();
        int types = 0;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, types);
        return START_NOT_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
