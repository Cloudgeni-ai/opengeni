import ExpoModulesCore
import UIKit

public class OpenGeniCallModule: Module {
  private let center = OpenGeniCallCenter.shared

  // A VoIP push can start the app with the keychain locked. Unlock need not
  // foreground it, and may have happened already by the time JS asks.
  @MainActor
  private static func waitForProtectedData() async {
    let unlocked = NotificationCenter.default.notifications(
      named: UIApplication.protectedDataDidBecomeAvailableNotification)
    if UIApplication.shared.isProtectedDataAvailable { return }
    for await _ in unlocked {
      if UIApplication.shared.isProtectedDataAvailable { return }
    }
  }

  public func definition() -> ModuleDefinition {
    Name("OpenGeniCall")

    Events("onCallEvent", "onCallRecordingAudio", "onCallRecordingFrame")

    AsyncFunction("waitForProtectedData") { () async in
      await OpenGeniCallModule.waitForProtectedData()
    }

    OnStartObserving {
      self.center.emit = { [weak self] event in self?.sendEvent("onCallEvent", event) }
    }

    OnStopObserving {
      self.center.emit = nil
    }

    Function("configure") { (includeInRecents: Bool) in
      DispatchQueue.main.async { self.center.configure(includeInRecents: includeInRecents) }
    }

    AsyncFunction("startCall") { (callId: String, title: String, target: String?, promise: Promise) in
      guard let id = UUID(uuidString: callId) else {
        return promise.reject("ERR_CALL_ID", "Call id must be a UUID")
      }
      self.center.startCall(id: id, title: title, target: target) { error in
        if let error {
          promise.reject("ERR_CALL_START", error.localizedDescription)
        } else {
          promise.resolve(nil)
        }
      }
    }
    .runOnQueue(.main)

    Function("reportConnected") { (callId: String) in
      guard let id = UUID(uuidString: callId) else { return }
      DispatchQueue.main.async { self.center.reportConnected(id: id) }
    }

    AsyncFunction("endCall") { (callId: String, failed: Bool, promise: Promise) in
      guard let id = UUID(uuidString: callId) else { return promise.resolve(nil) }
      self.center.endCall(id: id, failed: failed) { promise.resolve(nil) }
    }
    .runOnQueue(.main)

    AsyncFunction("setMuted") { (callId: String, muted: Bool, promise: Promise) in
      guard let id = UUID(uuidString: callId) else { return promise.resolve(nil) }
      self.center.setMuted(id: id, muted: muted) { promise.resolve(nil) }
    }
    .runOnQueue(.main)

    AsyncFunction("setSpeaker") { (on: Bool) in
      try self.center.setSpeaker(on)
    }
    .runOnQueue(.main)

    AsyncFunction("takePendingStartRequest") { () -> [String: Any]? in
      self.center.takePendingStart()
    }
    .runOnQueue(.main)

    // Voice commands: the signed-in account's chats that Siri and the Shortcuts
    // app offer by name. An empty list removes them all (signed out).
    AsyncFunction("setCallCommands") { (commands: [[String: Any]]) in
      OpenGeniCallCommands.replace(commands.compactMap { OpenGeniCallCommand($0) })
    }
    .runOnQueue(.main)

    // Agent calls: the PushKit token the server rings, the calls that rang
    // before JavaScript listened, and ending a ring settled elsewhere.
    AsyncFunction("getVoipToken") { () -> String? in
      OpenGeniVoipRegistry.shared.start()
      return self.center.voipToken
    }
    .runOnQueue(.main)

    AsyncFunction("takeIncomingCalls") { () -> [[String: Any]] in
      self.center.takeIncomingCalls()
    }
    .runOnQueue(.main)

    Function("endIncomingCall") { (callId: String, reason: String) in
      guard let id = UUID(uuidString: callId) else { return }
      DispatchQueue.main.async { self.center.endIncoming(id: id, reason: reason) }
    }

    // Whether a ringing call may connect before it is answered: only with the
    // call audio device, which sends silence until CallKit activates the
    // session. WebRTC's own device would open the microphone at once.
    Function("connectsBeforeAnswer") { () -> Bool in
      OpenGeniCallAudio.callAudioDeviceInstalled
    }

    // Recording the call for the chat's agent (see OpenGeniCallRecording):
    // AAC chunks of the caller's microphone and JPEG frames of the shared
    // track, as base64 events. Without the call audio device there are none.
    Function("callRecordingCapabilities") { () -> [String: Bool] in
      let backend = OpenGeniCallRecording.backend
      return ["audio": backend?.recordsAudio ?? false, "frames": backend != nil]
    }

    Function("startCallRecordingAudio") { (timesliceMs: Int) -> Bool in
      guard let backend = OpenGeniCallRecording.backend else { return false }
      return backend.startAudio(timesliceMs: timesliceMs) { [weak self] data, milliseconds in
        self?.sendEvent(
          "onCallRecordingAudio",
          ["data": data.base64EncodedString(), "durationMs": milliseconds])
      }
    }

    Function("setCallRecordingAudioMuted") { (muted: Bool) in
      OpenGeniCallRecording.backend?.setAudioMuted(muted)
    }

    AsyncFunction("stopCallRecordingAudio") { (promise: Promise) in
      guard let backend = OpenGeniCallRecording.backend else { return promise.resolve(nil) }
      backend.stopAudio { promise.resolve(nil) }
    }

    Function("startCallRecordingFrames") {
      (trackId: String, intervalMs: Int, maxLongSide: Int, maxShortSide: Int) -> Bool in
      guard let backend = OpenGeniCallRecording.backend,
        let webrtc: NSObject = self.appContext?.nativeModule(named: "WebRTCModule"),
        let tracks = webrtc.value(forKey: "localTracks") as? NSDictionary,
        let track = tracks[trackId] as AnyObject?
      else { return false }
      return backend.startFrames(
        track: track, intervalMs: intervalMs, maxLongSide: maxLongSide,
        maxShortSide: maxShortSide
      ) { [weak self] jpeg, signature in
        var event: [String: Any] = ["data": jpeg.base64EncodedString()]
        if let signature { event["signature"] = signature.base64EncodedString() }
        self?.sendEvent("onCallRecordingFrame", event)
      }
    }

    Function("stopCallRecordingFrames") {
      OpenGeniCallRecording.backend?.stopFrames()
    }
  }
}
