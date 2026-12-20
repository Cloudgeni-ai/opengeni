package dev.opengeni.call

import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import java.io.ByteArrayOutputStream

/**
 * Frames of the shared camera or screen track for the call recording; the
 * WebRTC part (src/webrtc, built when the app has react-native-webrtc) sets
 * it at launch.
 */
internal interface CallRecordingFrames {
  /**
   * Emits each JPEG with its signature: the mean brightness of each cell of
   * a 32x18 grid over the upright frame, row by row (see
   * [callFrameSignature]), so JavaScript can skip a frame that looks the same
   * as the last one it uploaded.
   */
  fun start(
    reactContext: Any,
    trackId: String,
    intervalMs: Int,
    maxLongSide: Int,
    maxShortSide: Int,
    emit: (ByteArray, ByteArray?) -> Unit,
  ): Boolean

  fun stop()
}

private const val SIGNATURE_COLUMNS = 32
private const val SIGNATURE_ROWS = 18

/**
 * The mean brightness of each cell of a 32x18 grid over a luma plane
 * (`width` x `height`, `stride` bytes a row), sampling every few pixels; it
 * matches `callFrameSignatureFromRgba` in the SDK, which compares two.
 */
internal fun callFrameSignature(luma: ByteArray, width: Int, height: Int, stride: Int): ByteArray? {
  if (width <= 0 || height <= 0 || stride < width || luma.size < stride * (height - 1) + width) {
    return null
  }
  val cells = SIGNATURE_COLUMNS * SIGNATURE_ROWS
  val sums = LongArray(cells)
  val counts = IntArray(cells)
  val step = maxOf(1, minOf(width / SIGNATURE_COLUMNS, height / SIGNATURE_ROWS) / 4)
  var y = 0
  while (y < height) {
    val row = minOf(SIGNATURE_ROWS - 1, y * SIGNATURE_ROWS / height)
    var x = 0
    while (x < width) {
      val cell = row * SIGNATURE_COLUMNS + minOf(SIGNATURE_COLUMNS - 1, x * SIGNATURE_COLUMNS / width)
      sums[cell] += (luma[y * stride + x].toInt() and 0xFF).toLong()
      counts[cell] += 1
      x += step
    }
    y += step
  }
  return ByteArray(cells) { cell ->
    (if (counts[cell] > 0) ((sums[cell] + counts[cell] / 2) / counts[cell]).toInt() else 0).toByte()
  }
}

/**
 * Records a voice call for the chat's agent: the caller's microphone, from
 * WebRTC's own audio device (a samples callback on the audio device module
 * the app's WebRTC runs with), and frames of the shared track. Without
 * react-native-webrtc, or when the app gave WebRTC its own audio device
 * module, the part it can't reach is left out. Off unless the app asks for
 * it (the config plugin's `call.recordCalls`), so an app that doesn't keeps
 * WebRTC's audio device exactly as before.
 */
internal object CallRecording {
  private const val TAG = "OpenGeniCall"
  const val META_ENABLED = "dev.opengeni.call.CALL_RECORDING"

  @Volatile var frames: CallRecordingFrames? = null

  /** WebRTC runs the audio device module with the recording's samples callback. */
  @Volatile var audioInstalled = false

  /** At launch, before WebRTC builds its peer connection factory. */
  fun install(context: Context) {
    val enabled =
      try {
        context.packageManager
          .getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
          .metaData
          ?.getBoolean(META_ENABLED, false) == true
      } catch (_: Exception) {
        false
      }
    if (!enabled) return
    try {
      Class.forName("dev.opengeni.callrecording.WebRtcCallRecording")
        .getMethod("install", Context::class.java)
        .invoke(null, context)
    } catch (_: ClassNotFoundException) {
      // Built without react-native-webrtc: calls are not recorded.
    } catch (error: Throwable) {
      Log.w(TAG, "Call recording is unavailable", error)
    }
  }
}

/**
 * The caller's microphone as AAC in ADTS frames (mono, at the device's
 * rate), handed out in chunks of about `timesliceMs`, each with how much
 * audio it holds. Samples arrive on WebRTC's recording thread and are only
 * copied there; encoding runs on the recording's own thread.
 */
internal object CallRecordingAudio {
  private const val TAG = "OpenGeniCall"
  private const val MIME = "audio/mp4a-latm"
  private const val SAMPLES_PER_FRAME = 1_024L

  @Volatile private var active = false
  @Volatile private var muted = false
  private var thread: HandlerThread? = null
  @Volatile private var handler: Handler? = null

  // Owned by the recording thread.
  private var emit: ((ByteArray, Double) -> Unit)? = null
  private var timesliceMs = 5_000
  private var codec: MediaCodec? = null
  private var codecRate = 0
  private var presentationUs = 0L
  private val chunk = ByteArrayOutputStream()
  private var chunkSamples = 0L

  @Synchronized
  fun start(timesliceMs: Int, emit: (ByteArray, Double) -> Unit): Boolean {
    if (!CallRecording.audioInstalled) return false
    stopNow()
    val started = HandlerThread("OpenGeniCallRecording").also { it.start() }
    val next = Handler(started.looper)
    thread = started
    handler = next
    next.post {
      this.emit = emit
      this.timesliceMs = timesliceMs.coerceAtLeast(1_000)
      chunk.reset()
      chunkSamples = 0
    }
    muted = false
    active = true
    return true
  }

  fun setMuted(value: Boolean) {
    muted = value
  }

  /** Stop, handing out what is left first; `done` runs once it is out. */
  @Synchronized
  fun stop(done: () -> Unit) {
    active = false
    val current = handler ?: return done()
    val currentThread = thread
    handler = null
    thread = null
    current.post {
      quietly { finishCodec() }
      emitChunk()
      emit = null
      done()
      currentThread?.quitSafely()
    }
  }

  private fun stopNow() {
    active = false
    handler?.post { quietly { finishCodec() } }
    thread?.quitSafely()
    handler = null
    thread = null
  }

  /** A block WebRTC recorded: 16-bit PCM at `sampleRate` with `channels` channels. */
  fun onSamples(data: ByteArray, sampleRate: Int, channels: Int) {
    if (!active) return
    val target = handler ?: return
    val copy = if (muted) ByteArray(data.size) else data.copyOf()
    target.post { quietly { feed(copy, sampleRate, channels.coerceAtLeast(1)) } }
  }

  private fun feed(pcm: ByteArray, sampleRate: Int, channels: Int) {
    val mono = if (channels == 1) pcm else downmix(pcm, channels)
    if (codec == null || codecRate != sampleRate) {
      finishCodec()
      openCodec(sampleRate)
    }
    val encoder = codec ?: return
    var offset = 0
    while (offset < mono.size) {
      val index = encoder.dequeueInputBuffer(10_000)
      if (index < 0) {
        drain(encoder, endOfStream = false)
        continue
      }
      val input = encoder.getInputBuffer(index) ?: continue
      input.clear()
      val length = minOf(mono.size - offset, input.capacity() / 2 * 2)
      input.put(mono, offset, length)
      encoder.queueInputBuffer(index, 0, length, presentationUs, 0)
      presentationUs += (length / 2) * 1_000_000L / sampleRate
      offset += length
    }
    drain(encoder, endOfStream = false)
  }

  private fun downmix(pcm: ByteArray, channels: Int): ByteArray {
    val frames = pcm.size / (2 * channels)
    val mono = ByteArray(frames * 2)
    for (frame in 0 until frames) {
      var sum = 0
      for (channel in 0 until channels) {
        val at = (frame * channels + channel) * 2
        sum += (pcm[at].toInt() and 0xFF) or (pcm[at + 1].toInt() shl 8)
      }
      val sample = sum / channels
      mono[frame * 2] = (sample and 0xFF).toByte()
      mono[frame * 2 + 1] = ((sample shr 8) and 0xFF).toByte()
    }
    return mono
  }

  private fun openCodec(sampleRate: Int) {
    if (frequencyIndex(sampleRate) < 0) {
      Log.w(TAG, "Call recording: no AAC for $sampleRate Hz")
      return
    }
    val format =
      MediaFormat.createAudioFormat(MIME, sampleRate, 1).apply {
        setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
        // Speech for an agent to listen to: low and steady on mobile data.
        setInteger(MediaFormat.KEY_BIT_RATE, 32_000)
        setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16_384)
      }
    codec =
      MediaCodec.createEncoderByType(MIME).also {
        it.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        it.start()
      }
    codecRate = sampleRate
    presentationUs = 0
  }

  private fun finishCodec() {
    val encoder = codec ?: return
    codec = null
    try {
      drain(encoder, endOfStream = true)
    } finally {
      quietly { encoder.stop() }
      quietly { encoder.release() }
    }
  }

  private fun drain(encoder: MediaCodec, endOfStream: Boolean) {
    if (endOfStream) {
      val index = encoder.dequeueInputBuffer(100_000)
      if (index >= 0) {
        encoder.queueInputBuffer(index, 0, 0, presentationUs, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
      }
    }
    val info = MediaCodec.BufferInfo()
    var waits = 0
    while (true) {
      val index = encoder.dequeueOutputBuffer(info, if (endOfStream) 20_000 else 0)
      if (index == MediaCodec.INFO_TRY_AGAIN_LATER) {
        if (!endOfStream || ++waits > 25) return
        continue
      }
      if (index < 0) continue
      val output = encoder.getOutputBuffer(index)
      val config = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
      if (output != null && info.size > 0 && !config) {
        val frame = ByteArray(info.size + 7)
        writeAdtsHeader(frame, info.size, codecRate)
        output.position(info.offset)
        output.get(frame, 7, info.size)
        chunk.write(frame)
        chunkSamples += SAMPLES_PER_FRAME
        if (chunkSamples * 1_000 >= timesliceMs.toLong() * codecRate) emitChunk()
      }
      encoder.releaseOutputBuffer(index, false)
      if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
    }
  }

  private fun emitChunk() {
    if (chunk.size() == 0 || codecRate == 0) return
    val bytes = chunk.toByteArray()
    val milliseconds = chunkSamples * 1_000.0 / codecRate
    chunk.reset()
    chunkSamples = 0
    emit?.invoke(bytes, milliseconds)
  }

  private fun frequencyIndex(rate: Int): Int =
    intArrayOf(96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000)
      .indexOf(rate)

  /** The 7-byte ADTS header for one AAC-LC frame, mono, without CRC. */
  private fun writeAdtsHeader(frame: ByteArray, payload: Int, rate: Int) {
    val length = payload + 7
    val profile = 1 // AAC LC (object type 2) minus one
    val frequency = frequencyIndex(rate)
    val channels = 1
    frame[0] = 0xFF.toByte()
    frame[1] = 0xF1.toByte()
    frame[2] = ((profile shl 6) or (frequency shl 2) or (channels shr 2)).toByte()
    frame[3] = (((channels and 3) shl 6) or ((length shr 11) and 0x03)).toByte()
    frame[4] = ((length shr 3) and 0xFF).toByte()
    frame[5] = (((length and 7) shl 5) or 0x1F).toByte()
    frame[6] = 0xFC.toByte()
  }

  private inline fun quietly(action: () -> Unit) {
    try {
      action()
    } catch (error: Exception) {
      Log.w(TAG, "Call recording audio", error)
    }
  }
}
