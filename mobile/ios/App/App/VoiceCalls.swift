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
///
/// ★ And the app's outgoing calls (13.12, the call screen round): the page
/// dials through `place`, a CallKit CXStartCallAction, instead of the
/// WebView's WebRTC, so the call lives on with the screen locked, with the
/// ear sensor and the speaker. Same TwiML app, same params as the browser
/// (To, tenantId, agentId, conversationId); the token is platform "ios".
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
    /// The outgoing call, described for the page; nil while the live call (if any) is incoming.
    private var outgoing: [String: Any]?
    private var outgoingToken: String?
    private var outgoingParams: [String: String] = [:]
    private var remoteRinging = false
    private var speakerOn = false

    private override init() {
        let configuration = CXProviderConfiguration()
        configuration.maximumCallGroups = 1
        configuration.maximumCallsPerCallGroup = 1
        configuration.supportsVideo = false
        configuration.supportedHandleTypes = [.phoneNumber, .generic]
        // Customers' numbers stay out of the phone's own call history.
        configuration.includesCallsInRecents = false
        // The app's mark in CallKit's screen, not an empty square.
        configuration.iconTemplateImageData = UIImage(named: "CallKitIcon")?.pngData()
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

    // MARK: Outgoing

    /// Dial `to` through the line's TwiML app, as a CallKit call. False when a
    /// call is already ringing or live (the page says "busy").
    func place(accessToken: String, to: String, params: [String: String], name: String?) -> Bool {
        guard call == nil, outgoing == nil, invites.isEmpty else { return false }
        let uuid = UUID()
        let label = (name?.trimmingCharacters(in: .whitespaces)).flatMap { $0.isEmpty ? nil : $0 } ?? to
        var out: [String: Any] = ["direction": "outgoing", "to": to, "params": params]
        if label != to { out["name"] = label }
        outgoing = out
        outgoingToken = accessToken
        outgoingParams = params.merging(["To": to]) { $1 }
        remoteRinging = false
        speakerOn = false
        connectedAt = nil
        callUUID = uuid
        let action = CXStartCallAction(call: uuid, handle: CXHandle(type: .generic, value: label))
        controller.request(CXTransaction(action: action)) { [weak self] error in
            guard error != nil else { return }
            DispatchQueue.main.async { self?.end(reason: "busy", error: error, report: false) }
        }
        return true
    }

    func sendDigits(_ digits: String) -> Bool {
        guard let live = call, digits.range(of: "^[0-9*#wW]+$", options: .regularExpression) != nil else { return false }
        live.sendDigits(digits)
        return true
    }

    /// The ear sensor darkens the screen at the ear, so a cheek presses nothing; not on speaker.
    private func holdProximity(_ hold: Bool) {
        UIDevice.current.isProximityMonitoringEnabled = hold && !speakerOn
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
        speakerOn = on
        holdProximity(true)
        return true
    }

    /// What is ringing and what is live, for a page that opens mid-ring or mid-call.
    func state() -> [String: Any] {
        var out: [String: Any] = ["ringing": invites.values.map { Self.describe($0) }]
        if (call != nil && callInvite != nil) || outgoing != nil {
            var data = describeLive()
            data["state"] = connectedAt != nil ? "connected" : remoteRinging ? "ringing" : "connecting"
            data["muted"] = call?.isMuted ?? false
            data["speaker"] = speakerOn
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

    /// The live call for the page: the answered invite, or the outgoing call with its sid once known.
    private func describeLive() -> [String: Any] {
        if let invite = callInvite {
            return Self.describe(invite).merging(["direction": "incoming"]) { $1 }
        }
        var out = outgoing ?? [:]
        if let sid = call?.sid, !sid.isEmpty { out["callSid"] = sid }
        return out
    }

    private func end(reason: String, error: Error?, report: Bool = true) {
        var data = describeLive()
        data["reason"] = reason
        if let at = connectedAt { data["duration"] = Int(Date().timeIntervalSince(at) * 1000) }
        if let error = error as NSError? { data["code"] = error.code }
        if report, let uuid = callUUID {
            let cxReason: CXCallEndedReason = reason == "failed" || reason == "busy" ? .failed : reason == "answeredElsewhere" ? .answeredElsewhere : .remoteEnded
            provider.reportCall(with: uuid, endedAt: Date(), reason: cxReason)
        }
        answerAction?.fail()
        answerAction = nil
        call = nil
        callInvite = nil
        callUUID = nil
        connectedAt = nil
        outgoing = nil
        outgoingToken = nil
        outgoingParams = [:]
        remoteRinging = false
        speakerOn = false
        holdProximity(false)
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
        if outgoing != nil, let uuid = callUUID {
            provider.reportOutgoingCall(with: uuid, connectedAt: connectedAt)
        }
        var data = describeLive()
        data["connectedAt"] = Int(Date().timeIntervalSince1970 * 1000)
        emit("callConnected", data)
    }

    func callDidFailToConnect(call: Call, error: Error) {
        end(reason: "failed", error: error)
    }

    func callDidDisconnect(call: Call, error: Error?) {
        // Only an answered ring can have been taken elsewhere, never a call we placed.
        let elsewhere = outgoing != nil ? false : connectedAt.map { Date().timeIntervalSince($0) < Self.answeredElsewhere } ?? false
        end(reason: elsewhere ? "answeredElsewhere" : error != nil ? "failed" : "ended", error: error)
    }

    func callDidStartRinging(call: Call) {
        remoteRinging = true
        emit("callRinging", describeLive())
    }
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
                self.speakerOn = false
                self.holdProximity(true)
                self.emit("callAccepted", Self.describe(invite))
            }
        }
    }

    /// The page dialed (place): CallKit has the call, now the leg is dialed.
    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        guard action.callUUID == callUUID, call == nil, let token = outgoingToken else {
            action.fail()
            return
        }
        provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
        let update = CXCallUpdate()
        update.remoteHandle = action.handle
        update.localizedCallerName = action.handle.value
        update.hasVideo = false
        update.supportsHolding = false
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsDTMF = true
        provider.reportCall(with: action.callUUID, updated: update)
        AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
            DispatchQueue.main.async {
                guard let self = self, self.callUUID == action.callUUID else { action.fail(); return }
                guard granted else {
                    action.fail()
                    self.end(reason: "microphone", error: nil, report: false)
                    return
                }
                self.audioDevice.isEnabled = false // CallKit turns it on with the session
                let params = self.outgoingParams
                let options = ConnectOptions(accessToken: token) { builder in
                    builder.params = params
                    builder.uuid = action.callUUID
                }
                self.outgoingToken = nil
                self.call = TwilioVoiceSDK.connect(options: options, delegate: self)
                self.holdProximity(true)
                action.fulfill()
            }
        }
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        if action.callUUID == callUUID, call == nil, outgoing != nil {
            // Hung up before the leg was dialed.
            action.fulfill()
            end(reason: "ended", error: nil, report: false)
            return
        }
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
