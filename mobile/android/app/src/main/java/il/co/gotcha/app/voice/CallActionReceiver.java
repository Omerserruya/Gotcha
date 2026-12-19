package il.co.gotcha.app.voice;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Decline from the ring, and hang up from the ongoing call's notification: neither needs a screen. */
public class CallActionReceiver extends BroadcastReceiver {

    static final String ACTION_HANGUP = "il.co.gotcha.app.call.HANGUP";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (Ringer.ACTION_DECLINE.equals(action)) {
            String sid = intent.getStringExtra(Ringer.EXTRA_CALL_SID);
            if (sid != null) VoiceCalls.reject(context, sid);
        } else if (ACTION_HANGUP.equals(action)) {
            VoiceCalls.hangup();
        }
    }
}
