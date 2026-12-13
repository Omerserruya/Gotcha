package il.co.gotcha.app.voice;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;
import com.twilio.voice.CallException;
import com.twilio.voice.CallInvite;
import com.twilio.voice.CancelledCallInvite;
import com.twilio.voice.MessageListener;
import com.twilio.voice.Voice;

/**
 * The app's one FCM service. Android delivers a push to one service only, and
 * the push plugin's (new messages, approvals) was it: this one extends it.
 * Twilio's call pushes go to the Voice SDK; every other push goes on to the
 * push plugin exactly as before. Replaces the plugin's service in the manifest.
 */
public class VoiceMessagingService extends MessagingService {

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        boolean handled = Voice.handleMessage(getApplicationContext(), message.getData(), new MessageListener() {
            @Override
            public void onCallInvite(@NonNull CallInvite invite) {
                VoiceCalls.onInvite(getApplicationContext(), invite);
            }

            @Override
            public void onCancelledCallInvite(@NonNull CancelledCallInvite cancelled, @Nullable CallException error) {
                VoiceCalls.onCancelled(getApplicationContext(), cancelled);
            }
        });
        if (!handled) super.onMessageReceived(message);
    }
}
