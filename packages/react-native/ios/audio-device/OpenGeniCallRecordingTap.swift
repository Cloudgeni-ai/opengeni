import AVFoundation
import CoreImage
import Foundation
import WebRTC
import os

/// Records a voice call for the chat's agent (see `OpenGeniCallRecording`).
///
/// Audio: the call audio device hands every block it renders from the
/// microphone to `record` on the audio unit's real-time thread. That copies
/// it into a ring buffer (never waiting: a busy lock drops the block) and
/// returns. Every 100 ms the tap's own queue drains the ring, resamples to
/// 48 kHz and encodes AAC in ADTS frames, the same format meeting capture
/// writes, and hands out a chunk once it holds `timesliceMs` of audio. A
/// chunk says how much audio it holds, so time the device delivered nothing
/// (a ringing line, an interruption) is a gap, not a stretched chunk.
///
/// Frames: a renderer on the shared track keeps about one frame a second,
/// upright and scaled to fit within 720p, as JPEG. Frame conversion runs off
/// WebRTC's thread and skips frames while one is still being encoded.
final class OpenGeniCallRecordingTap: NSObject, OpenGeniCallRecordingBackend {
  static let shared = OpenGeniCallRecordingTap()

  private static let sampleRate = 48_000.0
  private static let samplesPerPacket: Int64 = 1_024
  /// Four seconds at 48 kHz: far more than one drain interval.
  private static let ringCapacity = 192_000

  // Shared with the real-time thread, under `ringLock` (try-lock only there).
  // The lock lives on the heap so its address never moves (a stored
  // os_unfair_lock passed with `&` is not guaranteed to); iOS 15 has no
  // OSAllocatedUnfairLock. The tap is a process-wide singleton, so the
  // allocation is never freed.
  private let ringLock: UnsafeMutablePointer<os_unfair_lock> = {
    let lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
    lock.initialize(to: os_unfair_lock())
    return lock
  }()
  private let ring = UnsafeMutablePointer<Int16>.allocate(capacity: ringCapacity)
  private var ringCount = 0
  private var ringStart = 0
  private var ringRate = 48_000.0
  private var tapping = false
  private var muted = false

  // Owned by `queue`.
  private let queue = DispatchQueue(label: "dev.opengeni.call.recording", qos: .utility)
  private var timer: DispatchSourceTimer?
  private var emitAudio: ((Data, Double) -> Void)?
  private var timesliceSamples: Int64 = 240_000
  private var resampler: AVAudioConverter?
  private var resamplerRate = 0.0
  private var encoder: AVAudioConverter?
  private var aacFormat: AVAudioFormat?
  private let pcmFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: OpenGeniCallRecordingTap.sampleRate,
    channels: 1, interleaved: false)!
  private var chunk = Data()
  private var chunkSamples: Int64 = 0

  // Frames, owned by `frameQueue`.
  private let frameQueue = DispatchQueue(label: "dev.opengeni.call.recording.frames", qos: .utility)
  private var frameTrack: RTCVideoTrack?
  private var frameSink: FrameSink?

  var recordsAudio: Bool { OpenGeniCallAudio.callAudioDeviceInstalled }

  // MARK: Audio, real-time side

  /// One block the call audio device rendered from the microphone: 16-bit
  /// mono at the rate `setInputRate` last gave. Never blocks.
  func record(_ buffers: UnsafeMutablePointer<AudioBufferList>, frames: UInt32) {
    guard os_unfair_lock_trylock(ringLock) else { return }
    defer { os_unfair_lock_unlock(ringLock) }
    guard tapping else { return }
    let buffer = buffers.pointee.mBuffers
    guard let data = buffer.mData else { return }
    let count = min(Int(frames), Int(buffer.mDataByteSize) / MemoryLayout<Int16>.size)
    let space = Self.ringCapacity - ringCount
    let take = min(count, space)
    guard take > 0 else { return }
    let source = data.assumingMemoryBound(to: Int16.self)
    var end = (ringStart + ringCount) % Self.ringCapacity
    var offset = 0
    while offset < take {
      let run = min(take - offset, Self.ringCapacity - end)
      if muted {
        (ring + end).initialize(repeating: 0, count: run)
      } else {
        (ring + end).update(from: source + offset, count: run)
      }
      offset += run
      end = (end + run) % Self.ringCapacity
    }
    ringCount += take
  }

  // MARK: Audio, control

  /// The rate the call audio device's microphone unit runs at, given off the
  /// real-time thread before the unit starts. A new rate (a headset changed
  /// the route) starts the ring over.
  func setInputRate(_ rate: Double) {
    os_unfair_lock_lock(ringLock)
    if rate != ringRate {
      ringRate = rate
      ringCount = 0
      ringStart = 0
    }
    os_unfair_lock_unlock(ringLock)
  }

  func startAudio(timesliceMs: Int, emit: @escaping (Data, Double) -> Void) -> Bool {
    guard recordsAudio else { return false }
    var description = AudioStreamBasicDescription(
      mSampleRate: Self.sampleRate, mFormatID: kAudioFormatMPEG4AAC,
      mFormatFlags: UInt32(MPEG4ObjectID.AAC_LC.rawValue), mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(Self.samplesPerPacket), mBytesPerFrame: 0,
      mChannelsPerFrame: 1, mBitsPerChannel: 0, mReserved: 0)
    guard let aac = AVAudioFormat(streamDescription: &description),
      let encoder = AVAudioConverter(from: pcmFormat, to: aac)
    else { return false }
    // Speech for an agent to listen to: low and steady on mobile data.
    encoder.bitRate = 32_000
    queue.sync {
      self.stopTimer()
      self.aacFormat = aac
      self.encoder = encoder
      self.resampler = nil
      self.resamplerRate = 0
      self.chunk = Data()
      self.chunkSamples = 0
      self.emitAudio = emit
      self.timesliceSamples = Int64(max(1_000, timesliceMs)) * Int64(Self.sampleRate) / 1_000
      let timer = DispatchSource.makeTimerSource(queue: self.queue)
      timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
      timer.setEventHandler { [weak self] in self?.drain(final: false) }
      self.timer = timer
      timer.resume()
    }
    os_unfair_lock_lock(ringLock)
    ringCount = 0
    ringStart = 0
    muted = false
    tapping = true
    os_unfair_lock_unlock(ringLock)
    return true
  }

  func setAudioMuted(_ muted: Bool) {
    os_unfair_lock_lock(ringLock)
    self.muted = muted
    os_unfair_lock_unlock(ringLock)
  }

  func stopAudio(_ done: @escaping () -> Void) {
    os_unfair_lock_lock(ringLock)
    tapping = false
    os_unfair_lock_unlock(ringLock)
    queue.async {
      self.stopTimer()
      if self.encoder != nil { self.drain(final: true) }
      self.encoder = nil
      self.resampler = nil
      self.emitAudio = nil
      done()
    }
  }

  private func stopTimer() {
    timer?.cancel()
    timer = nil
  }

  // MARK: Audio, encoding (on `queue`)

  private func drain(final: Bool) {
    os_unfair_lock_lock(ringLock)
    let count = ringCount
    let rate = ringRate
    var samples = [Int16](repeating: 0, count: count)
    var index = ringStart
    for position in 0..<count {
      samples[position] = ring[index]
      index = (index + 1) % Self.ringCapacity
    }
    ringStart = index
    ringCount = 0
    os_unfair_lock_unlock(ringLock)

    if !samples.isEmpty, let pcm = pcm48k(samples, rate: rate) { encode(pcm, endOfStream: false) }
    if final {
      encode(nil, endOfStream: true)
      emitChunk()
    }
  }

  private func pcm48k(_ samples: [Int16], rate: Double) -> AVAudioPCMBuffer? {
    guard
      let format = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
      let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count))
    else { return nil }
    input.frameLength = AVAudioFrameCount(samples.count)
    let channel = input.floatChannelData![0]
    for (position, sample) in samples.enumerated() { channel[position] = Float(sample) / 32_768 }
    if rate == Self.sampleRate { return input }
    if resampler == nil || resamplerRate != rate {
      resampler = AVAudioConverter(from: format, to: pcmFormat)
      resamplerRate = rate
    }
    guard let resampler else { return nil }
    let capacity = AVAudioFrameCount(Double(samples.count) * Self.sampleRate / rate) + 64
    guard let output = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: capacity) else {
      return nil
    }
    var provided = false
    var error: NSError?
    resampler.convert(to: output, error: &error) { _, status in
      if provided {
        status.pointee = .noDataNow
        return nil
      }
      provided = true
      status.pointee = .haveData
      return input
    }
    return error == nil ? output : nil
  }

  private func encode(_ pcm: AVAudioPCMBuffer?, endOfStream: Bool) {
    guard let encoder, let aacFormat else { return }
    var provided = false
    while true {
      let output = AVAudioCompressedBuffer(
        format: aacFormat, packetCapacity: 16,
        maximumPacketSize: max(encoder.maximumOutputPacketSize, 1_536))
      var error: NSError?
      let status = encoder.convert(to: output, error: &error) { _, inputStatus in
        if let pcm, !provided {
          provided = true
          inputStatus.pointee = .haveData
          return pcm
        }
        inputStatus.pointee = endOfStream ? .endOfStream : .noDataNow
        return nil
      }
      append(output)
      if status != .haveData { break }
    }
  }

  private func append(_ output: AVAudioCompressedBuffer) {
    guard output.packetCount > 0, let descriptions = output.packetDescriptions else { return }
    let base = output.data
    for index in 0..<Int(output.packetCount) {
      let description = descriptions[index]
      let size = Int(description.mDataByteSize)
      guard size > 0 else { continue }
      chunk.append(contentsOf: AudioCapture.adtsHeader(payload: size))
      chunk.append(
        base.advanced(by: Int(description.mStartOffset)).assumingMemoryBound(to: UInt8.self),
        count: size)
      chunkSamples += Self.samplesPerPacket
      if chunkSamples >= timesliceSamples { emitChunk() }
    }
  }

  private func emitChunk() {
    guard !chunk.isEmpty else { return }
    let milliseconds = Double(chunkSamples) * 1_000 / Self.sampleRate
    let bytes = chunk
    chunk = Data()
    chunkSamples = 0
    emitAudio?(bytes, milliseconds)
  }

  // MARK: Frames

  func startFrames(
    track: AnyObject, intervalMs: Int, maxLongSide: Int, maxShortSide: Int,
    emit: @escaping (Data, Data?) -> Void
  ) -> Bool {
    guard let video = track as? RTCVideoTrack else { return false }
    let sink = FrameSink(
      interval: Double(max(250, intervalMs)) / 1_000, maxLongSide: CGFloat(max(1, maxLongSide)),
      maxShortSide: CGFloat(max(1, maxShortSide)), queue: frameQueue, emit: emit)
    frameQueue.sync {
      if let previous = self.frameSink { self.frameTrack?.remove(previous) }
      self.frameTrack = video
      self.frameSink = sink
    }
    video.add(sink)
    return true
  }

  func stopFrames() {
    frameQueue.sync {
      if let sink = self.frameSink {
        sink.stop()
        self.frameTrack?.remove(sink)
      }
      self.frameTrack = nil
      self.frameSink = nil
    }
  }
}

/// Keeps one frame per interval from a video track, as an upright JPEG.
private final class FrameSink: NSObject, RTCVideoRenderer {
  private static let context = CIContext(options: [.cacheIntermediates: false])

  private let interval: CFTimeInterval
  private let maxLongSide: CGFloat
  private let maxShortSide: CGFloat
  private let queue: DispatchQueue
  private let emit: (Data, Data?) -> Void
  private let lock = NSLock()
  private var lastAt: CFTimeInterval = 0
  private var busy = false
  private var stopped = false

  init(
    interval: CFTimeInterval, maxLongSide: CGFloat, maxShortSide: CGFloat, queue: DispatchQueue,
    emit: @escaping (Data, Data?) -> Void
  ) {
    self.interval = interval
    self.maxLongSide = maxLongSide
    self.maxShortSide = maxShortSide
    self.queue = queue
    self.emit = emit
  }

  func stop() {
    lock.lock()
    stopped = true
    lock.unlock()
  }

  func setSize(_ size: CGSize) {}

  func renderFrame(_ frame: RTCVideoFrame?) {
    guard let frame else { return }
    let now = CACurrentMediaTime()
    lock.lock()
    let due = !stopped && !busy && now - lastAt >= interval
    if due {
      busy = true
      lastAt = now
    }
    lock.unlock()
    guard due else { return }
    // A camera or screen frame is a pixel buffer; other buffers are skipped.
    guard let pixels = (frame.buffer as? RTCCVPixelBuffer)?.pixelBuffer else {
      finish()
      return
    }
    let rotation = frame.rotation
    queue.async { [weak self] in
      guard let self else { return }
      defer { self.finish() }
      guard let jpeg = self.jpeg(pixels, rotation: rotation) else { return }
      let signature = openGeniCallFrameSignature(pixels)
      self.lock.lock()
      let live = !self.stopped
      self.lock.unlock()
      if live { self.emit(jpeg, signature) }
    }
  }

  private func finish() {
    lock.lock()
    busy = false
    lock.unlock()
  }

  private func jpeg(_ pixels: CVPixelBuffer, rotation: RTCVideoRotation) -> Data? {
    var image = CIImage(cvPixelBuffer: pixels)
    switch rotation {
    case ._90: image = image.oriented(.right)
    case ._180: image = image.oriented(.down)
    case ._270: image = image.oriented(.left)
    default: break
    }
    let extent = image.extent
    guard extent.width > 0, extent.height > 0 else { return nil }
    let long = max(extent.width, extent.height)
    let short = min(extent.width, extent.height)
    let scale = min(1, maxLongSide / long, maxShortSide / short)
    if scale < 1 {
      image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }
    image = image.transformed(
      by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y))
    guard let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
    return Self.context.jpegRepresentation(
      of: image, colorSpace: space,
      options: [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.7])
  }
}
