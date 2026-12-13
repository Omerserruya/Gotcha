package il.co.gotcha.app.voice;

import android.os.Build;
import android.telecom.Connection;
import android.telecom.ConnectionRequest;
import android.telecom.ConnectionService;
import android.telecom.DisconnectCause;
import android.telecom.PhoneAccountHandle;
import androidx.annotation.Nullable;
import androidx.annotation.RequiresApi;
import com.twilio.voice.CallInvite;
import java.util.HashMap;
import java.util.Map;

/**
 * Android's Telecom side of a ring (self-managed, Android 8+): the system knows
 * a call is ringing or live, so a cellular call, a Bluetooth headset or a car
 * can see it and answer it, and the system ranks the app's audio as a call.
 * The UI is ours: onShowIncomingCallUi posts the ring notification.
 */
@RequiresApi(api = Build.VERSION_CODES.O)
public class GotchaConnectionService extends ConnectionService {

    private static final Map<String, GotchaConnection> connections = new HashMap<>();
    @Nullable private static String activeSid;

    @Override
    public Connection onCreateIncomingConnection(PhoneAccountHandle account, ConnectionRequest request) {
        String sid = request.getExtras().getString(Ringer.EXTRA_CALL_SID);
        GotchaConnection connection = new GotchaConnection(this, sid);
        connection.setConnectionProperties(Connection.PROPERTY_SELF_MANAGED);
        connection.setAudioModeIsVoip(true);
        CallInvite invite = sid == null ? null : VoiceCalls.invite(sid);
        if (invite != null) {
            connection.setCallerDisplayName(VoiceCalls.callerLabel(invite), android.telecom.TelecomManager.PRESENTATION_ALLOWED);
            connection.setAddress(request.getAddress(), android.telecom.TelecomManager.PRESENTATION_ALLOWED);
        }
        connection.setRinging();
        synchronized (connections) {
            if (sid != null) connections.put(sid, connection);
        }
        return connection;
    }

    /** The page dialed (VoiceCalls.place): the system has the call, now the leg is dialed. */
    @Override
    public Connection onCreateOutgoingConnection(PhoneAccountHandle account, ConnectionRequest request) {
        GotchaConnection connection = new GotchaConnection(this, VoiceCalls.OUTGOING_KEY);
        connection.setConnectionProperties(Connection.PROPERTY_SELF_MANAGED);
        connection.setAudioModeIsVoip(true);
        connection.setAddress(request.getAddress(), android.telecom.TelecomManager.PRESENTATION_ALLOWED);
        String label = VoiceCalls.outgoingLabel();
        if (label != null) connection.setCallerDisplayName(label, android.telecom.TelecomManager.PRESENTATION_ALLOWED);
        connection.setDialing();
        synchronized (connections) {
            connections.put(VoiceCalls.OUTGOING_KEY, connection);
            activeSid = VoiceCalls.OUTGOING_KEY;
        }
        VoiceCalls.connectOutgoing(getApplicationContext());
        return connection;
    }

    @Override
    public void onCreateOutgoingConnectionFailed(PhoneAccountHandle account, ConnectionRequest request) {
        VoiceCalls.outgoingRefused(getApplicationContext());
    }

    @Override
    public void onCreateIncomingConnectionFailed(PhoneAccountHandle account, ConnectionRequest request) {
        // Telecom will not take it (e.g. a cellular call is on): the notification still rings.
        String sid = request.getExtras().getString(Ringer.EXTRA_CALL_SID);
        CallInvite invite = sid == null ? null : VoiceCalls.invite(sid);
        if (invite != null) Ringer.show(getApplicationContext(), invite);
    }

    static void finish(String sid, int cause) {
        GotchaConnection connection;
        synchronized (connections) {
            connection = connections.remove(sid);
        }
        if (connection != null) {
            connection.setDisconnected(new DisconnectCause(cause));
            connection.destroy();
        }
    }

    static void answered(String sid) {
        synchronized (connections) {
            activeSid = sid;
        }
    }

    static void activeConnected() {
        GotchaConnection connection;
        synchronized (connections) {
            connection = activeSid == null ? null : connections.get(activeSid);
        }
        if (connection != null) connection.setActive();
    }

    static void endActive() {
        String sid;
        synchronized (connections) {
            sid = activeSid;
            activeSid = null;
        }
        if (sid != null) finish(sid, DisconnectCause.LOCAL);
    }

    /** Speaker on or off, through Telecom's route (it owns the audio of a self-managed call). */
    static boolean setSpeaker(boolean on) {
        GotchaConnection connection;
        synchronized (connections) {
            connection = activeSid == null ? null : connections.get(activeSid);
        }
        if (connection == null) return false;
        connection.setAudioRoute(on ? android.telecom.CallAudioState.ROUTE_SPEAKER : android.telecom.CallAudioState.ROUTE_WIRED_OR_EARPIECE);
        VoiceCalls.speakerChanged(on);
        return true;
    }

    static final class GotchaConnection extends Connection {

        private final ConnectionService service;
        @Nullable private final String sid;

        GotchaConnection(ConnectionService service, @Nullable String sid) {
            this.service = service;
            this.sid = sid;
        }

        @Override
        public void onShowIncomingCallUi() {
            CallInvite invite = sid == null ? null : VoiceCalls.invite(sid);
            if (invite != null) Ringer.show(service.getApplicationContext(), invite);
        }

        @Override
        public void onAnswer() {
            if (sid != null) VoiceCalls.accept(service.getApplicationContext(), sid);
        }

        @Override
        public void onAnswer(int videoState) {
            onAnswer();
        }

        @Override
        public void onReject() {
            if (sid != null) VoiceCalls.reject(service.getApplicationContext(), sid);
        }

        @Override
        public void onDisconnect() {
            if (VoiceCalls.OUTGOING_KEY.equals(sid)) VoiceCalls.hangup();
            else if (sid != null && VoiceCalls.invite(sid) != null) VoiceCalls.reject(service.getApplicationContext(), sid);
            else VoiceCalls.hangup();
        }

        @Override
        public void onAbort() {
            onDisconnect();
        }
    }
}
