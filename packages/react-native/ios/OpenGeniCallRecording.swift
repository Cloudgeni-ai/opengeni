import CoreVideo
import Foundation

/// What records a voice call for the chat's agent: a tap on the call audio
/// device (the caller's microphone, as WebRTC hears it) and a renderer on
/// the shared camera or screen track. Both build against WebRTC, so they
/// live with the call audio device and exist only in apps built with it
/// (config plugin `call.iosAudioDevice`); without it `backend` stays nil and
/// calls are not recorded on this phone.
protocol OpenGeniCallRecordingBackend: AnyObject {
  /// The tap hears the call: WebRTC runs the call audio device.
  var recordsAudio: Bool { get }
  /// Start handing out AAC (ADTS, 48 kHz mono) chunks of about `timesliceMs`,
  /// each with how many milliseconds of audio it holds.
  func startAudio(timesliceMs: Int, emit: @escaping (Data, Double) -> Void) -> Bool
  /// Record silence in place of the microphone while the caller is muted.
  func setAudioMuted(_ muted: Bool)
  /// Stop, handing out what is left first.
  func stopAudio(_ done: @escaping () -> Void)
  /// Hand out a JPEG of `track` (an `RTCVideoTrack`) every `intervalMs`,
  /// scaled to fit within `maxLongSide` x `maxShortSide` either way up, with
  /// its signature (`openGeniCallFrameSignature`) when the frame's pixels
  /// can be read.
  func startFrames(
    track: AnyObject, intervalMs: Int, maxLongSide: Int, maxShortSide: Int,
    emit: @escaping (Data, Data?) -> Void
  ) -> Bool
  func stopFrames()
}

enum OpenGeniCallRecording {
  /// Set once, when the call audio device is created at launch.
  static var backend: OpenGeniCallRecordingBackend?
}

/// The mean brightness of each cell of a 32x18 grid over a frame, row by row,
/// sampling every few pixels: from the luma plane of a bi-planar YUV buffer
/// (what cameras and screen capture hand WebRTC), or from a 32-bit BGRA
/// buffer. The SDK compares two to skip a frame that looks the same as the
/// last one uploaded. Nil for other formats, which then always upload.
func openGeniCallFrameSignature(_ pixels: CVPixelBuffer) -> Data? {
  let columns = 32
  let rows = 18
  CVPixelBufferLockBaseAddress(pixels, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
  let base: UnsafeMutableRawPointer?
  let width: Int
  let height: Int
  let rowBytes: Int
  let pixelBytes: Int
  if CVPixelBufferIsPlanar(pixels) {
    base = CVPixelBufferGetBaseAddressOfPlane(pixels, 0)
    width = CVPixelBufferGetWidthOfPlane(pixels, 0)
    height = CVPixelBufferGetHeightOfPlane(pixels, 0)
    rowBytes = CVPixelBufferGetBytesPerRowOfPlane(pixels, 0)
    pixelBytes = 1
  } else if CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_32BGRA {
    base = CVPixelBufferGetBaseAddress(pixels)
    width = CVPixelBufferGetWidth(pixels)
    height = CVPixelBufferGetHeight(pixels)
    rowBytes = CVPixelBufferGetBytesPerRow(pixels)
    pixelBytes = 4
  } else {
    return nil
  }
  guard let base, width > 0, height > 0 else { return nil }
  let bytes = base.assumingMemoryBound(to: UInt8.self)
  var sums = [Int](repeating: 0, count: columns * rows)
  var counts = [Int](repeating: 0, count: columns * rows)
  let step = max(1, min(width / columns, height / rows) / 4)
  var y = 0
  while y < height {
    let row = min(rows - 1, y * rows / height)
    var x = 0
    while x < width {
      let cell = row * columns + min(columns - 1, x * columns / width)
      let pixel = bytes + y * rowBytes + x * pixelBytes
      // BGRA: Rec. 601 luma in integer weights, as the SDK computes it.
      sums[cell] +=
        pixelBytes == 1
        ? Int(pixel[0]) : (29 * Int(pixel[0]) + 150 * Int(pixel[1]) + 77 * Int(pixel[2])) / 256
      counts[cell] += 1
      x += step
    }
    y += step
  }
  return Data(
    (0..<(columns * rows)).map { cell in
      counts[cell] > 0 ? UInt8(min(255, (sums[cell] + counts[cell] / 2) / counts[cell])) : 0
    })
}
