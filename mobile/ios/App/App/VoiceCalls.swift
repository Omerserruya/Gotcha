import AVFoundation
import CallKit
import Foundation
import PushKit
import TwilioVoice
import UIKit

/// ★ The app's incoming calls on iOS (Omer, 13.12: "פלואו מלא כולל ההתראות שיחת טלפון").
///
/// Twin of android/.../voice/VoiceCalls.java; the page sees the same events with
/// the same shapes through GotchaVoicePlugin.
///
/// PushKit wakes the app (even when closed) with Twilio's VoIP push; iOS 13+
/// ends an app that does not report every such push to CallKit at once, so
/// every invite is reported before anything else. CallKit is the ring and the
/// lock-screen call; the Twilio Voice SDK is the audio.
///
/// Contract (Backend-Team, voice-copilot, dev/1211 96be52866): the ring is
/// client:mobile_<userId> with customParameters sessionId, conversationId,
/// customerName (may be absent), lineName; answering is accept() only (the
/// server claims the call on connect and hangs the leg up if someone else had
/// it); declining is reject(); another answer, a hang-up or the 60s cap arrive
/// as a cancelled invite. Twilio's APNs credential is production only.
final class VoiceCalls: NSObject {

    static let shared = VoiceCalls()

    /// A leg that drops within this long of connecting was taken by someone else.
    static let answeredElsewhere: TimeInterval = 3

    /// What the page is told. Nil while no page listens.
    var sink: ((String, [String: Any]) -> Void)?

    private let registry = PKPushRegistry(queue: .main)
    private let provider: CXProvider
    private let controller = CXCallController()
    private let audioDevice = DefaultAudioDevice()

    private var pushToken: Data?
    private var waitingForToken: [(Data?) -> Void] = []
    private var invites: [UUID: CallInvite] = [:]
    private var call: Call?
    private var callInvite: CallInvite?
    private var callUUID: UUID?
    private var connectedAt: Date?
    private var answerAction: CXAnswerCallAction?

    private override init() {
        let configuration = CXProviderConfiguration()
        configuration.maximumCallGroups = 1
        configuration.maximumCallsPerCallGroup = 1
        configuration.supportsVideo = false
        configuration.supportedHandleTypes = [.phoneNumber, .generic]
        // Customers' numbers stay out of the phone's own call history.
        configuration.includesCallsInRecents = false
        provider = CXProvider(configuration: configuration)
        super.init()
        provider.setDelegate(self, queue: nil)
    }

    /// From AppDelegate's didFinishLaunching: PushKit must be up before the
    /// first push is delivered, or iOS holds it back.
    func start() {
        TwilioVoiceSDK.audioDevice = audioDevice
        registry.delegate = self
        registry.desiredPushTypes = [.voIP]
    }

    // MARK: Registration (the page calls these with a token minted for platform "ios")

    func register(accessToken: String, completion: @escaping (Error?) -> Void) {
        withPushToken { token in
            guard let token = token else {
                completion(NSError(domain: "GotchaVoice", code: 1, userInfo: [NSLocalizedDescriptionKey: "no_push_token"]))
                return
            }
            TwilioVoiceSDK.register(accessToken: accessToken, deviceToken: token, completion: completion)
        }
    }

    func unregister(accessToken: String, completion: @escaping (Error?) -> Void) {
        guard let token = pushToken else { completion(nil); return }
        TwilioVoiceSDK.unregister(accessToken: accessToken, deviceToken: token, completion: completion)
    }

    private func withPushToken(_ then: @escaping (Data?) -> Void) {
        if let token = pushToken ?? registry.pushToken(for: .voIP) {
            pushToken = token
            then(token)
            return
        }
        waitingForToken.append(then)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in
            guard let self = self, !self.waitingForToken.isEmpty else { return }
            let waiting = self.waitingForToken
            self.waitingForToken = []
            waiting.forEach { $0(nil) }
        }
    }

    /// A stable id for this install (the devices route's deviceId), never the push token.
    static var deviceId: String {
        let key = "gotcha.voice.deviceId"
        if let id = UserDefaults.standard.string(forKey: key) { return id }
        let id = "ios:" + UUID().uuidString.lowercased()
        UserDefaults.standard.set(id, forKey: key)
        return id
    }

    // MARK: From the person (the page; CallKit's own buttons come in as actions)

    /// Answer through CallKit, so the system UI and the audio session follow.
    func accept(callSid: String) -> Bool {
        guard call == nil, let uuid = invites.first(where: { $0.value.callSid == callSid })?.key else { return false }
        controller.request(CXTransaction(action: CXAnswerCallAction(call: uuid))) { _ in }
        return true
    }

    func reject(callSid: String) {
        guard let uuid = invites.first(where: { $0.value.callSid == callSid })?.key else { return }
        controller.request(CXTransaction(action: CXEndCallAction(call: uuid))) { _ in }
    }

    func hangup() {
        guard let uuid = callUUID else { return }
        controller.request(CXTransaction(action: CXEndCallAction(call: uuid))) { _ in }
    }

    func setMuted(_ muted: Bool) -> Bool {
        guard let uuid = callUUID else { return false }
        controller.request(CXTransaction(action: CXSetMutedCallAction(call: uuid, muted: muted))) { _ in }
        return true
    }

    /// The Voice SDK's audio mode routes to the earpiece; the speaker is a port override.
    func setSpeaker(_ on: Bool) -> Bool {
        guard call != nil else { return false }
        audioDevice.block = {
            try? AVAudioSession.sharedInstance().overrideOutputAudioPort(on ? .speaker : .none)
        }
        audioDevice.block()
        return true
    }

    /// What is ringing and what is live, for a page that opens mid-ring or mid-call.
    func state() -> [String: Any] {
        var out: [String: Any] = ["ringing": invites.values.map { Self.describe($0) }]
        if let live = call, let invite = callInvite {
            var data = Self.describe(invite)
            data["state"] = connectedAt != nil ? "connected" : "connecting"
            data["muted"] = live.isMuted
            if let at = connectedAt { data["connectedAt"] = Int(at.timeIntervalSince1970 * 1000) }
            out["call"] = data
        }
        return out
    }

    // MARK: Helpers

    static func describe(_ invite: CallInvite) -> [String: Any] {
        [
            "callSid": invite.callSid,
            "from": invite.from ?? "",
            "params": invite.customParameters ?? [:],
        ]
    }

    static func describe(_ cancelled: CancelledCallInvite) -> [String: Any] {
        ["callSid": cancelled.callSid]
    }

    /// The name the ring shows: the customer's, else the number, else the line.
    static func callerLabel(_ invite: CallInvite) -> String {
        let params = invite.customParameters ?? [:]
        if let name = params["customerName"]?.trimmingCharacters(in: .whitespaces), !name.isEmpty { return name }
        if let from = invite.from, !from.isEmpty { return from.replacingOccurrences(of: "client:", with: "") }
        return params["lineName"] ?? "GOTCHA"
    }

    private func emit(_ event: String, _ data: [String: Any]) {
        DispatchQueue.main.async { self.sink?(event, data) }
    }

    private func end(reason: String, error: Error?) {
        var data = callInvite.map(Self.describe) ?? [:]
        data["reason"] = reason
        if let error = error as NSError? { data["code"] = error.code }
        if let uuid = callUUID {
            let cxReason: CXCallEndedReason = reason == "failed" ? .failed : reason == "answeredElsewhere" ? .answeredElsewhere : .remoteEnded
            provider.reportCall(with: uuid, endedAt: Date(), reason: cxReason)
        }
        answerAction?.fail()
        answerAction = nil
        call = nil
        callInvite = nil
        callUUID = nil
        connectedAt = nil
        emit("callEnded", data)
    }
}

// MARK: - PushKit

extension VoiceCalls: PKPushRegistryDelegate {

    func pushRegistry(_ registry: PKPushRegistry, didUpdate credentials: PKPushCredentials, for type: PKPushType) {
        pushToken = credentials.token
        let waiting = waitingForToken
        waitingForToken = []
        waiting.forEach { $0(credentials.token) }
    }

    func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
        pushToken = nil
    }

    func pushRegistry(_ registry: PKPushRegistry, didReceiveIncomingPushWith payload: PKPushPayload, for type: PKPushType, completion: @escaping () -> Void) {
        // Reported to CallKit inside the delegate, synchronously on this (main) queue.
        TwilioVoiceSDK.handleNotification(payload.dictionaryPayload, delegate: self, delegateQueue: nil)
        completion()
    }
}

// MARK: - Twilio push

extension VoiceCalls: NotificationDelegate {

    func callInviteReceived(callInvite invite: CallInvite) {
        let update = CXCallUpdate()
        let label = Self.callerLabel(invite)
        update.remoteHandle = CXHandle(type: .generic, value: label)
        update.localizedCallerName = label
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = true
        let uuid = invite.uuid
        invites[uuid] = invite
        provider.reportNewIncomingCall(with: uuid, update: update) { [weak self] error in
            guard let self = self else { return }
            if error != nil || self.call != nil {
                // Do Not Disturb, a blocked caller, or already on a call: this phone stops ringing.
                if self.call != nil { self.provider.reportCall(with: uuid, endedAt: nil, reason: .declinedElsewhere) }
                self.invites.removeValue(forKey: uuid)?.reject()
                return
            }
            self.emit("callInvite", Self.describe(invite))
        }
    }

    func cancelledCallInviteReceived(cancelledCallInvite cancelled: CancelledCallInvite, error: Error) {
        guard let uuid = invites.first(where: { $0.value.callSid == cancelled.callSid })?.key else { return }
        invites.removeValue(forKey: uuid)
        provider.reportCall(with: uuid, endedAt: Date(), reason: .remoteEnded)
        emit("callCancelled", Self.describe(cancelled))
    }
}

// MARK: - The live leg

extension VoiceCalls: CallDelegate {

    func callDidConnect(call: Call) {
        connectedAt = Date()
        answerAction?.fulfill()
        answerAction = nil
        var data = callInvite.map(Self.describe) ?? [:]
        data["connectedAt"] = Int(Date().timeIntervalSince1970 * 1000)
        emit("callConnected", data)
    }

    func callDidFailToConnect(call: Call, error: Error) {
        end(reason: "failed", error: error)
    }

    func callDidDisconnect(call: Call, error: Error?) {
        let elsewhere = connectedAt.map { Date().timeIntervalSince($0) < Self.answeredElsewhere } ?? false
        end(reason: elsewhere ? "answeredElsewhere" : error != nil ? "failed" : "ended", error: error)
    }

    func callDidStartRinging(call: Call) {}
    func callIsReconnecting(call: Call, error: Error) {}
    func callDidReconnect(call: Call) {}
}

// MARK: - CallKit

extension VoiceCalls: CXProviderDelegate {

    func providerDidReset(_ provider: CXProvider) {
        audioDevice.isEnabled = false
    }

    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        audioDevice.isEnabled = true
    }

    func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        audioDevice.isEnabled = false
    }

    func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        guard call == nil, let invite = invites.removeValue(forKey: action.callUUID) else {
            action.fail()
            return
        }
        // Answering without the microphone connects a call nobody can hear: iOS
        // asks here when it has not been asked before (NSMicrophoneUsageDescription).
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self = self else { return }
                guard granted else {
                    invite.reject()
                    action.fail()
                    self.emit("callEnded", Self.describe(invite).merging(["reason": "microphone"]) { $1 })
                    return
                }
                self.audioDevice.isEnabled = false // CallKit turns it on with the session
                let options = AcceptOptions(callInvite: invite) { builder in builder.uuid = invite.uuid }
                self.callInvite = invite
                self.callUUID = action.callUUID
                self.answerAction = action
                self.call = invite.accept(options: options, delegate: self)
                self.emit("callAccepted", Self.describe(invite))
            }
        }
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        if let invite = invites.removeValue(forKey: action.callUUID) {
            invite.reject()
            emit("callRejected", ["callSid": invite.callSid])
        } else if action.callUUID == callUUID, let live = call {
            live.disconnect()
        }
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        guard let live = call, action.callUUID == callUUID else { action.fail(); return }
        live.isMuted = action.isMuted
        action.fulfill()
    }

    func provider(_ provider: CXProvider, perform action: CXPlayDTMFCallAction) {
        guard let live = call, action.callUUID == callUUID else { action.fail(); return }
        live.sendDigits(action.digits)
        action.fulfill()
    }
}
