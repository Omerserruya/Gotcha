import AVFoundation
import Capacitor
import Foundation

/// GotchaVoice: the page's door to the app's incoming calls. Local plugin;
/// twin of android/.../voice/GotchaVoicePlugin.java, same calls, same shapes.
///
///   register({ accessToken })   Twilio VoIP push registration, with a token minted
///                               for platform "ios". → { deviceId }
///   unregister({ accessToken }) before sign-out.
///   deviceId(), state(), accept/reject({ callSid }), hangup(),
///   setMuted({ muted }), setSpeaker({ on }), requestMicrophone(),
///   fullScreenAllowed() (always true: CallKit rings over the lock screen),
///   openFullScreenSettings() (nothing to open on iOS).
///
/// Events: callInvite, callCancelled, callAccepted, callRejected, callConnected,
/// callEnded { reason: ended | failed | answeredElsewhere | microphone }.
@objc(GotchaVoicePlugin)
public class GotchaVoicePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GotchaVoicePlugin"
    public let jsName = "GotchaVoice"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "register", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unregister", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deviceId", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "state", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "accept", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "reject", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "hangup", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMuted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSpeaker", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestMicrophone", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "fullScreenAllowed", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openFullScreenSettings", returnType: CAPPluginReturnPromise),
    ]

    override public func load() {
        VoiceCalls.shared.sink = { [weak self] event, data in
            self?.notifyListeners(event, data: data, retainUntilConsumed: event == "callInvite")
        }
    }

    @objc func register(_ call: CAPPluginCall) {
        guard let token = call.getString("accessToken"), !token.isEmpty else {
            call.reject("accessToken is required", "invalid_token")
            return
        }
        VoiceCalls.shared.register(accessToken: token) { error in
            if let error = error as NSError? {
                call.reject(error.localizedDescription, String(error.code))
            } else {
                call.resolve(["deviceId": VoiceCalls.deviceId])
            }
        }
    }

    @objc func unregister(_ call: CAPPluginCall) {
        guard let token = call.getString("accessToken"), !token.isEmpty else {
            call.reject("accessToken is required", "invalid_token")
            return
        }
        VoiceCalls.shared.unregister(accessToken: token) { error in
            if let error = error as NSError? { call.reject(error.localizedDescription, String(error.code)) } else { call.resolve() }
        }
    }

    @objc func deviceId(_ call: CAPPluginCall) {
        call.resolve(["deviceId": VoiceCalls.deviceId])
    }

    @objc func state(_ call: CAPPluginCall) {
        DispatchQueue.main.async { call.resolve(VoiceCalls.shared.state()) }
    }

    @objc func accept(_ call: CAPPluginCall) {
        guard let sid = call.getString("callSid") else { call.reject("callSid is required"); return }
        DispatchQueue.main.async { call.resolve(["accepted": VoiceCalls.shared.accept(callSid: sid)]) }
    }

    @objc func reject(_ call: CAPPluginCall) {
        guard let sid = call.getString("callSid") else { call.resolve(); return }
        DispatchQueue.main.async {
            VoiceCalls.shared.reject(callSid: sid)
            call.resolve()
        }
    }

    @objc func hangup(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            VoiceCalls.shared.hangup()
            call.resolve()
        }
    }

    @objc func setMuted(_ call: CAPPluginCall) {
        let muted = call.getBool("muted") ?? false
        DispatchQueue.main.async { call.resolve(["ok": VoiceCalls.shared.setMuted(muted)]) }
    }

    @objc func setSpeaker(_ call: CAPPluginCall) {
        let on = call.getBool("on") ?? false
        DispatchQueue.main.async { call.resolve(["ok": VoiceCalls.shared.setSpeaker(on)]) }
    }

    @objc func requestMicrophone(_ call: CAPPluginCall) {
        AVAudioSession.sharedInstance().requestRecordPermission { granted in
            call.resolve(["microphone": granted ? "granted" : "denied"])
        }
    }

    @objc func fullScreenAllowed(_ call: CAPPluginCall) {
        call.resolve(["allowed": true])
    }

    @objc func openFullScreenSettings(_ call: CAPPluginCall) {
        call.resolve()
    }
}
